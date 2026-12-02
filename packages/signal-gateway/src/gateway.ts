import { type Clock, type SignalClient, systemClock } from "@wamf/signal-cli-client";
import type { GroupSource } from "./groupDirectory";
import type { Logger } from "./logger";
import { aciRef } from "./peerMap";
import type { HeartbeatAccount, LinkResult, StateLink } from "./stateLink";

/** The blocked state of the gateway. */
export type Blocked = "none" | "unreachable" | "refused";

/** The group read interval, and how long it lasts, after a link. */
const FAST_REFRESH_MS = 10_000;
const BOOST_MS = 2 * 60_000;

/** Thrown by `assertOpen`. Carries a fixed code and nothing else. */
export class GatewayBlockedError extends Error {
  /** The error name. */
  override readonly name = "GatewayBlockedError";
  constructor(
    /** The blocked state that caused the throw. */
    readonly reason: Exclude<Blocked, "none">,
  ) {
    super(`Gateway blocked: ${reason}`);
  }
}

/** The options of the gateway. */
export interface GatewayOptions {
  /** The client that the gateway gates. */
  client: SignalClient;
  /** The state link to the backend. */
  state: StateLink;
  /** The groups to publish. Local aliases and names only: the Signal group ID never leaves the gateway. */
  groups: GroupSource;
  /** How often the group list is read again. Default 60 s. A change of the linked state also reads it. */
  groupRefreshMs?: number;
  /** The logger. */
  logger: Logger;
  /** The clock for the rounds and the timers. The default is the process clock. */
  clock?: Clock;
  /** Default 15 s. The backend shows the bridge as `stale` after 60 s without one. */
  heartbeatMs?: number;
  /**
   * True only when the bridge was asked and holds no account. A failed ask is false. The backend runs the cleanup of a lost
   * unlink only on this answer, never on the `linked` flag: a client that is still connecting is not linked yet either.
   */
  accountGone?: () => Promise<boolean>;
  /** Called after every round with whether the backend took the heartbeat. Carries no data. The container health probe uses it. */
  onRound?: (heartbeatOk: boolean) => void;
  /**
   * `SENDER_REF_KEY`. With it, each heartbeat of a linked account carries the ACI ref of that account,
   * so the app can store it. Without it, no ACI ref is reported.
   */
  senderRefKey?: Buffer;
}

/**
 * Keeps the backend told about the groups and the bridge state, and gates every later write and send.
 * It fails closed: when the backend does not answer, or refuses the credential, the gateway is `blocked`.
 * A blocked gateway writes nothing and sends nothing. The client is stopped, which cancels queued sends
 * and drops their text. It starts again only when a later heartbeat succeeds and the gateway itself stopped it.
 */
export class Gateway {
  private readonly client: SignalClient;
  private readonly state: StateLink;
  private readonly groups: GroupSource;
  private readonly groupRefreshMs: number;
  private lastGroupRefresh = Number.NEGATIVE_INFINITY;
  private lastLinked = false;
  private groupCount = 0;
  private readonly logger: Logger;
  private readonly clock: Clock;
  private readonly heartbeatMs: number;
  private readonly accountGone: (() => Promise<boolean>) | undefined;
  private readonly onRound: ((heartbeatOk: boolean) => void) | undefined;
  private readonly senderRefKey: Buffer | undefined;
  private blocked: Blocked = "unreachable";
  private groupsPublished = false;
  private stoppedByGateway = false;
  private running = false;
  /** False until the first round has finished, so a first failure still stops the client. */
  private decided = false;
  private boostUntil = 0;
  private chain: Promise<void> = Promise.resolve();
  private cancelTick: (() => void) | undefined;
  private unsubscribe: (() => void) | undefined;

  constructor(options: GatewayOptions) {
    this.client = options.client;
    this.state = options.state;
    this.groups = options.groups;
    this.groupRefreshMs = options.groupRefreshMs ?? 60_000;
    this.logger = options.logger;
    this.clock = options.clock ?? systemClock;
    this.heartbeatMs = options.heartbeatMs ?? 15_000;
    this.accountGone = options.accountGone;
    this.onRound = options.onRound;
    this.senderRefKey = options.senderRefKey;
  }

  /** The ACI ref of the linked account, or `undefined` when there is no key, no linked account or no ACI from the bridge. */
  accountAciRef(): string | undefined {
    const aci = this.client.isLinked() ? this.client.getAccountAci() : undefined;
    return aci === undefined || this.senderRefKey === undefined ? undefined : aciRef(this.senderRefKey, aci);
  }

  /** True when a write or a send may go ahead. Starts false: nothing goes out before the first good heartbeat. */
  isOpen(): boolean {
    return this.blocked === "none" && this.groupsPublished;
  }

  /** Every later write and send calls this first. */
  assertOpen(): void {
    if (this.blocked !== "none") throw new GatewayBlockedError(this.blocked);
    if (!this.groupsPublished) throw new GatewayBlockedError("unreachable");
  }

  /** The current blocked state. */
  getBlocked(): Blocked {
    return this.blocked;
  }

  /**
   * `holdClient` keeps the client down: the rounds run, but no connection opens. A rejected link needs it, so a
   * scan that finishes after the start check is never connected. The link worker starts the client when a link is accepted.
   */
  async start(options: { holdClient?: boolean } = {}): Promise<void> {
    if (this.running) return;
    this.running = true;
    this.unsubscribe = this.client.onState(() => {
      void this.tick();
    });
    if (options.holdClient !== true) await this.client.start();
    await this.tick();
  }

  /** Stop the rounds and the client, and tell the backend that the bridge is stopped. */
  async stop(): Promise<void> {
    this.running = false;
    this.cancelTick?.();
    await this.chain;
    this.unsubscribe?.();
    this.blocked = "unreachable";
    await this.client.stop();
    // Best effort: tell the backend the bridge is stopped. A failure changes nothing.
    await this.state.heartbeat("stopped", "requested", this.client.isLinked());
  }

  /**
   * After a link, Signal can need time to sync the groups to the new device. The groups are read every 10 s for 2 minutes.
   * The first read is at the next round.
   */
  boostGroupRefresh(): void {
    this.boostUntil = this.clock.now() + BOOST_MS;
    this.lastGroupRefresh = Number.NEGATIVE_INFINITY;
  }

  /** An admin asked for the groups now. The groups are read at once. */
  refreshGroupsNow(): Promise<void> {
    this.lastGroupRefresh = Number.NEGATIVE_INFINITY;
    return this.tick();
  }

  /** One round: publish the group list when not yet done, then the heartbeat. Rounds never overlap. Never throws. */
  tick(): Promise<void> {
    this.chain = this.chain.then(() => this.round());
    return this.chain;
  }

  private async round(): Promise<void> {
    if (!this.running) return;
    this.cancelTick?.();
    let result: LinkResult = "ok";
    const linked = this.client.isLinked();
    const now = this.clock.now();
    if (
      !this.groupsPublished ||
      linked !== this.lastLinked ||
      now - this.lastGroupRefresh >= this.refreshEveryMs(now)
    ) {
      const list = await this.groups.refresh();
      this.lastGroupRefresh = now;
      this.lastLinked = linked;
      if (list !== null) {
        this.groupCount = list.length;
        result = await this.state.publishGroups(list);
        // A refused or lost publish is tried again at the next round.
        if (result !== "ok") this.lastGroupRefresh = Number.NEGATIVE_INFINITY;
      }
      if (result === "ok") this.groupsPublished = true;
    }
    if (result === "ok") {
      // A stop the gateway made itself is not shown as `stopped`: the client restarts at once when the backend answers.
      const state = this.stoppedByGateway ? "connecting" : this.client.getState();
      const reason = this.stoppedByGateway ? undefined : this.client.getStopReason();
      const nowLinked = this.client.isLinked();
      const gone = state !== "connecting" && !nowLinked && (await this.bridgeHoldsNoAccount());
      const accountAciRef = this.accountAciRef();
      // The account fields go only when there is one, so the call stays as before for an app that does not read them.
      const account: HeartbeatAccount | undefined = accountAciRef === undefined ? undefined : { accountAciRef };
      result = account
        ? await this.state.heartbeat(state, reason, nowLinked, gone, account)
        : gone
          ? await this.state.heartbeat(state, reason, nowLinked, true)
          : await this.state.heartbeat(state, reason, nowLinked);
    }
    await this.apply(result);
    this.onRound?.(result === "ok");
    if (this.running) {
      const wait = this.clock.now() < this.boostUntil ? Math.min(this.heartbeatMs, FAST_REFRESH_MS) : this.heartbeatMs;
      this.cancelTick = this.clock.setTimeout(() => void this.tick(), wait);
    }
  }

  private refreshEveryMs(now: number): number {
    return now < this.boostUntil ? FAST_REFRESH_MS : this.groupRefreshMs;
  }

  private async bridgeHoldsNoAccount(): Promise<boolean> {
    if (!this.accountGone) return false;
    try {
      return await this.accountGone();
    } catch {
      return false;
    }
  }

  private async apply(result: LinkResult): Promise<void> {
    const next: Blocked = result === "ok" ? "none" : result;
    if (next === this.blocked && this.decided) return;
    this.decided = true;
    this.blocked = next;
    if (next === "none") {
      this.logger.log({ event: "gateway.open", state: this.client.getState(), count: this.groupCount });
      if (this.stoppedByGateway) {
        this.stoppedByGateway = false;
        await this.client.start();
      }
      return;
    }
    this.logger.log({ event: "gateway.blocked", errorCode: next });
    // Stop sending. `stop` cancels queued sends and drops their text. Only a client that was not already
    // stopped by an unlink, a mismatch or a refusal is restarted later.
    if (this.client.getState() !== "stopped") {
      this.stoppedByGateway = true;
      await this.client.stop();
    }
  }
}
