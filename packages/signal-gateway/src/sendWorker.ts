import {
  type Clock,
  checkBytes,
  type IncomingConversation,
  normalizeContentType,
  type OutgoingQuote,
  type SignalClient,
  systemClock,
  toDataUri,
} from "@wamf/signal-cli-client";
import type { AccountPin } from "./accountPin";
import type { Gateway } from "./gateway";
import { type GroupMap, toGroupMap } from "./groupDirectory";
import type { Logger } from "./logger";
import { aciRef, type PeerMap } from "./peerMap";
import {
  type MoveRequest,
  type MoveResult,
  type QueuedSend,
  queuedConversation,
  type SendQueueLink,
} from "./sendQueueLink";

/** The queue timeout: a send that waited longer is never dispatched. */
export const QUEUE_EXPIRY_MS = 5 * 60 * 1000;
/** How soon the worker looks again when the gateway is blocked. The subscription does not fire for that. */
export const RETRY_MS = 5_000;
/** Tries for the outcome write. The send is never repeated; only the status write is. */
const OUTCOME_TRIES = 3;

/** The options of the send worker. */
export interface SendWorkerOptions {
  /** The client that the worker sends with. */
  client: SignalClient;
  /** The send queue surface to the backend. */
  link: SendQueueLink;
  /** The gateway gate. A send leaves only when the gateway is open. */
  gateway: Pick<Gateway, "isOpen">;
  /** Local group alias to Signal group ID. */
  groups: GroupMap | Record<string, string>;
  /** The logger. */
  logger: Logger;
  /** The clock for the expiry check and the waits. The default is the process clock. */
  clock?: Clock;
  /** One-to-one chats. Default `false`: a direct send fails with `direct-off` and is never sent. */
  directMessages?: boolean;
  /** The ref-to-recipient map. A direct send goes only to a peer who wrote first; a quote names an author it knows. */
  peers?: PeerMap;
  /** `SENDER_REF_KEY`, to know the account's own ACI ref when a reply quotes a post of the account. */
  senderRefKey?: Buffer;
  /**
   * The pinned account. A send goes out only from the account it started with: when the account changes while the send waits
   * on the backend or the file read, the row fails with `account-changed` and nothing is sent.
   */
  pin?: Pick<AccountPin, "current">;
}

/**
 * The one worker. It takes the queue from the backend by subscription and sends in admit order.
 * One send at a time, so the order holds for every group. For each send:
 *   1. The marker write: The backend moves `queued` to `sending` (a compare-and-set that checks the hold and the rights).
 *   2. Only after that is confirmed, `client.send`. `isRetry` is false only for the first dispatch of an action ID here.
 *   3. The outcome write: `sent`, `failed` (the bridge refused it) or `unknown` (in doubt, which holds the group).
 * A failed or lost marker write never leads to a send. The worker never repeats a send. It never logs message text.
 */
export class SendWorker {
  private readonly client: SignalClient;
  private readonly link: SendQueueLink;
  private readonly gateway: Pick<Gateway, "isOpen">;
  private readonly groups: GroupMap;
  private readonly logger: Logger;
  private readonly clock: Clock;
  private readonly directMessages: boolean;
  private readonly peers: PeerMap | undefined;
  private readonly senderRefKey: Buffer | undefined;
  private readonly pin: Pick<AccountPin, "current"> | undefined;
  private snapshot: QueuedSend[] = [];
  /** Action IDs this process has taken, so a later snapshot that still lists one cannot start it twice. */
  private readonly taken = new Set<string>();
  /** Set when a hold read failed: the loop stops until the retry timer fires. */
  private pausedForRetry = false;
  /** An `unknown` write that has no answer yet. No send starts until the backend has stored it (it holds the group). */
  private unsettled: MoveRequest | undefined;
  private running = false;
  private draining = false;
  private stopWatching: (() => void) | undefined;
  private cancelRetry: (() => void) | undefined;

  constructor(options: SendWorkerOptions) {
    this.client = options.client;
    this.link = options.link;
    this.gateway = options.gateway;
    this.groups = toGroupMap(options.groups);
    this.logger = options.logger;
    this.clock = options.clock ?? systemClock;
    this.directMessages = options.directMessages === true;
    this.peers = options.peers;
    this.senderRefKey = options.senderRefKey;
    this.pin = options.pin;
  }

  /** Start the worker: the queue watch and the dispatch chain. */
  start(): void {
    if (this.running) return;
    this.running = true;
    this.stopWatching = this.link.watchQueued((sends) => {
      this.snapshot = sends;
      // A row that left the queue is final there, so its ID can go.
      const listed = new Set(sends.map((send) => send.actionId));
      for (const id of this.taken) if (!listed.has(id)) this.taken.delete(id);
      void this.drain();
    });
  }

  /** Stop the worker: the queue watch and the retry timer. */
  stop(): void {
    this.running = false;
    this.stopWatching?.();
    this.cancelRetry?.();
    this.snapshot = [];
    this.unsettled = undefined;
  }

  /** Runs until the snapshot has no new row. Never overlaps with itself and never throws. */
  async drain(): Promise<void> {
    if (this.draining) return;
    this.draining = true;
    try {
      while (this.running) {
        const next = this.snapshot.find((send) => !this.taken.has(send.actionId));
        if (!next) return;
        if (!this.gateway.isOpen()) {
          this.cancelRetry?.();
          this.cancelRetry = this.clock.setTimeout(() => void this.drain(), RETRY_MS);
          return;
        }
        if (!(await this.settleUnknown())) return;
        this.taken.add(next.actionId);
        try {
          await this.handle(next);
        } catch {
          this.logger.log({ event: "send.worker-error", actionId: next.actionId, errorCode: "unexpected" });
        }
        if (this.pausedForRetry) {
          this.pausedForRetry = false;
          return;
        }
      }
    } finally {
      this.draining = false;
    }
  }

  /** Writes the pending `unknown` again. False while the backend does not answer: the worker waits and looks again. */
  private async settleUnknown(): Promise<boolean> {
    const request = this.unsettled;
    if (!request) return true;
    const result = await this.link.moveSendState(request);
    if (result === "unreachable") {
      this.cancelRetry?.();
      this.cancelRetry = this.clock.setTimeout(() => void this.drain(), RETRY_MS);
      return false;
    }
    this.unsettled = undefined;
    this.logger.log({ event: "send.outcome", actionId: request.actionId, state: request.to, errorCode: result });
    return true;
  }

  /**
   * The Signal target of a send, or a fixed code when it has none. A direct send goes only to a peer in the map who wrote first.
   * An unknown ref fails, so the gateway never starts a direct chat.
   */
  private targetOf(send: QueuedSend): IncomingConversation | "group-unknown" | "direct-off" | "peer-unknown" {
    if (send.peerRef === undefined) {
      const groupId = this.groups.idFor(send.groupAlias);
      return groupId === undefined ? "group-unknown" : { kind: "group", groupId };
    }
    if (!this.directMessages) return "direct-off";
    const peerAci = this.peers?.directPeer(send.peerRef);
    return peerAci === undefined ? "peer-unknown" : { kind: "direct", peerAci };
  }

  /** The outbound quote, when the author is known: the account itself, or a sender seen inbound. Else no quote. */
  private quoteOf(send: QueuedSend): OutgoingQuote | undefined {
    if (send.quote === undefined || send.editTimestamp !== undefined) return undefined;
    const { signalTimestamp, authorAciRef } = send.quote;
    const own = this.client.getAccountAci();
    const ownRef = own === undefined || this.senderRefKey === undefined ? undefined : aciRef(this.senderRefKey, own);
    const authorAci = authorAciRef === ownRef ? own : this.peers?.author(authorAciRef);
    if (authorAci === undefined) {
      this.logger.log({ event: "send.quote-dropped", actionId: send.actionId, errorCode: "quote-author-unknown" });
      return undefined;
    }
    return { targetSentAt: signalTimestamp, authorAci };
  }

  private async handle(send: QueuedSend): Promise<void> {
    const { actionId } = send;
    const conversation = queuedConversation(send);
    if (this.clock.now() - Date.parse(send.acceptedAt) > QUEUE_EXPIRY_MS) {
      await this.failQueued(actionId, "queued-timeout");
      return;
    }
    const account = this.pin?.current();
    const target = this.targetOf(send);
    if (typeof target === "string") {
      await this.failQueued(actionId, target);
      return;
    }
    // The hold read before each dispatch. A read that fails is a hold: the row stays queued and the worker looks again.
    const hold = await this.link.readHold(conversation.ref, conversation);
    if (hold === "unreachable") {
      this.taken.delete(actionId);
      this.logger.log({ event: "send.hold-unreadable", actionId, errorCode: "unreachable" });
      this.cancelRetry?.();
      this.cancelRetry = this.clock.setTimeout(() => void this.drain(), RETRY_MS);
      this.pausedForRetry = true;
      return;
    }
    if (hold === "held") {
      await this.failQueued(actionId, "group-held");
      return;
    }
    const marker = await this.link.moveSendState({ actionId, from: "queued", to: "sending" });
    if (marker === "unreachable") {
      await this.markerAnswerLost(actionId);
      return;
    }
    if (marker !== "ok") {
      await this.markerRefused(actionId, marker);
      return;
    }
    // A send with a file reads the file only now, after the marker. A failure here is before any send: the row fails.
    let attachments: string[] | undefined;
    if (send.attachment) {
      const uri = await this.readFile(actionId, send.attachment);
      if (uri === undefined) return;
      attachments = [uri];
    }
    // The account can change while the send waits above. Find the target again: a send never leaves from another account.
    if (this.pin?.current() !== account || !sameTarget(target, this.targetOf(send))) {
      this.logger.log({ event: "send.account-changed", actionId, errorCode: "account-changed" });
      await this.failSending(actionId, "account-changed");
      return;
    }
    // The marker is confirmed. First dispatch of this action ID in this process: no `isRetry`.
    const quote = this.quoteOf(send);
    // A group target goes as its ID string.
    const record = await this.client.send(actionId, target.kind === "group" ? target.groupId : target, send.text, {
      ...(send.editTimestamp === undefined ? {} : { editTimestamp: send.editTimestamp }),
      ...(attachments ? { attachments } : {}),
      ...(quote === undefined ? {} : { quote }),
    });
    this.logger.log({ event: "send.dispatched", actionId, state: record.status });
    if (record.status === "sent") {
      // An edit is not a new message: the first send keeps its own Signal timestamp, so only a plain send reports one.
      await this.writeOutcome({
        actionId,
        from: "sending",
        to: "sent",
        ...(send.editTimestamp === undefined && record.sentAt !== undefined ? { sentAt: record.sentAt } : {}),
      });
    } else if (record.status === "failed") {
      // The client sets `failed` only when the bridge refused the send before any send went out.
      await this.writeOutcome({
        actionId,
        from: "sending",
        to: "failed",
        errorCode: "send-failed",
        neverDispatched: true,
      });
    } else {
      await this.writeOutcome({ actionId, from: "sending", to: "unknown", errorCode: "send-unknown" });
    }
  }

  /**
   * The file of a send after the marker. Reads it, checks the bytes against the declared type and size again, and returns the
   * `data:` URI. On any failure the row moves `sending` to `failed` with proof that nothing left, and this returns `undefined`.
   * The bytes are not kept. The name, type and bytes are never logged.
   */
  private async readFile(actionId: string, facts: NonNullable<QueuedSend["attachment"]>): Promise<string | undefined> {
    const read = await this.link.fetchSendFile(actionId);
    if (read.state !== "ok") {
      await this.failSending(actionId, "file-unavailable");
      return undefined;
    }
    const { file } = read;
    const declared = normalizeContentType(file.contentType);
    if (
      declared !== normalizeContentType(facts.contentType) ||
      file.bytes.length !== facts.size ||
      checkBytes(declared, file.bytes) !== "ok"
    ) {
      await this.failSending(actionId, "file-check-failed");
      return undefined;
    }
    return toDataUri(declared, file.bytes, file.fileName ?? facts.fileName);
  }

  /** `sending` to `failed` before any send: nothing was dispatched, so the group is not held. */
  private async failSending(actionId: string, errorCode: string): Promise<void> {
    await this.writeOutcome({ actionId, from: "sending", to: "failed", errorCode, neverDispatched: true });
    this.logger.log({ event: "send.file-failed", actionId, errorCode });
  }

  /** `queued` to `failed`: nothing was dispatched, so the group is not held. */
  private async failQueued(actionId: string, errorCode: string): Promise<void> {
    const result = await this.link.moveSendState({
      actionId,
      from: "queued",
      to: "failed",
      errorCode,
      neverDispatched: true,
    });
    this.logger.log({ event: "send.failed-queued", actionId, errorCode, state: result });
  }

  private async markerRefused(actionId: string, result: Exclude<MoveResult, "ok" | "unreachable">): Promise<void> {
    // Another dispatcher or the sweep moved the row, or the credential was refused: leave the row alone.
    if (result === "conflict" || result === "refused" || result === "invalid") {
      this.logger.log({ event: "send.marker-skipped", actionId, errorCode: result });
      return;
    }
    // The hold or the rights check said no: the send never left.
    const codes = { held: "group-held", "edit-expired": "edit-expired", forbidden: "rights-removed" } as const;
    await this.failQueued(actionId, codes[result]);
  }

  /** The answer was lost, so the write may have committed. Never send. Settle the row without a send. */
  private async markerAnswerLost(actionId: string): Promise<void> {
    const toUnknown = await this.link.moveSendState({
      actionId,
      from: "sending",
      to: "unknown",
      errorCode: "marker-lost",
    });
    if (toUnknown === "conflict") {
      // The marker did not commit: the row is still `queued`.
      await this.failQueued(actionId, "marker-failed");
      return;
    }
    if (toUnknown === "unreachable") {
      this.unsettled = { actionId, from: "sending", to: "unknown", errorCode: "marker-lost" };
    }
    this.logger.log({ event: "send.marker-lost", actionId, state: toUnknown });
  }

  private async writeOutcome(request: Parameters<SendQueueLink["moveSendState"]>[0]): Promise<void> {
    for (let attempt = 0; attempt < OUTCOME_TRIES; attempt++) {
      const result = await this.link.moveSendState(request);
      if (result === "conflict" && (request.to === "sent" || request.to === "failed")) {
        // The row left `sending` (the sweep or a restart made it `unknown`). The result is late: record it, never resend.
        const late = await this.link.recordLateResult(request.actionId, request.to);
        this.logger.log({ event: "send.late-result", actionId: request.actionId, state: request.to, errorCode: late });
        return;
      }
      if (result !== "unreachable") {
        this.logger.log({ event: "send.outcome", actionId: request.actionId, state: request.to, errorCode: result });
        return;
      }
    }
    // An `unknown` that is not stored must stop the next send: The backend still says `sending`, so it does not hold the group.
    if (request.to === "unknown") this.unsettled = request;
    // The send is not repeated. The backend sweep moves a `sending` row to `unknown` after 15 minutes.
    this.logger.log({ event: "send.outcome-lost", actionId: request.actionId, state: request.to });
  }
}

/** True when the target found again is the target the send started with. */
function sameTarget(
  first: IncomingConversation,
  again: IncomingConversation | "group-unknown" | "direct-off" | "peer-unknown",
): boolean {
  if (typeof again === "string") return false;
  return first.kind === "group"
    ? again.kind === "group" && again.groupId === first.groupId
    : again.kind === "direct" && again.peerAci === first.peerAci;
}
