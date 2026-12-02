import {
  type IncomingMessage,
  type OutgoingQuote,
  RefusedError,
  SendRejectedError,
  type SendResult,
  type SendTarget,
  SendUnknownError,
  type SignalTransport,
  type TransportEvents,
  type TransportSendOptions,
  UnlinkedError,
} from "./types";

/** What the fake does with the next `send` call. */
export type FakeSendOutcome = "ok" | "reject" | "unknown" | "unlinked" | "refused";

/**
 * In-memory transport for tests. No network, no Signal account. Holds only what a test pushes in.
 * Sent text is kept for assertions in a test run only.
 */
export class FakeTransport implements SignalTransport {
  /** The account number that `connect` reports. */
  account: string;
  /** Messages the fake received through `send`, in order. */
  readonly sent: {
    /** The target group ID. Empty for a direct send. */
    groupId: string;
    /** Set for a direct send: the peer ACI. `groupId` is then empty. */
    peerAci?: string;
    /** The sent text. */
    text: string;
    /** Set when the send is an edit. */
    editTimestamp?: number;
    /** The sent files, as `data:` URIs. */
    attachments?: readonly string[];
    /** The quote of the send, when it quotes. */
    quote?: OutgoingQuote;
  }[] = [];
  /** The ACI that `connect` reports for the account. Absent: the fake gives none, like an older bridge. */
  accountAci: string | undefined;
  /** Mirrors the bridge option: a direct send is refused unless it is true. */
  directMessages = false;
  /** The number of times a test called `connect`. */
  connectCalls = 0;
  /** The number of times a test called `close`. */
  closeCalls = 0;
  /** When set, `connect` rejects with this error once. */
  connectError: Error | undefined;
  /** Runs inside `connect`, before it resolves. Lets a test push a message before the account check. */
  duringConnect: (() => void) | undefined;
  private nextOutcome: FakeSendOutcome = "ok";
  private gate: Promise<void> | undefined;
  private connectGate: Promise<void> | undefined;
  private events: TransportEvents | undefined;
  private clockMs = 1_000;

  constructor(account = "+10000000000") {
    this.account = account;
  }

  /** Open the event stream. Resolves with the account. */
  async connect(events: TransportEvents): Promise<{
    /** The account number that the fake is linked to. */
    account: string;
    /** The account ACI, when the fake gives one. */
    accountAci?: string;
  }> {
    this.connectCalls++;
    if (this.connectError) {
      const error = this.connectError;
      this.connectError = undefined;
      throw error;
    }
    this.events = events;
    this.duringConnect?.();
    if (this.connectGate) await this.connectGate;
    return { account: this.account, ...(this.accountAci === undefined ? {} : { accountAci: this.accountAci }) };
  }

  async send(target: SendTarget, text: string, options: TransportSendOptions = {}): Promise<SendResult> {
    if (typeof target !== "string" && target.kind === "direct" && !this.directMessages)
      throw new SendRejectedError("Direct sends are off on the fake bridge.");
    const to =
      typeof target === "string"
        ? { groupId: target }
        : target.kind === "group"
          ? { groupId: target.groupId }
          : { groupId: "", peerAci: target.peerAci };
    if (this.gate) await this.gate;
    const outcome = this.nextOutcome;
    this.nextOutcome = "ok";
    if (outcome === "reject") throw new SendRejectedError("Rejected by the fake bridge.");
    if (outcome === "refused") throw new RefusedError("Refused by the fake bridge.");
    if (outcome === "unlinked") throw new UnlinkedError("Unlinked on the fake bridge.");
    // For "unknown" the message may be delivered or not. The fake records it so a test can count duplicates.
    this.sent.push({
      ...to,
      text,
      ...(options.editTimestamp === undefined ? {} : { editTimestamp: options.editTimestamp }),
      ...(options.attachments === undefined ? {} : { attachments: options.attachments }),
      ...(options.quote === undefined ? {} : { quote: options.quote }),
    });
    if (outcome === "unknown") throw new SendUnknownError("No answer from the fake bridge.");
    return { sentAt: this.clockMs++ };
  }

  /** Close the fake transport. */
  async close(): Promise<void> {
    this.closeCalls++;
    this.events = undefined;
  }

  /** Make the next `send` fail with this outcome. */
  failNextSend(outcome: Exclude<FakeSendOutcome, "ok">): void {
    this.nextOutcome = outcome;
  }

  /** Hold every `send` until the returned function is called. Lets a test see the `sending` state. */
  holdSends(): () => void {
    let release: () => void = () => {};
    this.gate = new Promise<void>((resolve) => {
      release = () => {
        this.gate = undefined;
        resolve();
      };
    });
    return release;
  }

  /** Hold every `connect` after it registers its events, until the returned function is called. */
  holdConnects(): () => void {
    let release: () => void = () => {};
    this.connectGate = new Promise<void>((resolve) => {
      release = () => {
        this.connectGate = undefined;
        resolve();
      };
    });
    return release;
  }

  /** Deliver a message to the connected events. */
  pushMessage(message: Omit<IncomingMessage, "receivedAt">): void {
    this.events?.onMessage(message);
  }

  /** Tell the connected events that the stream broke. */
  dropConnection(): void {
    this.events?.onDisconnect();
  }

  /** Tell the connected events that the account is no longer linked. */
  unlink(): void {
    this.events?.onUnlinked();
  }
}
