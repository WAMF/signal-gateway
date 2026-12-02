import { type Clock, systemClock } from "@wamf/signal-cli-client";
import type { Logger } from "./logger";
import type { SendQueueLink } from "./sendQueueLink";

/** How soon recovery tries again when the backend gives no usable answer. */
export const RECOVERY_RETRY_MS = 5_000;
/** Stops a runaway loop. One call moves 100 rows, so this covers far more than a queue limit allows. */
const MAX_ROUNDS = 100;

/** The options of the start recovery. */
export interface RecoveryOptions {
  /** The send queue link that recovery calls. */
  link: SendQueueLink;
  /** The logger. */
  logger: Logger;
  /** The clock for the retry waits. The default is the process clock. */
  clock?: Clock;
  /** True while the process is shutting down, so the loop ends. */
  cancelled?: () => boolean;
}

/**
 * Start recovery. Runs before the send worker starts, so no send can leave before it ends.
 * The backend moves every `queued` and `sending` row to `unknown`, which opens the hold, and returns the held groups.
 * This code never calls `client.send`: it has no client. If the backend does not answer, or refuses the credential,
 * recovery waits and tries again, and the worker never starts. That is the fail-closed rule. Returns the held groups,
 * or `undefined` when the process was cancelled first.
 */
export async function recoverAtStart(options: RecoveryOptions): Promise<string[] | undefined> {
  const clock = options.clock ?? systemClock;
  let rounds = 0;
  let moved = 0;
  while (!options.cancelled?.()) {
    const result = await options.link.recoverOnStart();
    if (result.state !== "ok") {
      options.logger.log({ event: "recovery.blocked", errorCode: result.state });
      await new Promise<void>((resolve) => {
        clock.setTimeout(resolve, RECOVERY_RETRY_MS);
      });
      continue;
    }
    moved += result.moved;
    rounds++;
    if (result.more && rounds < MAX_ROUNDS) continue;
    options.logger.log({ event: "recovery.done", count: moved });
    for (const groupAlias of result.held) options.logger.log({ event: "recovery.group-held", groupAlias });
    return result.held;
  }
  return undefined;
}
