import { z } from "zod";
import {
  accountsSchema,
  type BridgeConnection,
  checkBridgeUrl,
  openBridgeConnection,
  postRpc,
  rpcResponseSchema,
} from "./bridgeRpc";
import { messageFromEvent } from "./envelope";
import { isAci, isDataUri, toSendParams } from "./signalCliAdapter";
import {
  type IncomingConversation,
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

/** The options of the bridge transport. */
export interface BridgeTransportOptions {
  /**
   * Which groups the transport serves. A string is the one group that the transport serves. A function is asked for every message and send,
   * so the set can change at run time (the gateway reads the groups of the linked account). Messages from any other group
   * are dropped, and a send to any other group is refused.
   */
  groupId: string | ((groupId: string) => boolean);
  /**
   * One-to-one chats. Default `false`: a one-to-one message is dropped and a direct send is refused,
   * so an app stays groups only. With `true`, one-to-one messages are delivered and a send may name one peer by ACI.
   */
  directMessages?: boolean;
  /** Private bridge endpoint, for example `http://signal-bridge:8080`. */
  baseUrl: string;
  /** Service credential. The bridge refuses calls without it. Keep it in server-side secret storage. */
  serviceToken: string;
  /**
   * One single-label host name (no dot, for example a container service name such as `proxy`) that may use plain `http:`.
   * For a bridge on a private container network on the same host. Not a wildcard and not an IP range. Default none.
   */
  privateHttpHost?: string;
  /** The fetch implementation to use. The default is the process fetch. */
  fetch?: typeof fetch;
  /** Time limit for one JSON-RPC call and for the event stream handshake. Default 15 s. */
  requestTimeoutMs?: number;
  /**
   * How often to ask the bridge `listAccounts` while connected, to detect an unlink. Default 60 s. 0 turns it off.
   * The event stream does not carry an unlink signal, so this check is the unlink signal.
   */
  healthCheckMs?: number;
}

const sendResultSchema = z.object({
  timestamp: z.number().int().nonnegative(),
  /** One entry per recipient. A group send reports each member. Absent for some daemon versions. */
  results: z.array(z.object({ type: z.string().optional() })).optional(),
});

/** Error text that means the account is no longer linked. */
const UNLINKED_PATTERN = /unregistered|not registered|deregistered|not linked|unlinked/i;

/**
 * JSON-RPC codes that mean the daemon refused the call before it tried to send: parse error, invalid request,
 * method not found, invalid params, and signal-cli's user error (-1, for example an unknown group).
 * Every other code, such as an I/O error during the send, may come after the message left. Those are `unknown`.
 * The codes come from the signal-cli sources and are not yet confirmed on the pinned version with a live daemon.
 */
const DEFINITE_REJECTION_CODES = new Set([-32700, -32600, -32601, -32602, -1]);

/** One event frame ends at an empty line. LF and CRLF line ends are both valid server-sent events. */
const FRAME_END = /\r?\n\r?\n/;
/** A frame larger than this is not a message. The stream is dropped so the buffer cannot grow without bound. */
const MAX_FRAME_BYTES = 256 * 1024;

export { checkBridgeUrl };

/** The least time that a send with a file waits for the bridge. */
export const FILE_SEND_TIMEOUT_MS = 120_000;

/**
 * Talks to the signal-cli bridge: JSON-RPC over HTTP for calls, server-sent events for messages.
 * Never logs or keeps message text. Errors carry no payload.
 */
export class BridgeTransport implements SignalTransport {
  private readonly connection: BridgeConnection;
  private readonly timeoutMs: number;
  private readonly serves: (groupId: string) => boolean;
  private readonly healthCheckMs: number;
  private readonly directMessages: boolean;
  private account: string | undefined;
  private abort: AbortController | undefined;

  constructor(options: BridgeTransportOptions) {
    this.connection = openBridgeConnection(options);
    this.timeoutMs = this.connection.timeoutMs;
    const { groupId } = options;
    this.serves = typeof groupId === "string" ? (id) => id === groupId : groupId;
    this.healthCheckMs = options.healthCheckMs ?? 60_000;
    this.directMessages = options.directMessages === true;
  }

  /** Open the event stream. Resolves with the linked account. */
  async connect(events: TransportEvents): Promise<{
    /** The account number that the bridge is linked to. */
    account: string;
    /** The account ACI, when the bridge gives it. */
    accountAci?: string;
  }> {
    await this.close();
    // Create the cancellation state before the first await, so `close()` can stop every step below.
    const abort = new AbortController();
    this.abort = abort;
    const closed = () => new Error("The bridge connection was closed.");

    const accounts = accountsSchema.safeParse(await this.rpc("listAccounts", {}, "connect", abort.signal));
    if (abort.signal.aborted) throw closed();
    const first = accounts.success ? accounts.data[0] : undefined;
    const account = first?.number;
    if (!account) throw new UnlinkedError("The bridge has no linked account.");
    const accountAci = first?.uuid && isAci(first.uuid) ? first.uuid : undefined;
    this.account = account;

    // The handshake has its own time limit. The stream itself has none, it lives until the bridge or `close()` ends it.
    const handshake = setTimeout(() => abort.abort(), this.timeoutMs);
    let response: Response;
    try {
      response = await this.connection.fetchFn(`${this.connection.baseUrl}/api/v1/events`, {
        headers: { ...this.connection.headers, Accept: "text/event-stream" },
        signal: abort.signal,
        redirect: "error",
      });
    } finally {
      clearTimeout(handshake);
    }
    if (abort.signal.aborted) {
      void response.body?.cancel().catch(() => {});
      throw closed();
    }
    if (response.status === 401 || response.status === 403)
      throw new RefusedError("The bridge refused the service credential.");
    if (!response.ok || !response.body) throw new Error(`Bridge event stream failed with status ${response.status}.`);
    void this.readEvents(response.body, abort, events);
    this.watchLink(abort, events);
    return { account, ...(accountAci === undefined ? {} : { accountAci }) };
  }

  async send(target: SendTarget, text: string, options: TransportSendOptions = {}): Promise<SendResult> {
    const to: IncomingConversation = typeof target === "string" ? { kind: "group", groupId: target } : target;
    if (to.kind === "group" && !this.serves(to.groupId)) throw new SendRejectedError("The group is not a served group.");
    // A direct send needs the option, and names one peer by ACI only.
    if (to.kind === "direct" && (!this.directMessages || !isAci(to.peerAci)))
      throw new SendRejectedError("Direct sends are off, or the peer is not an ACI.");
    if (options.quote !== undefined && !isAci(options.quote.authorAci))
      throw new SendRejectedError("The quote author is not an ACI.");
    const attachments = options.attachments;
    if (attachments?.some((item) => !isDataUri(item))) {
      throw new SendRejectedError("An attachment must be a data: URI.");
    }
    // A file of 20 MB is about 27 MB of request body. A timeout is an unknown outcome and holds the group, so a send with a
    // file waits longer than a text send.
    const timeoutMs =
      attachments && attachments.length > 0 ? Math.max(this.timeoutMs, FILE_SEND_TIMEOUT_MS) : this.timeoutMs;
    const result = await this.rpc(
      "send",
      toSendParams(to, text, this.account, attachments, options.editTimestamp, options.quote),
      "send",
      undefined,
      timeoutMs,
    );
    const parsed = sendResultSchema.safeParse(result);
    if (!parsed.success) throw new SendUnknownError("The bridge answered a send with an unexpected shape.");
    // A group send reports each recipient. If nobody got it, the send is not a success. A network failure
    // may still have gone out, so the status is `unknown`, never `failed`, and nothing is resent.
    const results = parsed.data.results;
    if (results && !results.some((r) => r.type === "SUCCESS")) {
      throw new SendUnknownError("The bridge reported no successful recipient.");
    }
    return { sentAt: parsed.data.timestamp };
  }

  /** Close the event stream and stop the link watch. */
  async close(): Promise<void> {
    this.abort?.abort();
    this.abort = undefined;
  }

  private async rpc(
    method: string,
    params: Record<string, unknown>,
    phase: "connect" | "send" | "health",
    cancel?: AbortSignal,
    timeoutMs: number = this.timeoutMs,
  ): Promise<unknown> {
    let response: Response;
    try {
      response = await postRpc(
        this.connection,
        method,
        params,
        cancel ? AbortSignal.any([cancel, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs),
      );
    } catch {
      // The request may have reached the bridge. For a send, the outcome is unknown.
      throw phase === "send" ? new SendUnknownError("No answer from the bridge.") : new Error("Bridge unreachable.");
    }
    if (response.status === 401 || response.status === 403) {
      throw new RefusedError("The bridge refused the service credential.");
    }
    if (!response.ok) {
      throw phase === "send"
        ? new SendUnknownError(`Bridge answered status ${response.status}.`)
        : new Error(`Bridge answered status ${response.status}.`);
    }
    const body = rpcResponseSchema.safeParse(await response.json().catch(() => undefined));
    if (!body.success) {
      throw phase === "send"
        ? new SendUnknownError("The bridge answered with an unexpected shape.")
        : new Error("The bridge answered with an unexpected shape.");
    }
    if (body.data.error) {
      if (UNLINKED_PATTERN.test(body.data.error.message)) throw new UnlinkedError("The account is not linked.");
      if (phase === "send" && DEFINITE_REJECTION_CODES.has(body.data.error.code)) {
        throw new SendRejectedError(`Bridge error code ${body.data.error.code}.`);
      }
      // Any other error during a send may come after the message left (for example an I/O error).
      throw phase === "send"
        ? new SendUnknownError(`Bridge error code ${body.data.error.code}.`)
        : new Error(`Bridge error code ${body.data.error.code}.`);
    }
    return body.data.result;
  }

  /** Ask the bridge which accounts are linked, now and then. No account, or another account, is an unlink. */
  private watchLink(abort: AbortController, events: TransportEvents): void {
    if (this.healthCheckMs <= 0) return;
    const tick = async () => {
      if (abort.signal.aborted) return;
      try {
        const accounts = accountsSchema.safeParse(await this.rpc("listAccounts", {}, "health", abort.signal));
        if (abort.signal.aborted) return;
        if (accounts.success && !accounts.data.some((a) => a.number === this.account)) {
          abort.abort();
          events.onUnlinked();
          return;
        }
      } catch (error) {
        if (abort.signal.aborted) return;
        if (error instanceof UnlinkedError) {
          abort.abort();
          events.onUnlinked();
          return;
        }
        // An unreachable bridge is not an unlink. The event stream reports a lost connection.
      }
      schedule();
    };
    const schedule = () => {
      const timer = setTimeout(() => void tick(), this.healthCheckMs);
      timer.unref?.();
      abort.signal.addEventListener("abort", () => clearTimeout(timer), { once: true });
    };
    schedule();
  }

  private async readEvents(body: ReadableStream<Uint8Array>, abort: AbortController, events: TransportEvents) {
    const decoder = new TextDecoder();
    let buffer = "";
    try {
      for await (const chunk of body) {
        buffer += decoder.decode(chunk, { stream: true });
        let match = FRAME_END.exec(buffer);
        while (match) {
          this.dispatch(buffer.slice(0, match.index), events);
          buffer = buffer.slice(match.index + match[0].length);
          match = FRAME_END.exec(buffer);
        }
        if (buffer.length > MAX_FRAME_BYTES) {
          abort.abort();
          events.onDisconnect(); // Not a stream we can read. Drop it and let the client reconnect.
          return;
        }
      }
    } catch {
      // Fall through to the disconnect below. An aborted stream is a normal close.
    }
    if (!abort.signal.aborted) events.onDisconnect();
  }

  private dispatch(block: string, events: TransportEvents): void {
    const data = block
      .split(/\r?\n/)
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).trimStart())
      .join("\n");
    if (!data) return;
    let json: unknown;
    try {
      json = JSON.parse(data);
    } catch {
      return; // Drop a malformed event. Do not log the payload.
    }
    const message = messageFromEvent(json);
    if (!message) return; // Not a group text or file message, edit or placeholder.
    // A group that is not served, or a one-to-one message with `directMessages` off: drop it before it reaches memory or listeners.
    if (message.conversation.kind === "group" ? !this.serves(message.conversation.groupId) : !this.directMessages) return;
    events.onMessage(message);
  }
}
