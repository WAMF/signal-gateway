// CI only (consumer job). This file imports every public entry point of the packed packages, as a Convex backend would.
// TypeScript 5.8 with a Convex tsconfig must accept it. A type error here means a built `.d.ts` does not work in a Convex backend.
import {
  type Clock,
  type ConnectionState,
  type IncomingConversation,
  type IncomingMessage,
  incomingMessageSchema,
  type PlaceholderType,
  proxyAllowsSend,
  SendRejectedError,
  type SendTarget,
  SignalClient,
  type SignalClientOptions,
  systemClock,
} from "@wamf/signal-cli-client";
import { checkBytes, MAX_ATTACHMENT_BYTES, normalizeContentType } from "@wamf/signal-cli-client/attachment-rules";
import { FakeTransport } from "@wamf/signal-cli-client/fake";
import { isLoopbackUrl, type LiveCheckResult } from "@wamf/signal-cli-client/live-check";
import { cleanSenderName, SENDER_NAME_MAX_LENGTH } from "@wamf/signal-cli-client/sender-name";
import { ManualClock } from "@wamf/signal-cli-client/testing";
import {
  aciRef,
  type ConnectorAdapter,
  type HeartbeatAccount,
  type IngestRequest,
  memoryPeerMapStore,
  PeerMap,
  type QueuedSend,
} from "@wamf/signal-gateway";
import {
  type ContractHarness,
  type ContractRunner,
  createFakeAdapter,
  runAdapterContract,
} from "@wamf/signal-gateway/testing";

export function describeConversation(message: IncomingMessage): string {
  const conversation: IncomingConversation = message.conversation;
  return conversation.kind;
}

export function parseIncoming(raw: unknown): IncomingMessage | undefined {
  const parsed = incomingMessageSchema.safeParse(raw);
  return parsed.success ? parsed.data : undefined;
}

export const request: IngestRequest = {
  conversation: { kind: "group", ref: "g" },
  eventKey: "k",
  epoch: 1,
  groupSeq: 1,
  signalTimestamp: 1,
  text: "t",
};

export async function ingestOnce(adapter: ConnectorAdapter): Promise<string> {
  return adapter.ingest.ingest(request);
}

export const harness: ContractHarness = createFakeAdapter();
export const state: ConnectionState = "connected";
export const placeholder: PlaceholderType = "poll";
export const clock: Clock = new ManualClock();
export const now: number = systemClock.now();
export const limits = [MAX_ATTACHMENT_BYTES, SENDER_NAME_MAX_LENGTH] as const;
export const contentType: string = normalizeContentType("image/PNG");
export const byteCheck: "ok" | "size" | "signature" = checkBytes(contentType, new Uint8Array());
export const senderName: string | undefined = cleanSenderName("Ana");
export const loopback: boolean = isLoopbackUrl("http://127.0.0.1:8080");
export type CheckResult = LiveCheckResult;
export type ClientOptions = SignalClientOptions;
export const classes = [SignalClient, FakeTransport, SendRejectedError] as const;

/** A consumer passes its own runner. This shape is the minimum a runner must give. */
export function runWith(runner: ContractRunner): void {
  runAdapterContract("consumer", createFakeAdapter, runner);
  runAdapterContract("consumer direct", () => createFakeAdapter({ directMessages: true }), runner, { directMessages: true });
}

// The direct send, the quote, the own-account ACI ref and the proxy rule, as a consumer uses them.
export const directSend: QueuedSend = {
  actionId: "a",
  peerRef: "p",
  acceptedAt: "t",
  text: "t",
  quote: { signalTimestamp: 1, authorAciRef: "r" },
};
export const quoted: IngestRequest = { ...request, quote: { signalTimestamp: 1, authorAciRef: "r" } };
export const account: HeartbeatAccount = { accountAciRef: aciRef(new Uint8Array(32) as Buffer, "a") };
export const directTarget: SendTarget = { kind: "direct", peerAci: "a" };
export const proxyRule: boolean = proxyAllowsSend({ groupId: "g" }, { directMessages: false });
export const peers = new PeerMap(memoryPeerMapStore());
