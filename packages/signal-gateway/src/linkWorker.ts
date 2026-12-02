import { BridgeAdminError, isLinkUri, type SignalClient } from "@wamf/signal-cli-client";
import { AccountPin } from "./accountPin";
import type { Gateway } from "./gateway";
import type { LinkFailCode, LinkQueueLink, LinkWork } from "./linkQueueLink";
import type { Logger } from "./logger";

/** The calls the worker makes on the bridge. `BridgeAdmin` implements them. */
/** The calls the worker makes on the bridge. `BridgeAdmin` implements them. */
export interface LinkBridge {
  /** The numbers of the linked accounts. */
  listAccounts(): Promise<string[]>;
  /** Start a link. Returns the link URI. */
  startLink(): Promise<string>;
  /** Wait until the phone has scanned the code, or until the time limit. */
  finishLink(deviceLinkUri: string, waitMs: number): Promise<void>;
  /** Remove this device from the account. */
  unlink(account: string): Promise<void>;
}

/** The options of the link worker. */
export interface LinkWorkerOptions {
  /** The client that a link connects. */
  client: SignalClient;
  /** The expected account, from the deploy configuration. A link is accepted only when the bridge holds exactly this account. */
  expectedAccount?: string;
  /** The account pin. Without `expectedAccount` the first link pins the account. */
  pin?: AccountPin;
  /** How often the bridge accounts are checked. Default 60 s, the same as the group refresh. */
  reconcileMs?: number;
  /** The bridge calls that the worker makes. */
  bridge: LinkBridge;
  /** The link queue that the worker takes work from. */
  link: LinkQueueLink;
  /** The gateway to wake for a round after a link change. */
  gateway: Gateway;
  /** The logger. */
  logger: Logger;
  /** The time function. The default is the process time. */
  now?: () => number;
  /** Waits between tries of `completeUnlink`. A test replaces it. */
  sleep?: (ms: number) => Promise<void>;
}

/** A scan can finish in the daemon after the gateway stopped waiting. It is removed if it shows up within this time. */
const LATE_SCAN_WINDOW_MS = 5 * 60_000;

/** The first wait before `completeUnlink` is tried again. It doubles up to 30 s. */
const UNLINK_RETRY_MS = 2_000;

/** How long a link URI lives after the gateway writes it. */
const URI_LIFE_MS = 60_000;

/** Fixed codes for the backend. The backend must accept the same list. */
function codeFor(error: unknown, fallback: LinkFailCode): LinkFailCode {
  if (error instanceof BridgeAdminError) {
    if (error.code === "timeout") return "timeout";
    if (error.code === "unreachable" || error.code === "refused") return "bridge-unreachable";
  }
  return fallback;
}

/**
 * Runs the portal link and unlink requests. It takes the work from the backend, calls
 * the bridge and reports the result. One request at a time.
 *
 * The link URI is a secret for about 60 seconds. It lives in one local variable, goes to the bridge `finishLink` call and
 * to `writeUri`, and nowhere else. It is not logged, not put in an error and not returned. A log line holds a fixed event
 * name and a fixed error code only.
 */
export class LinkWorker {
  private readonly client: SignalClient;
  private readonly pin: AccountPin;
  private readonly reconcileMs: number;
  /** After a failed or ended link, a late scan is still removed until this time. */
  private watchUntil = 0;
  /**
   * The start check rejected the link. Until a new link is accepted, the account stays removed: a scan that finishes in the
   * daemon after the start check is removed at the next check, also when a client connected to it.
   */
  private rejected = false;
  private active = 0;
  /** The account check that is running. A link or unlink request waits for it, so the two never overlap. */
  private reconciling: Promise<void> | undefined;
  private readonly bridge: LinkBridge;
  private readonly link: LinkQueueLink;
  private readonly gateway: Gateway;
  private readonly logger: Logger;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private stopped = false;
  private stopWatch: (() => void) | undefined;
  private readonly timers = new Set<ReturnType<typeof setInterval>>();
  private chain: Promise<void> = Promise.resolve();
  /** The request being handled or already handled. A repeat update for it is ignored. */
  private seen: string | undefined;

  constructor(options: LinkWorkerOptions) {
    this.client = options.client;
    this.pin =
      options.pin ?? new AccountPin(options.expectedAccount === undefined ? {} : { fixed: options.expectedAccount });
    this.reconcileMs = options.reconcileMs ?? 60_000;
    this.bridge = options.bridge;
    this.link = options.link;
    this.gateway = options.gateway;
    this.logger = options.logger;
    this.now = options.now ?? Date.now;
    this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  }

  /** Called at start when the backend rejected the last link. The rejection holds until `acceptLink` accepts a new link. */
  holdRejected(): void {
    this.rejected = true;
  }

  /** Start the worker: the reconcile timer and the work watch. */
  start(): void {
    if (this.rejected) void this.reconcile();
    const timer = setInterval(() => void this.reconcile(), this.reconcileMs);
    timer.unref?.();
    this.timers.add(timer);
    this.stopWatch = this.link.watchWork((work) => {
      if (work === null || work.requestId === this.seen) return;
      this.seen = work.requestId;
      this.chain = this.chain.then(() => this.handle(work));
    });
  }

  /** Stop the timers and the work watch. */
  stop(): void {
    this.stopped = true;
    this.stopWatch?.();
    this.stopWatch = undefined;
    for (const timer of this.timers) clearInterval(timer);
    this.timers.clear();
  }

  /** Resolves when the queued work is done. For tests. */
  idle(): Promise<void> {
    return this.chain;
  }

  private async handle(work: LinkWork): Promise<void> {
    // Counted at once, so a check that waits on its audit flush sees this request. One that already runs is waited for.
    this.active += 1;
    try {
      await this.reconciling;
      if (work.kind === "link") await this.handleLink(work);
      else await this.handleUnlink(work);
    } catch (error) {
      // Only a fixed code. An error can carry the URI or a bridge text.
      this.logger.log({ event: "link.failed", errorCode: codeFor(error, "start-failed") });
      await this.link.fail(work.requestId, codeFor(error, "start-failed"));
    } finally {
      this.active -= 1;
      // The gateway tells the backend the new state at once, not at the next round.
      await this.gateway.tick();
    }
  }

  private async handleLink(work: LinkWork): Promise<void> {
    this.logger.log({ event: "link.requested" });
    try {
      // The URI stays in this block. It goes to `writeUri` and `finishLink` and nowhere else.
      const uri = await this.bridge.startLink();
      if (!isLinkUri(uri)) {
        await this.failAndClean(work, "bad-uri");
        return;
      }
      const written = await this.link.writeUri(work.requestId, uri);
      if (written !== "ok") {
        // The request ended, or the backend did not answer. The code is never shown, so the link must not go on.
        this.logger.log({ event: "link.failed", errorCode: written === "conflict" ? "request-ended" : "write-failed" });
        await this.cleanUp();
        return;
      }
      this.logger.log({ event: "link.uri-ready" });
      // The wait ends at the deadline. A scan after it is not accepted.
      const deadline = Math.min(Date.parse(work.expiresAt), this.now() + URI_LIFE_MS);
      await this.bridge.finishLink(uri, Math.max(1_000, deadline - this.now()));
    } catch (error) {
      await this.failAndClean(work, codeFor(error, "finish-failed"));
      return;
    }
    await this.acceptLink(work);
  }

  /**
   * The check after a link. The bridge must hold exactly the expected account. Anything
   * else is removed and the link fails. Only when the backend accepts `completeLink` (the request is open and in time) does the
   * client start. A refused `completeLink` means the scan came too late or the admin cancelled: the account is unlinked.
   */
  private async acceptLink(work: LinkWork): Promise<void> {
    let accounts: string[];
    try {
      accounts = await this.bridge.listAccounts();
    } catch {
      await this.failAndClean(work, "bridge-unreachable");
      return;
    }
    const expected = this.pin.current();
    // With no expected account, the first link pins the one account that the bridge now holds.
    const candidate = accounts[0];
    if (accounts.length !== 1 || candidate === undefined || (expected !== undefined && candidate !== expected)) {
      // Remove every account that is not the expected one. The expected account is kept if it is there.
      this.logger.log({ event: "link.failed", errorCode: "wrong-account" });
      await this.link.fail(work.requestId, "wrong-account");
      await this.cleanUp(true);
      return;
    }
    const ref = expected === undefined ? this.pin.ref(candidate) : undefined;
    const done = await this.link.completeLink(work.requestId, ref);
    if (done !== "ok") {
      // A late scan or a cancel: never accepted. The account goes again.
      this.logger.log({ event: "link.failed", errorCode: done === "conflict" ? "request-ended" : "report-failed" });
      await this.cleanUp();
      return;
    }
    this.pin.set(candidate);
    this.rejected = false;
    this.client.expectAccount(candidate);
    // Signal can need time to sync the groups to the new device: read them every 10 s for 2 minutes.
    this.gateway.boostGroupRefresh();
    await this.client.start();
    if (this.client.isLinked()) this.logger.log({ event: "link.done" });
    else this.logger.log({ event: "link.failed", errorCode: "client-not-started" });
  }

  /** Fails the request in the backend, then removes any account the bridge holds that must not stay. */
  private async failAndClean(work: LinkWork, errorCode: LinkFailCode): Promise<void> {
    this.logger.log({ event: "link.failed", errorCode });
    await this.link.fail(work.requestId, errorCode);
    await this.cleanUp();
  }

  /**
   * No link is wanted now: the request failed, ran out of time or was cancelled. Every account on the bridge goes, or every
   * account but the expected one. A scan can still finish in the daemon after the gateway stopped waiting, so the check goes
   * on for a while (`reconcile`).
   */
  private async cleanUp(keepExpected = false): Promise<void> {
    this.watchUntil = this.now() + LATE_SCAN_WINDOW_MS;
    await this.removeAccounts(keepExpected);
  }

  /**
   * The account check on the 60 second refresh. An account that is not the expected one is always unlinked. After a failed
   * or ended link, the expected account too, while no device is linked on purpose: a late scan is never accepted.
   * It does nothing while a link or unlink request is running.
   */
  async reconcile(): Promise<void> {
    if (this.active > 0) return;
    // Audit events that the backend did not take earlier go out first.
    await this.link.flushAudit?.();
    // The flush can wait through an outage. A link or unlink that started meanwhile owns the bridge now.
    if (this.active > 0 || this.reconciling !== undefined) return;
    // Set before the next await, so a request that arrives now waits for this check.
    const run = this.removeStale().finally(() => {
      this.reconciling = undefined;
    });
    this.reconciling = run;
    await run;
  }

  private async removeStale(): Promise<void> {
    if (this.rejected) {
      // A client that connected to a late scan goes down first, so no send leaves through it.
      if (this.client.isLinked()) {
        await this.client.markUnlinked().catch(() => undefined);
        await this.gateway.tick();
      }
      await this.removeAccounts(false, true);
      return;
    }
    const late = this.now() < this.watchUntil && !this.client.isLinked();
    await this.removeAccounts(!late, true);
  }

  private async removeAccounts(keepExpected: boolean, audit = false): Promise<void> {
    try {
      for (const account of await this.bridge.listAccounts()) {
        const expected = this.pin.current();
        if (keepExpected && account === expected) continue;
        // A running client means a device is linked on purpose: its account stays. Not while a rejection holds.
        if (account === expected && this.client.isLinked() && !this.rejected) continue;
        await this.bridge.unlink(account);
        this.logger.log({ event: "link.cleaned" });
        // Only the 60 second check writes the audit event. A cleanup after a link request has its own `link-failed` event.
        if (audit) await this.link.recordAccountRemoved(account === expected ? "late" : "foreign");
      }
    } catch {
      this.logger.log({ event: "link.failed", errorCode: "cleanup-failed" });
    }
  }

  private async handleUnlink(work: LinkWork): Promise<void> {
    try {
      // Stop first: queued sends are dropped and the buffer is cleared before the account goes.
      await this.client.stop();
      for (const account of await this.bridge.listAccounts()) await this.bridge.unlink(account);
    } catch {
      // The account is still linked. Start the client again so the widget keeps working.
      await this.client.start().catch(() => undefined);
      await this.fail(work, "unlink-failed");
      return;
    }
    // The pin goes with the device: the next link may use another phone.
    this.pin.set(undefined);
    this.client.expectAccount(this.pin.current());
    await this.client.markUnlinked();
    await this.completeUnlink(work);
  }

  /**
   * The bridge unlink is done, so the backend must hear it. A call that gets no answer is tried again until the backend accepts it or
   * answers that the request is gone (`conflict`) or refuses the credential. If the request expires first, the backend keeps the
   * cleanup duty on that request, and the heartbeat that says the bridge holds no account (`accountGone`) runs it. A restart
   * loses this loop, and the same heartbeat covers that case.
   */
  private async completeUnlink(work: LinkWork): Promise<void> {
    for (let attempt = 0; !this.stopped; attempt++) {
      const result = await this.link.completeUnlink(work.requestId);
      if (result === "ok") {
        this.logger.log({ event: "unlink.done" });
        return;
      }
      this.logger.log({ event: "link.failed", errorCode: "report-failed" });
      if (result !== "unreachable" || this.now() >= Date.parse(work.expiresAt)) return;
      await this.sleep(Math.min(UNLINK_RETRY_MS * 2 ** Math.min(attempt, 3), 30_000));
    }
  }

  private async fail(work: LinkWork, errorCode: LinkFailCode): Promise<void> {
    this.logger.log({ event: "link.failed", errorCode });
    await this.link.fail(work.requestId, errorCode);
  }
}
