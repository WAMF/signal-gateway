import { beforeEach, describe, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { type IncomingMessage, SignalClient } from "@wamf/signal-cli-client";
import { FakeTransport } from "@wamf/signal-cli-client/fake";
import { flush, ManualClock } from "@wamf/signal-cli-client/testing";
import type { UploadResult } from "./attachmentLink";
import type { IngestAttachment, IngestConversation, IngestLink, IngestRequest } from "./ingestLink";
import { createLogger } from "./logger";
import { aciRef } from "./peerMap";
import { Receiver } from "./receiver";
import type { QueuedDirectSend, QueuedSend } from "./sendQueueLink";
import type { HeartbeatAccount, StateLink } from "./stateLink";

/**
 * Contract tests for the 1.0.0 shapes. An app pins 1.0.0,
 * so each of these shapes must stay as it is until the next major version. The type checks fail at `tsc`; the rest fail at run.
 */

// --- Type-level contract. `tsc --noEmit` runs these: a removed field that comes back is a compile error. ---

type Has<T, K extends PropertyKey> = K extends keyof T ? true : false;
type StoredAttachment = Extract<IngestAttachment, { kind: "stored" }>;
const typeContract: {
  // The own-account flag is `fromOwnAccount`, in the client message and in the ingest request.
  incomingHasFromOwnAccount: Has<IncomingMessage, "fromOwnAccount">;
  ingestHasFromOwnAccount: Has<IngestRequest, "fromOwnAccount">;
  // `storageId` is now `fileRef`, in the upload result and in a stored file.
  storedHasFileRef: Has<StoredAttachment, "fileRef">;
  storedHasStorageId: Has<StoredAttachment, "storageId">;
  uploadHasFileRef: Has<Exclude<UploadResult, "failed">, "fileRef">;
  uploadHasStorageId: Has<Exclude<UploadResult, "failed">, "storageId">;
  // `IncomingMessage.groupId` is now a group-or-direct union, `conversation`.
  incomingHasConversation: Has<IncomingMessage, "conversation">;
  incomingHasGroupId: Has<IncomingMessage, "groupId">;
  incomingKinds: IncomingMessage["conversation"]["kind"];
  // `IngestRequest.groupAlias` is now `conversation: { kind, ref }`.
  ingestHasConversation: Has<IngestRequest, "conversation">;
  ingestHasGroupAlias: Has<IngestRequest, "groupAlias">;
  ingestConversationKeys: keyof IngestConversation;
  ingestKinds: IngestConversation["kind"];
  // A new ACI ref beside the unchanged `senderRef`.
  ingestHasSenderRef: Has<IngestRequest, "senderRef">;
  ingestHasSenderAciRef: Has<IngestRequest, "senderAciRef">;
  incomingHasSenderAci: Has<IncomingMessage, "senderAci">;
  // The quote in and out, the direct send, the own-account ACI ref.
  incomingHasQuote: Has<IncomingMessage, "quote">;
  ingestHasQuote: Has<IngestRequest, "quote">;
  queuedHasQuote: Has<QueuedSend, "quote">;
  directSendHasPeerRef: Has<QueuedDirectSend, "peerRef">;
  heartbeatAccountHasAciRef: Has<HeartbeatAccount, "accountAciRef">;
  heartbeatTakesAccount: Parameters<StateLink["heartbeat"]>[4];
  // Native mentions, as ACI refs.
  incomingHasMentionAcis: Has<IncomingMessage, "mentionAcis">;
  ingestHasMentions: Has<IngestRequest, "mentions">;
} = {
  incomingHasFromOwnAccount: true,
  ingestHasFromOwnAccount: true,
  storedHasFileRef: true,
  storedHasStorageId: false,
  uploadHasFileRef: true,
  uploadHasStorageId: false,
  incomingHasConversation: true,
  incomingHasGroupId: false,
  incomingKinds: "group" as "group" | "direct",
  ingestHasConversation: true,
  ingestHasGroupAlias: false,
  ingestConversationKeys: "kind" as "kind" | "ref",
  ingestKinds: "group" as "group" | "direct",
  ingestHasSenderRef: true,
  ingestHasSenderAciRef: true,
  incomingHasSenderAci: true,
  incomingHasQuote: true,
  ingestHasQuote: true,
  queuedHasQuote: true,
  directSendHasPeerRef: true,
  heartbeatAccountHasAciRef: true,
  heartbeatTakesAccount: { accountAciRef: "r" },
  incomingHasMentionAcis: true,
  ingestHasMentions: true,
};
// A group send names only a group alias, and a send cannot name a group and a peer at once.
const groupSend: QueuedSend = { actionId: "a", groupAlias: "g", acceptedAt: "t", text: "" };
// @ts-expect-error A send names a group or a peer, not both.
const bothSend: QueuedSend = { actionId: "a", groupAlias: "g", peerRef: "p", acceptedAt: "t", text: "" };

// Both union members exist, with their own fields.
const groupConversation: IncomingMessage["conversation"] = { kind: "group", groupId: "g" };
const directConversation: IncomingMessage["conversation"] = { kind: "direct", peerAci: "a" };
// @ts-expect-error A direct conversation has no group ID.
const badDirect: IncomingMessage["conversation"] = { kind: "direct", groupId: "g" };
const badIngest: IngestRequest = {
  // @ts-expect-error The old ingest field is gone.
  groupAlias: "g",
  eventKey: "k",
  epoch: 1,
  groupSeq: 1,
  signalTimestamp: 1,
  text: "",
};

test("the type-level contract compiles (the values only keep the checks alive)", () => {
  expect(Object.keys(typeContract).length).toBe(24);
  expect([groupConversation, directConversation, badDirect, badIngest, groupSend, bothSend].length).toBe(6);
});

// --- Run-time contract, through the receiver: what an app gets in `IngestRequest`. ---

const ACCOUNT = "+10000000000";
const SENDER = "+19999999999";
const ACI = "00000000-0000-4000-8000-000000000001";
const GROUP_ID = "synthetic-group-id";
const ALIAS = "test-group";
const KEY = Buffer.from("synthetic-sender-ref-key");
/** The original form of each digest, written out here so a change to the receiver cannot move it unseen. */
const hmac = (...parts: string[]) => createHmac("sha256", KEY).update(parts.join("\0")).digest("hex");

let transport: FakeTransport;
let calls: IngestRequest[];
let lines: string[];

beforeEach(async () => {
  transport = new FakeTransport(ACCOUNT);
  const client = new SignalClient({ transport, expectedAccount: ACCOUNT, clock: new ManualClock() });
  calls = [];
  lines = [];
  const link: IngestLink = { ingest: async (request) => (calls.push(request), "ok") };
  new Receiver({
    client,
    link,
    gateway: { isOpen: () => true },
    groups: { [ALIAS]: GROUP_ID },
    logger: createLogger((line) => lines.push(line)),
    epoch: 1,
    eventKeySecret: KEY,
  }).start();
  await client.start();
});

const settle = async () => {
  for (let i = 0; i < 5; i++) await flush();
};
const group = { kind: "group" as const, groupId: GROUP_ID };

describe("1.0.0 ingest contract", () => {
  test("a group message has `conversation: { kind: 'group', ref: <group alias> }` and no `groupAlias`", async () => {
    transport.pushMessage({ conversation: group, sender: SENDER, sentAt: 1_000, text: "one" });
    await settle();
    expect(calls[0]?.conversation).toEqual({ kind: "group", ref: ALIAS });
    expect(calls[0]).not.toHaveProperty("groupAlias");
  });

  test("`senderRef` keeps its original value, and the event key keeps its original value", async () => {
    transport.pushMessage({ conversation: group, sender: SENDER, senderAci: ACI, sentAt: 1_000, text: "one" });
    await settle();
    expect(calls[0]?.senderRef).toBe(hmac("sender", SENDER));
    expect(calls[0]?.eventKey).toBe(hmac("event", GROUP_ID, SENDER, "1000"));
  });

  test("the ACI ref is a keyed digest of the ACI with its own use name, beside `senderRef`", async () => {
    transport.pushMessage({ conversation: group, sender: SENDER, senderAci: ACI, sentAt: 1_000, text: "one" });
    await settle();
    expect(calls[0]?.senderAciRef).toBe(hmac("sender-aci", ACI));
    expect(calls[0]?.senderAciRef).not.toBe(calls[0]?.senderRef);
    expect(JSON.stringify(calls[0])).not.toContain(ACI);
  });

  test("the ACI ref stays the same when number privacy changes the sender ID; `senderRef` does not", async () => {
    transport.pushMessage({ conversation: group, sender: SENDER, senderAci: ACI, sentAt: 1_000, text: "one" });
    transport.pushMessage({ conversation: group, sender: ACI, senderAci: ACI, sentAt: 2_000, text: "two" });
    await settle();
    expect(calls[0]?.senderAciRef).toBe(calls[1]?.senderAciRef as string);
    expect(calls[0]?.senderRef).not.toBe(calls[1]?.senderRef as string);
    // Same ID, other use name: the ACI ref never equals a `senderRef`, even when the sender ID is the ACI.
    expect(calls[1]?.senderAciRef).not.toBe(calls[1]?.senderRef as string);
  });

  test("no ACI from Signal gives no ACI ref", async () => {
    transport.pushMessage({ conversation: group, sender: SENDER, sentAt: 1_000, text: "one" });
    await settle();
    expect(calls[0]).toHaveProperty("senderRef");
    expect(calls[0]).not.toHaveProperty("senderAciRef");
  });

  test("a message from the account's own phone is `fromOwnAccount` with no sender ref of either kind", async () => {
    transport.pushMessage({ conversation: group, sender: ACCOUNT, sentAt: 1_000, text: "one", fromOwnAccount: true });
    await settle();
    expect(calls[0]?.fromOwnAccount).toBe(true);
    expect(calls[0]).not.toHaveProperty("senderRef");
    expect(calls[0]).not.toHaveProperty("senderAciRef");
    expect(calls[0]?.eventKey).toBe(hmac("event-sent", GROUP_ID, "1000"));
  });

  test("with `directMessages` false (the default) a direct message is dropped with a fixed code", async () => {
    transport.pushMessage({
      conversation: { kind: "direct", peerAci: ACI },
      sender: SENDER,
      senderAci: ACI,
      sentAt: 1,
      text: "x",
    });
    await settle();
    expect(calls).toEqual([]);
    expect(lines.join("\n")).toContain('"errorCode":"direct-off"');
    expect(lines.join("\n")).not.toContain(ACI);
  });

  test("with `directMessages` true a direct message is `{ kind: 'direct', ref }`, and `ref` is the peer's `senderAciRef`", async () => {
    const direct = new FakeTransport(ACCOUNT);
    const client = new SignalClient({ transport: direct, expectedAccount: ACCOUNT, clock: new ManualClock() });
    const seen: IngestRequest[] = [];
    new Receiver({
      client,
      link: { ingest: async (request) => (seen.push(request), "ok") },
      gateway: { isOpen: () => true },
      groups: { [ALIAS]: GROUP_ID },
      logger: createLogger(() => {}),
      epoch: 1,
      eventKeySecret: KEY,
      directMessages: true,
    }).start();
    await client.start();
    direct.pushMessage({ conversation: { kind: "direct", peerAci: ACI }, sender: SENDER, senderAci: ACI, sentAt: 1, text: "x" });
    await settle();
    expect(seen[0]?.conversation).toEqual({ kind: "direct", ref: hmac("sender-aci", ACI) });
    expect(seen[0]?.senderAciRef).toBe(seen[0]?.conversation.ref as string);
    expect(aciRef(KEY, ACI)).toBe(hmac("sender-aci", ACI));
  });

  test("a quote is `{ signalTimestamp, authorAciRef }`, keyed like `senderAciRef`", async () => {
    transport.pushMessage({ ...{ conversation: group, sender: SENDER, sentAt: 2_000, text: "r" }, quote: { targetSentAt: 1_000, authorAci: ACI } });
    await settle();
    expect(calls[0]?.quote).toEqual({ signalTimestamp: 1_000, authorAciRef: hmac("sender-aci", ACI) });
  });
});

// A native mention reaches the app as the ACI ref of the mentioned account. Run in both `directMessages` modes.
describe.each([false, true])("1.0.0 ingest contract: native mentions (directMessages %p)", (directMessages) => {
  const MENTIONED = "00000000-0000-4000-8000-000000000002";
  let mentionTransport: FakeTransport;
  let seen: IngestRequest[];
  let logged: string[];

  beforeEach(async () => {
    mentionTransport = new FakeTransport(ACCOUNT);
    const client = new SignalClient({ transport: mentionTransport, expectedAccount: ACCOUNT, clock: new ManualClock() });
    seen = [];
    logged = [];
    new Receiver({
      client,
      link: { ingest: async (request) => (seen.push(request), "ok") },
      gateway: { isOpen: () => true },
      groups: { [ALIAS]: GROUP_ID },
      logger: createLogger((line) => logged.push(line)),
      epoch: 1,
      eventKeySecret: KEY,
      directMessages,
    }).start();
    await client.start();
  });

  test("a group message with one native mention has `mentions: [<ACI ref>]`, keyed like `senderAciRef`", async () => {
    mentionTransport.pushMessage({
      conversation: group,
      sender: SENDER,
      senderAci: ACI,
      sentAt: 1_000,
      text: "\uFFFC hello",
      mentionAcis: [MENTIONED],
    });
    await settle();
    expect(seen[0]?.mentions).toEqual([hmac("sender-aci", MENTIONED)]);
    expect(seen[0]?.mentions?.[0]).toBe(aciRef(KEY, MENTIONED));
    expect(JSON.stringify(seen[0])).not.toContain(MENTIONED);
    expect(logged.join("\n")).not.toContain(MENTIONED);
  });

  test("a message with no mention has no `mentions` field", async () => {
    mentionTransport.pushMessage({ conversation: group, sender: SENDER, senderAci: ACI, sentAt: 1_000, text: "one" });
    await settle();
    expect(seen).toHaveLength(1);
    expect(seen[0]).not.toHaveProperty("mentions");
  });

  test("the same account mentioned twice gives one ref", async () => {
    mentionTransport.pushMessage({
      conversation: group,
      sender: SENDER,
      sentAt: 1_000,
      text: "\uFFFC \uFFFC",
      mentionAcis: [MENTIONED, MENTIONED, ACI],
    });
    await settle();
    expect(seen[0]?.mentions).toEqual([hmac("sender-aci", MENTIONED), hmac("sender-aci", ACI)]);
  });
});
