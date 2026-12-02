import { type Clock, systemClock } from "@wamf/signal-cli-client";
import type { LinkQueueLink } from "./linkQueueLink";
import type { LinkBridge } from "./linkWorker";
import type { Logger } from "./logger";

/** How soon the check tries again when the backend gives no usable answer. */
export const LINK_CHECK_RETRY_MS = 5_000;

/** The options of the link check at start. */
export interface LinkStartCheckOptions {
  /** The link queue of the gateway. */
  link: LinkQueueLink;
  /** The bridge calls that the check uses for the cleanup. */
  bridge: LinkBridge;
  /** The logger. */
  logger: Logger;
  /** The clock for the retry waits. The default is the process clock. */
  clock?: Clock;
  /** True while the process is shutting down, so the loop ends. */
  cancelled?: () => boolean;
}

/**
 * The link check at start. A scan can finish in the daemon while the gateway is down or stops
 * between `finishLink` and `completeLink`. Before the client connects, the backend must say that the link was accepted. If the
 * newest link request was cancelled, expired or never completed, every account on the bridge is removed. If the backend does
 * not answer, the check waits and the client does not connect: fail closed. Returns `"accepted"`, `"removed"`, or
 * `undefined` when the process was cancelled first.
 */
export async function checkLinkAtStart(options: LinkStartCheckOptions): Promise<"accepted" | "removed" | undefined> {
  const clock = options.clock ?? systemClock;
  while (!options.cancelled?.()) {
    const answer = await options.link.linkAccepted();
    if (answer === "accepted") return "accepted";
    if (answer === "unreachable") {
      options.logger.log({ event: "link.start-check-blocked", errorCode: "unreachable" });
      await new Promise<void>((resolve) => {
        clock.setTimeout(resolve, LINK_CHECK_RETRY_MS);
      });
      continue;
    }
    try {
      for (const account of await options.bridge.listAccounts()) {
        await options.bridge.unlink(account);
        options.logger.log({ event: "link.cleaned" });
        await options.link.recordAccountRemoved("late");
      }
    } catch {
      // The account may still be there. The client must not connect, so the check tries again.
      options.logger.log({ event: "link.failed", errorCode: "cleanup-failed" });
      await new Promise<void>((resolve) => {
        clock.setTimeout(resolve, LINK_CHECK_RETRY_MS);
      });
      continue;
    }
    return "removed";
  }
  return undefined;
}
