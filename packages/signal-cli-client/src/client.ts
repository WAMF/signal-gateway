import { createHmac, randomBytes } from "node:crypto";
import { isDataUri } from "./signalCliAdapter";
import {
  ActionIdConflictError,
  type Clock,
  type ConnectionState,
  type IncomingConversation,
  type IncomingMessage,
  type OutgoingQuote,
  RefusedError,
  type SendRecord,
  SendRejectedError,
  type SendTarget,
  type SignalTransport,
  type StopReason,
  systemClock,
  UnlinkedError,
} from "./types";

/** The options of the client. */
export interface SignalClientOptions {
  /** The transport that the client uses. */
  transport: SignalTransport;
  /** The only account this client may use. A different linked account stops the client. */
  /**
   * Pins the account. Without it the client takes the first account the bridge reports and keeps the number in memory
   * only. An unlink forgets it, so the next link may be another account.
   */
  expectedAccount?: string;
  /** The clock for time and timers. The default is the process clock. */
  clock?: Clock;
  /** Reconnect back-off. Default 1 s start, 30 s cap, doubling. */
  reconnect?: {
    /** The first delay, in milliseconds. */
    baseMs: number;
    /** The largest delay, in milliseconds. */
    maxMs: number;
  };
  /** Plaintext retention in memory. Default 5 minutes. */
  messageTtlMs?: number;
  /** Send record retention. Default 24 hours. */
  statusTtlMs?: number;
  /**
   * How long an action ID stays known after its record is purged. A repeat call in this window is not sent
   * and returns `unknown`. Default 7 days. The client keeps the ID, group and a keyed digest of the text, no text.
   */
  dedupeTtlMs?: number;
}

/** The options of one send call. */
export interface SendOptions {
  /** Set when the caller repeats an earlier attempt. An unknown action ID with this flag is not sent. */
  isRetry?: boolean;
  /** Signal timestamp of the message to edit. The send then replaces its text. */
  editTimestamp?: number;
  /** Files to send with the text, as `data:` URIs only. The client holds them in memory until the send settles. */
  attachments?: readonly string[];
  /** Quote a message in the same conversation. */
  quote?: OutgoingQuote;
}

/** The messages kept in memory, and whether the connection is live. */
export interface MessageSnapshot {
  /** The messages, oldest first. */
  messages: IncomingMessage[];
  /** True when the connection is not live. Do not present these messages as current. */
  stale: boolean;
}

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** A send that waits in the queue. Its text is cleared as soon as it is sent, cancelled or expired. */
interface Job {
  record: SendRecord;
  target: IncomingConversation;
  quote: OutgoingQuote | undefined;
  text: string | undefined;
  editTimestamp: number | undefined;
  attachments: readonly string[] | undefined;
  done: boolean;
  resolve: (record: SendRecord) => void;
  cancelExpiry: () => void;
}

/** The client between an app and a transport: keeps messages, sends, and reports state. */
export class SignalClient {
  private readonly transport: SignalTransport;
  private pinnedAccount: string | undefined;
  /** The linked account number. In memory only. */
  private account: string | undefined;
  /** The ACI of the linked account, when the bridge gives it. In memory only. */
  private accountAci: string | undefined;
  private linked = false;
  private readonly clock: Clock;
  private readonly backoff: { baseMs: number; maxMs: number };
  private readonly messageTtlMs: number;
  private readonly statusTtlMs: number;
  private readonly dedupeTtlMs: number;
  /** Random per client. It keys the text digest, so a digest cannot be matched to a guess outside this process. */
  private readonly digestKey = randomBytes(32);

  private state: ConnectionState = "stopped";
  private stopReason: StopReason | undefined = "requested";
  private attempt = 0;
  private cancelReconnect: (() => void) | undefined;
  /** Bumped on every stop and start so a late connect result is ignored. */
  private generation = 0;
  /** Bumped on every connect attempt and on every lost connection, so a late connect result is ignored. */
  private connectAttempt = 0;

  private messages: IncomingMessage[] = [];
  private readonly records = new Map<string, SendRecord>();
  /** Action IDs of purged records: group and text digest only. */
  private readonly expired = new Map<string, { groupId: string; digest: string; until: number }>();
  private readonly digests = new Map<string, string>();
  private readonly pending = new Map<string, Job & { promise: Promise<SendRecord> }>();
  /** The send chain of each conversation key (a group ID, or a peer key for a direct send). */
  private readonly groupTails = new Map<string, Promise<unknown>>();
  private readonly messageListeners = new Set<(message: IncomingMessage) => void>();
  private readonly stateListeners = new Set<(state: ConnectionState, reason?: StopReason) => void>();

  constructor(options: SignalClientOptions) {
    this.transport = options.transport;
    this.pinnedAccount = options.expectedAccount;
    this.account = options.expectedAccount;
    this.clock = options.clock ?? systemClock;
    this.backoff = options.reconnect ?? { baseMs: 1000, maxMs: 30_000 };
    this.messageTtlMs = options.messageTtlMs ?? 5 * MINUTE;
    this.statusTtlMs = options.statusTtlMs ?? 24 * HOUR;
    this.dedupeTtlMs = Math.max(options.dedupeTtlMs ?? 7 * DAY, this.statusTtlMs);
  }

  /**
   * Sets or clears the account that this client must use. The gateway calls it when the first link pins an account and
   * when an unlink clears the pin. A running client keeps its account until it stops.
   */
  expectAccount(account: string | undefined): void {
    this.pinnedAccount = account;
    if (this.state === "stopped") this.account = account;
  }

  /** True once the bridge has shown a linked account, and until an unlink. A boolean only: the number stays inside. */
  isLinked(): boolean {
    return this.linked;
  }

  /**
   * The ACI of the linked account, once connected and when the bridge gives it. The gateway reports only a keyed hash of it.
   * In memory only, never logged.
   */
  getAccountAci(): string | undefined {
    return this.accountAci;
  }

  /** The current connection state. */
  getState(): ConnectionState {
    return this.state;
  }

  /** The stop reason, when the client is stopped. */
  getStopReason(): StopReason | undefined {
    return this.state === "stopped" ? this.stopReason : undefined;
  }

  /** Add a listener for state changes. Returns the function that removes it. */
  onState(listener: (state: ConnectionState, reason?: StopReason) => void): () => void {
    this.stateListeners.add(listener);
    return () => this.stateListeners.delete(listener);
  }

  /** Add a listener for received messages. Returns the function that removes it. */
  onMessage(listener: (message: IncomingMessage) => void): () => void {
    this.messageListeners.add(listener);
    return () => this.messageListeners.delete(listener);
  }

  /** Connect. A client stopped by unlink or mismatch needs a human to call `start` again. */
  async start(): Promise<void> {
    if (this.state !== "stopped") return;
    this.generation++;
    this.stopReason = undefined;
    this.attempt = 0;
    await this.connect();
  }

  /** The account was unlinked on purpose (portal unlink). Same effect as an unlink the bridge reports. */
  async markUnlinked(): Promise<void> {
    this.halt("unlinked");
    await this.transport.close();
  }

  /** Stop the client and close the transport. */
  async stop(): Promise<void> {
    this.halt("requested");
    await this.transport.close();
  }

  /** Messages kept in memory. Anything older than the message TTL is removed first. */
  getMessages(): MessageSnapshot {
    this.purge();
    return { messages: [...this.messages], stale: this.state !== "connected" };
  }

  /** The send record of an action ID, when the client still keeps it. */
  getSendRecord(actionId: string): SendRecord | undefined {
    this.purge();
    const record = this.records.get(actionId);
    return record && { ...record };
  }

  /**
   * Send one message. One action ID sends at most once: a repeat call returns the first result.
   * A repeat with another group or text is refused with `ActionIdConflictError`.
   * The client keeps order per group. It never resends a send whose status is `unknown`.
   * Send status is in memory only. After a restart, a call marked `isRetry` with an unknown action ID
   * returns `unknown` and is not sent, because the first attempt may have gone out. A human decides.
   * After the status TTL the record is purged, but the action ID stays known for the dedupe TTL: a repeat call
   * then returns `unknown` and is not sent. Use a new action ID for a new message.
   * `stop` cancels each queued send that has not started. It settles as `failed` and its text is dropped.
   */
  send(actionId: string, target: SendTarget, text: string, options: SendOptions = {}): Promise<SendRecord> {
    try {
      return this.enqueue(actionId, typeof target === "string" ? { kind: "group", groupId: target } : target, text, options);
    } catch (error) {
      return Promise.reject(error);
    }
  }

  private enqueue(
    actionId: string,
    target: IncomingConversation,
    text: string,
    options: SendOptions,
  ): Promise<SendRecord> {
    this.purge();
    if (options.attachments?.some((item) => !isDataUri(item))) {
      throw new SendRejectedError("An attachment must be a data: URI.");
    }
    // One key per conversation: the order and the action ID check hold per group and per peer.
    const groupId = targetKey(target);
    const digest = this.digest(groupId, text, options.attachments, options.editTimestamp, options.quote);
    const ids = recordIds(target);
    const existing = this.pending.get(actionId);
    if (existing) {
      this.assertSame(actionId, groupId, digest);
      return existing.promise;
    }
    const known = this.records.get(actionId);
    if (known) {
      this.assertSame(actionId, groupId, digest);
      return Promise.resolve({ ...known });
    }
    const old = this.expired.get(actionId);
    if (old) {
      if (old.groupId !== groupId || old.digest !== digest) throw new ActionIdConflictError("The action ID is in use.");
      return Promise.resolve({ actionId, ...ids, status: "unknown", updatedAt: this.clock.now() });
    }

    if (options.isRetry) {
      const unsure: SendRecord = { actionId, ...ids, status: "unknown", updatedAt: this.clock.now() };
      this.records.set(actionId, unsure);
      this.digests.set(actionId, digest);
      this.scheduleExpiry();
      return Promise.resolve({ ...unsure });
    }

    const record: SendRecord = { actionId, ...ids, status: "queued", updatedAt: this.clock.now() };
    this.records.set(actionId, record);
    this.digests.set(actionId, digest);

    let resolve: (record: SendRecord) => void = () => {};
    const promise = new Promise<SendRecord>((r) => {
      resolve = r;
    });
    const job: Job = {
      record,
      target,
      quote: options.quote,
      text,
      editTimestamp: options.editTimestamp,
      attachments: options.attachments,
      done: false,
      resolve,
      cancelExpiry: () => {},
    };
    // Queued text must not outlive the message TTL, even behind a send that never settles.
    job.cancelExpiry = this.clock.setTimeout(() => this.complete(job, "failed"), this.messageTtlMs);
    this.pending.set(actionId, Object.assign(job, { promise }));

    const tail = this.groupTails.get(groupId) ?? Promise.resolve();
    const settled = tail
      .then(() => this.deliver(job))
      .finally(() => {
        if (this.groupTails.get(groupId) === settled) this.groupTails.delete(groupId);
      });
    this.groupTails.set(groupId, settled);
    return promise;
  }

  private assertSame(actionId: string, key: string, digest: string): void {
    const record = this.records.get(actionId);
    if (!record || recordKey(record) !== key || this.digests.get(actionId) !== digest) {
      throw new ActionIdConflictError("The action ID is in use.");
    }
  }

  private digest(
    key: string,
    text: string,
    attachments: readonly string[] = [],
    editTimestamp?: number,
    quote?: OutgoingQuote,
  ): string {
    const hmac = createHmac("sha256", this.digestKey).update(key).update("\0").update(text);
    for (const item of attachments) hmac.update("\0").update(item);
    // An edit of another message is another send, even with the same text.
    if (editTimestamp !== undefined) hmac.update("\0edit\0").update(String(editTimestamp));
    // A reply to another message is another send, even with the same text.
    if (quote !== undefined) hmac.update("\0quote\0").update(String(quote.targetSentAt)).update("\0").update(quote.authorAci);
    return hmac.digest("hex");
  }

  /** Settle a job once. Drops its text. */
  private complete(job: Job, status: SendRecord["status"]): void {
    if (job.done) return;
    job.done = true;
    job.text = undefined;
    job.attachments = undefined;
    job.cancelExpiry();
    this.pending.delete(job.record.actionId);
    job.resolve(this.finish(job.record, status));
  }

  private async deliver(job: Job): Promise<void> {
    if (job.done) return; // Cancelled or expired while it waited.
    const text = job.text;
    const attachments = job.attachments;
    job.text = undefined;
    job.attachments = undefined;
    job.cancelExpiry();
    if (text === undefined || this.state !== "connected") return this.complete(job, "failed");
    this.setStatus(job.record, "sending");
    try {
      // A group target goes as its ID string, so a transport without direct sends keeps working.
      const target = job.target.kind === "group" ? job.target.groupId : job.target;
      const result = await this.transport.send(target, text, {
        ...(job.editTimestamp === undefined ? {} : { editTimestamp: job.editTimestamp }),
        ...(attachments === undefined ? {} : { attachments }),
        ...(job.quote === undefined ? {} : { quote: job.quote }),
      });
      job.record.sentAt = result.sentAt;
      this.complete(job, "sent");
    } catch (error) {
      if (error instanceof UnlinkedError) {
        this.halt("unlinked");
        this.complete(job, "unknown");
      } else if (error instanceof RefusedError) {
        this.halt("refused");
        this.complete(job, "failed");
      } else if (error instanceof SendRejectedError) this.complete(job, "failed");
      // SendUnknownError and any unclassified error: the send may have happened.
      else this.complete(job, "unknown");
    }
  }

  private setStatus(record: SendRecord, status: SendRecord["status"]): void {
    record.status = status;
    record.updatedAt = this.clock.now();
  }

  private finish(record: SendRecord, status: SendRecord["status"]): SendRecord {
    this.setStatus(record, status);
    this.scheduleExpiry();
    return { ...record };
  }

  /** Purge on a timer, so records go on time even when nobody calls a getter. */
  private scheduleExpiry(): void {
    this.clock.setTimeout(() => this.purge(), this.statusTtlMs);
    this.clock.setTimeout(() => this.purge(), this.dedupeTtlMs);
  }

  private async connect(): Promise<void> {
    const generation = this.generation;
    const attempt = ++this.connectAttempt;
    const current = () => generation === this.generation && attempt === this.connectAttempt;
    this.setState("connecting");
    try {
      const { account, accountAci } = await this.transport.connect({
        onMessage: (message) => {
          if (current()) this.receive(message);
        },
        onDisconnect: () => {
          // A disconnect also ends a connect that has not finished. Its late result is then ignored.
          if (current()) {
            this.connectAttempt++;
            this.lostConnection();
          }
        },
        onUnlinked: () => {
          if (generation === this.generation) this.halt("unlinked");
        },
      });
      if (!current()) {
        // Stopped, or the stream broke while connecting. Do not leave this attempt's stream open.
        if (generation === this.generation) await this.transport.close();
        return;
      }
      this.account ??= account;
      if (account !== this.account) {
        this.halt("account-mismatch");
        await this.transport.close();
        return;
      }
      this.accountAci = accountAci;
      this.attempt = 0;
      this.linked = true;
      this.setState("connected");
    } catch (error) {
      if (!current()) return;
      if (error instanceof UnlinkedError) {
        this.halt("unlinked");
        return;
      }
      if (error instanceof RefusedError) {
        // A wrong or revoked token will not heal by retrying. Stop and let a human fix the credential.
        this.halt("refused");
        await this.transport.close();
        return;
      }
      this.lostConnection();
    }
  }

  private receive(message: Omit<IncomingMessage, "receivedAt">): void {
    // Take no text before the account check has passed. During `connecting` the account is not yet known.
    if (this.state !== "connected") return;
    const full: IncomingMessage = { ...message, receivedAt: this.clock.now() };
    this.purge();
    this.messages.push(full);
    // Drop the text when it expires, even if nobody reads it.
    this.clock.setTimeout(() => this.purge(), this.messageTtlMs);
    for (const listener of this.messageListeners) listener(full);
  }

  private lostConnection(): void {
    if (this.state === "stopped") return;
    this.setState("stale");
    this.cancelReconnect?.();
    const delay = Math.min(this.backoff.baseMs * 2 ** this.attempt, this.backoff.maxMs);
    this.attempt++;
    const generation = this.generation;
    this.cancelReconnect = this.clock.setTimeout(() => {
      this.cancelReconnect = undefined;
      if (generation === this.generation && this.state === "stale") void this.connect();
    }, delay);
  }

  /** Stop for good. Clears text from memory and refuses later sends. */
  private halt(reason: StopReason): void {
    this.generation++;
    if (reason === "unlinked") {
      this.account = this.pinnedAccount;
      this.accountAci = undefined;
      this.linked = false;
    }
    this.stopReason = reason;
    this.cancelReconnect?.();
    this.cancelReconnect = undefined;
    this.messages = [];
    // Queued sends that have not started never go out, and their text is dropped now.
    for (const job of [...this.pending.values()]) {
      if (job.record.status === "queued") this.complete(job, "failed");
    }
    this.setState("stopped", reason);
  }

  private setState(state: ConnectionState, reason?: StopReason): void {
    if (this.state === state && state !== "stopped") return;
    this.state = state;
    for (const listener of this.stateListeners) listener(state, reason);
  }

  private purge(): void {
    const now = this.clock.now();
    this.messages = this.messages.filter((m) => now - m.receivedAt < this.messageTtlMs);
    for (const [id, record] of this.records) {
      const done = record.status !== "queued" && record.status !== "sending";
      if (done && now - record.updatedAt >= this.statusTtlMs) {
        this.records.delete(id);
        const digest = this.digests.get(id);
        this.digests.delete(id);
        if (digest)
          this.expired.set(id, { groupId: recordKey(record), digest, until: record.updatedAt + this.dedupeTtlMs });
      }
    }
    for (const [id, old] of this.expired) if (now >= old.until) this.expired.delete(id);
  }
}

/** The key of a conversation: the group ID, or a peer key that no group ID can equal (a group ID has no NUL). */
function targetKey(target: IncomingConversation): string {
  return target.kind === "group" ? target.groupId : `direct\0${target.peerAci}`;
}

function recordKey(record: SendRecord): string {
  return record.peerAci === undefined ? record.groupId : targetKey({ kind: "direct", peerAci: record.peerAci });
}

function recordIds(target: IncomingConversation): Pick<SendRecord, "groupId" | "peerAci"> {
  return target.kind === "group" ? { groupId: target.groupId } : { groupId: "", peerAci: target.peerAci };
}
