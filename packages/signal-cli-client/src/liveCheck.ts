import { RefusedError, SendRejectedError, SendUnknownError, type SignalTransport, UnlinkedError } from "./types";

/** What the live check found. */
export type LiveCheckOutcome =
  | "pass"
  | "send-failed"
  | "send-unknown"
  | "refused"
  | "unlinked"
  | "no-reply"
  | "stream-lost"
  | "connect-failed";

/** The result of one live check run. */
export interface LiveCheckResult {
  /** What the run found. */
  outcome: LiveCheckOutcome;
  /** The synthetic marker. It holds no real data, so it is safe to print and to search for in logs. */
  marker: string;
  /** True when the send was accepted. */
  sent: boolean;
  /** True when the reply arrived before the timeout. */
  received: boolean;
}

/** The options of the live check. */
export interface LiveCheckOptions {
  /** The transport that the check uses. */
  transport: SignalTransport;
  /** The group that the check sends in. */
  groupId: string;
  /** Unique marker for this run, for example `SYNTH-1791400000-4821`. */
  marker: string;
  /** How long to wait for the reply after the send. */
  replyTimeoutMs: number;
}

/** Text the script sends. Synthetic only. */
export const sendText = (marker: string) => `Gateway live check ${marker} send`;
/** Text the human operator types in the test group to complete the receive step. */
export const replyText = (marker: string) => `Gateway live check ${marker} reply`;

/**
 * One synthetic send and one receive through the bridge. The caller must open the gates first.
 * The result never holds message text, the group id, a sender or an account number.
 */
export async function runLiveCheck(options: LiveCheckOptions): Promise<LiveCheckResult> {
  const { transport, groupId, marker, replyTimeoutMs } = options;
  const result: LiveCheckResult = { outcome: "connect-failed", marker, sent: false, received: false };
  const wanted = replyText(marker);

  let onReply: () => void = () => {};
  const reply = new Promise<void>((resolve) => {
    onReply = resolve;
  });
  let unlinked = false;
  let streamLost = false;

  try {
    // Open the event stream first, so the reply cannot arrive before we listen.
    await transport.connect({
      onMessage: (message) => {
        // Match on the marker text only. Any other message in the group is ignored and never kept.
        const inGroup = message.conversation.kind === "group" && message.conversation.groupId === groupId;
        if (inGroup && message.text === wanted) onReply();
      },
      onDisconnect: () => {
        streamLost = true;
        onReply();
      },
      onUnlinked: () => {
        unlinked = true;
        onReply();
      },
    });
  } catch (error) {
    // A wrong token is answered with 401 or 403 while the account is checked. That is a refusal, not a down bridge.
    result.outcome =
      error instanceof UnlinkedError
        ? "unlinked"
        : error instanceof RefusedError || error instanceof SendRejectedError
          ? "refused"
          : "connect-failed";
    await transport.close();
    return result;
  }

  // The stream broke before the send. Send nothing, so a new run does not add a second message.
  if (streamLost) {
    await transport.close();
    return result;
  }

  try {
    await transport.send(groupId, sendText(marker));
    result.sent = true;
  } catch (error) {
    result.outcome =
      error instanceof SendUnknownError ? "send-unknown" : error instanceof UnlinkedError ? "unlinked" : "send-failed";
    if (error instanceof RefusedError || error instanceof SendRejectedError) result.outcome = "refused";
    await transport.close();
    return result;
  }

  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<"timeout">((resolve) => {
    timer = setTimeout(() => resolve("timeout"), replyTimeoutMs);
  });
  const winner = await Promise.race([reply.then(() => "reply" as const), timeout]);
  clearTimeout(timer);
  await transport.close();

  if (unlinked) result.outcome = "unlinked";
  else if (streamLost) result.outcome = "stream-lost";
  else if (winner === "reply") {
    result.received = true;
    result.outcome = "pass";
  } else result.outcome = "no-reply";
  return result;
}

/** The bridge must be on this machine. The check refuses any other host. */
export function isLoopbackUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
  } catch {
    return false;
  }
}
