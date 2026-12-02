import type { LinkWriteResult } from "./linkQueueLink";

/** Why an account was removed. */
export type AccountRemovedReason = "foreign" | "late";

/** Writes one `account-removed` event. `eventKey` is the same for every try of one event, so the backend writes it once. */
export type SendAccountRemoved = (reason: AccountRemovedReason, eventKey: string) => Promise<LinkWriteResult>;

/** Tries in one call. The wait doubles after each try. */
const TRIES = 4;
const FIRST_WAIT_MS = 1_000;
/** An event that still fails stays here for the next flush. The queue is bounded, so a long outage cannot fill memory. */
const MAX_PENDING = 50;

type Pending = { reason: AccountRemovedReason; eventKey: string };

/**
 * Keeps the `account-removed` audit event from being lost when the backend does not answer. Each event gets one key. A
 * try that gets no usable answer is repeated with the same key, so an event that the backend wrote but did not confirm is not
 * written twice (the backend ignores a key it holds). An event that still fails after all tries waits in memory and goes out at the
 * next `flush`. Only `unreachable` is retried: `ok`, `conflict` and `refused` are final. A restart loses the waiting events.
 * Cleanup never waits for this: the account is already removed when the event is written.
 */
export class AccountRemovedAudit {
  private pending: Pending[] = [];
  private running: Promise<void> | undefined;

  constructor(
    private readonly send: SendAccountRemoved,
    private readonly sleep: (ms: number) => Promise<void> = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    private readonly newKey: () => string = () => crypto.randomUUID(),
  ) {}

  /** Writes the event, with retries. Resolves when it is written, final or queued. */
  async record(reason: AccountRemovedReason): Promise<void> {
    if (this.pending.length >= MAX_PENDING) this.pending.shift();
    this.pending.push({ reason, eventKey: this.newKey() });
    await this.flush();
  }

  /** Sends the waiting events in order. Stops at the first one that gets no answer. */
  flush(): Promise<void> {
    this.running ??= this.drain().finally(() => {
      this.running = undefined;
    });
    return this.running;
  }

  /** The number of events that still wait for a send. */
  get waiting(): number {
    return this.pending.length;
  }

  private async drain(): Promise<void> {
    while (this.pending[0] !== undefined) {
      const next = this.pending[0];
      let result: LinkWriteResult = "unreachable";
      for (let attempt = 0; attempt < TRIES && result === "unreachable"; attempt++) {
        if (attempt > 0) await this.sleep(FIRST_WAIT_MS * 2 ** (attempt - 1));
        result = await this.send(next.reason, next.eventKey);
      }
      if (result === "unreachable") return;
      // By identity: `record` may have dropped this entry while it was sent, and `shift` would remove the next one.
      const at = this.pending.indexOf(next);
      if (at >= 0) this.pending.splice(at, 1);
    }
  }
}
