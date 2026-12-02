import { describe, expect, test } from "bun:test";
import { BridgeTransport } from "./bridge";
import { SignalClient } from "./client";
import { messageFromEvent } from "./envelope";
import { FakeTransport } from "./fake";
import { isAci, proxyAllowsSend, toSendParams } from "./signalCliAdapter";
import { flush, ManualClock } from "./testing";
import { type IncomingMessage, SendRejectedError } from "./types";

/**
 * One-to-one messages, quotes in and out, the account ACI and the proxy send
 * rule. Synthetic events in the signal-cli 0.14.8 shape; no real number, ACI or text.
 */

const PEER = "+10000000001";
const PEER_ACI = "00000000-0000-4000-8000-000000000001";
const OWN_ACI = "00000000-0000-4000-8000-0000000000aa";
const ACCOUNT = "+10000000000";

const directText = (extra: Record<string, unknown> = {}) => ({
  envelope: { sourceNumber: PEER, sourceUuid: PEER_ACI, timestamp: 10, dataMessage: { timestamp: 10, message: "hi", ...extra } },
});

describe("envelope", () => {
  test("a data message with no group is a one-to-one message with the sender's ACI as the peer", () => {
    expect(messageFromEvent(directText())).toEqual({
      conversation: { kind: "direct", peerAci: PEER_ACI },
      sender: PEER,
      senderAci: PEER_ACI,
      sentAt: 10,
      text: "hi",
    });
  });

  test("a one-to-one message with no sender ACI is dropped: it could never be answered", () => {
    expect(messageFromEvent({ envelope: { sourceNumber: PEER, timestamp: 1, dataMessage: { message: "x" } } })).toBeUndefined();
  });

  test("a one-to-one edit and delete keep the direct conversation; an admin delete in a direct chat is dropped", () => {
    const edit = {
      envelope: {
        sourceNumber: PEER,
        sourceUuid: PEER_ACI,
        timestamp: 20,
        editMessage: { targetSentTimestamp: 10, dataMessage: { timestamp: 20, message: "new" } },
      },
    };
    expect(messageFromEvent(edit)).toMatchObject({ conversation: { kind: "direct", peerAci: PEER_ACI }, editOf: 10, text: "new" });
    expect(messageFromEvent(directText({ message: null, remoteDelete: { timestamp: 10 } }))).toMatchObject({
      conversation: { kind: "direct", peerAci: PEER_ACI },
      deleteOf: 10,
    });
    expect(messageFromEvent(directText({ message: null, adminDelete: { targetSentTimestamp: 10 } }))).toBeUndefined();
  });

  test("a copy sent from the own phone to a person is a direct `fromOwnAccount` message with that person as the peer", () => {
    const sent = {
      envelope: {
        sourceNumber: ACCOUNT,
        timestamp: 30,
        syncMessage: { sentMessage: { timestamp: 30, message: "reply", destinationNumber: PEER, destinationUuid: PEER_ACI } },
      },
    };
    expect(messageFromEvent(sent)).toEqual({
      conversation: { kind: "direct", peerAci: PEER_ACI },
      sender: ACCOUNT,
      sentAt: 30,
      text: "reply",
      fromOwnAccount: true,
    });
  });

  test("a quote keeps the quoted timestamp and the author ACI, never the quoted text or files", () => {
    const quoted = messageFromEvent(
      directText({ quote: { id: 7, author: ACCOUNT, authorNumber: ACCOUNT, authorUuid: OWN_ACI, text: "QUOTED-TEXT", attachments: [] } }),
    );
    expect(quoted?.quote).toEqual({ targetSentAt: 7, authorAci: OWN_ACI });
    expect(JSON.stringify(quoted)).not.toContain("QUOTED-TEXT");
    const group = {
      envelope: {
        sourceNumber: PEER,
        timestamp: 10,
        dataMessage: { message: "r", groupInfo: { groupId: "g1", type: "DELIVER" }, quote: { id: 8 } },
      },
    };
    expect(messageFromEvent(group)?.quote).toEqual({ targetSentAt: 8 });
    // A quote with no valid timestamp is not kept; the message still is.
    expect(messageFromEvent(directText({ quote: { text: "x" } }))).not.toHaveProperty("quote");
  });
});

describe("envelope: native mentions", () => {
  const MENTIONED_ACI = "00000000-0000-4000-8000-000000000002";
  const groupWith = (extra: Record<string, unknown>) => ({
    envelope: {
      sourceNumber: PEER,
      sourceUuid: PEER_ACI,
      timestamp: 10,
      dataMessage: { timestamp: 10, message: "\uFFFC hi", groupInfo: { groupId: "g1", type: "DELIVER" }, ...extra },
    },
  });

  test("a mention keeps the ACI only, once each; no position, name or number", () => {
    const message = messageFromEvent(
      groupWith({
        mentions: [
          { name: "MENTION-NAME", number: "+10000000077", uuid: MENTIONED_ACI, start: 0, length: 1 },
          { name: "MENTION-NAME", number: "+10000000077", uuid: MENTIONED_ACI, start: 4, length: 1 },
          { number: "+10000000088", start: 2, length: 1 },
          { uuid: "+10000000099", start: 3, length: 1 },
          "not-an-object",
        ],
      }),
    );
    expect(message?.mentionAcis).toEqual([MENTIONED_ACI]);
    expect(message?.text).toBe("\uFFFC hi");
    const json = JSON.stringify(message);
    for (const leaked of ["MENTION-NAME", "+10000000077", "+10000000088", "+10000000099", "start", "length"])
      expect(json).not.toContain(leaked);
  });

  test("no mention, an empty list, or no mention with an ACI gives no field", () => {
    expect(messageFromEvent(groupWith({}))).not.toHaveProperty("mentionAcis");
    expect(messageFromEvent(groupWith({ mentions: [] }))).not.toHaveProperty("mentionAcis");
    expect(messageFromEvent(groupWith({ mentions: [{ number: "+10000000088", start: 0, length: 1 }] }))).not.toHaveProperty(
      "mentionAcis",
    );
    expect(messageFromEvent(groupWith({ mentions: "bad" }))).not.toHaveProperty("mentionAcis");
  });

  test("`mentions` stays a metadata field: a data message with mentions and nothing else is not a message", () => {
    const bare = groupWith({ message: null, mentions: [{ uuid: MENTIONED_ACI }] });
    expect(messageFromEvent(bare)).toBeUndefined();
    // The same envelope with text is a message, so the group and sender alone do not make the drop.
    expect(messageFromEvent(groupWith({ mentions: [{ uuid: MENTIONED_ACI }] }))?.mentionAcis).toEqual([MENTIONED_ACI]);
  });

  test("a mention in a one-to-one message is kept the same way", () => {
    expect(messageFromEvent(directText({ mentions: [{ uuid: MENTIONED_ACI, start: 0, length: 1 }] }))?.mentionAcis).toEqual([
      MENTIONED_ACI,
    ]);
  });
});

function bridgeWith(
  directMessages: boolean | undefined,
  stream = "",
  accounts: unknown = [{ number: ACCOUNT, uuid: OWN_ACI }],
) {
  const bodies: Record<string, unknown>[] = [];
  const fetchFn = (async (url: string, init?: RequestInit) => {
    if (url.endsWith("/events")) return new Response(stream);
    const body = JSON.parse(String(init?.body ?? "{}"));
    if (body.method === "send") bodies.push(body.params);
    return new Response(JSON.stringify({ jsonrpc: "2.0", result: body.method === "send" ? { timestamp: 5 } : accounts }));
  }) as unknown as typeof fetch;
  const bridge = new BridgeTransport({
    baseUrl: "https://bridge.test/",
    groupId: "group-1",
    serviceToken: "test-token",
    fetch: fetchFn,
    healthCheckMs: 0,
    ...(directMessages === undefined ? {} : { directMessages }),
  });
  return { bridge, bodies };
}

async function received(directMessages: boolean | undefined): Promise<unknown[]> {
  const stream = `data: ${JSON.stringify(directText())}\n\n`;
  const { bridge } = bridgeWith(directMessages, stream);
  const out: unknown[] = [];
  await new Promise<void>((resolve) => {
    void bridge.connect({ onMessage: (m) => out.push(m), onDisconnect: resolve, onUnlinked: () => {} });
  });
  return out;
}

describe("bridge transport", () => {
  test("one-to-one messages are dropped by default and with `directMessages: false`, and delivered with `true`", async () => {
    expect(await received(undefined)).toEqual([]);
    expect(await received(false)).toEqual([]);
    expect(await received(true)).toEqual([expect.objectContaining({ conversation: { kind: "direct", peerAci: PEER_ACI } })]);
  });

  test("a direct send is refused before any call unless `directMessages` is on, and names the peer by ACI only", async () => {
    const off = bridgeWith(false);
    await expect(off.bridge.send({ kind: "direct", peerAci: PEER_ACI }, "x")).rejects.toBeInstanceOf(SendRejectedError);
    expect(off.bodies).toEqual([]);
    const on = bridgeWith(true);
    await expect(on.bridge.send({ kind: "direct", peerAci: PEER }, "x")).rejects.toBeInstanceOf(SendRejectedError);
    expect(await on.bridge.send({ kind: "direct", peerAci: PEER_ACI }, "x")).toEqual({ sentAt: 5 });
    expect(on.bodies[0]).toMatchObject({ recipient: [PEER_ACI], message: "x" });
    expect(on.bodies[0]).not.toHaveProperty("groupId");
  });

  test("a quote goes as `quoteTimestamp` and `quoteAuthor`, with no quoted text; a bad author is refused", async () => {
    const { bridge, bodies } = bridgeWith(false);
    await bridge.send("group-1", "r", { quote: { targetSentAt: 7, authorAci: PEER_ACI } });
    expect(bodies[0]).toMatchObject({ groupId: "group-1", quoteTimestamp: 7, quoteAuthor: PEER_ACI });
    expect(bodies[0]).not.toHaveProperty("quoteMessage");
    await expect(bridge.send("group-1", "r", { quote: { targetSentAt: 7, authorAci: PEER } })).rejects.toBeInstanceOf(
      SendRejectedError,
    );
  });

  test("connect reports the account ACI from `listAccounts` when the bridge gives it, and none otherwise", async () => {
    expect((await bridgeWith(false).bridge.connect({ onMessage() {}, onDisconnect() {}, onUnlinked() {} })).accountAci).toBe(OWN_ACI);
    const old = bridgeWith(false, "", [{ number: ACCOUNT }]);
    expect(await old.bridge.connect({ onMessage() {}, onDisconnect() {}, onUnlinked() {} })).toEqual({ account: ACCOUNT });
    const bad = bridgeWith(false, "", [{ number: ACCOUNT, uuid: "not-an-aci" }]);
    expect(await bad.bridge.connect({ onMessage() {}, onDisconnect() {}, onUnlinked() {} })).toEqual({ account: ACCOUNT });
  });
});

describe("proxy send rule", () => {
  test("a group send passes in both modes", () => {
    const params = toSendParams({ kind: "group", groupId: "g1" }, "x", ACCOUNT, undefined);
    expect(proxyAllowsSend(params, { directMessages: false })).toBe(true);
    expect(proxyAllowsSend(params, { directMessages: true })).toBe(true);
  });

  test("a direct send passes only with `directMessages` on, for exactly one ACI and no group", () => {
    const params = toSendParams({ kind: "direct", peerAci: PEER_ACI }, "x", ACCOUNT, undefined);
    expect(proxyAllowsSend(params, { directMessages: false })).toBe(false);
    expect(proxyAllowsSend(params, { directMessages: true })).toBe(true);
    const on = { directMessages: true };
    expect(proxyAllowsSend({ recipient: [PEER] }, on)).toBe(false);
    expect(proxyAllowsSend({ recipient: [PEER_ACI, PEER_ACI] }, on)).toBe(false);
    expect(proxyAllowsSend({ recipient: [PEER_ACI], groupId: "g1" }, on)).toBe(false);
    expect(proxyAllowsSend({ username: ["u.01"] }, on)).toBe(false);
    expect(proxyAllowsSend({ message: "x" }, on)).toBe(false);
    expect(proxyAllowsSend(null, on)).toBe(false);
    expect(isAci(PEER_ACI)).toBe(true);
  });

  // signal-cli 0.14.8 `JsonRpcNamespace` also reads plural keys, dashed keys and `noteToSelf`.
  const off = { directMessages: false };
  const on = { directMessages: true };

  test("a group send with `recipients` (plural) is refused: signal-cli would start a chat with the number", () => {
    expect(proxyAllowsSend({ groupId: "G", recipients: ["+447700900000"], message: "x" }, off)).toBe(false);
    expect(proxyAllowsSend({ groupId: "G", recipients: ["+447700900000"], message: "x" }, on)).toBe(false);
  });

  test("a group send with `usernames` (plural) is refused", () => {
    expect(proxyAllowsSend({ groupId: "G", usernames: ["bob.01"], message: "x" }, off)).toBe(false);
    expect(proxyAllowsSend({ groupId: "G", usernames: ["bob.01"], message: "x" }, on)).toBe(false);
  });

  test("a group send with `noteToSelf` or `note-to-self` is refused", () => {
    expect(proxyAllowsSend({ groupId: "G", noteToSelf: true, message: "x" }, off)).toBe(false);
    expect(proxyAllowsSend({ groupId: "G", "note-to-self": true, message: "x" }, off)).toBe(false);
  });

  test("a direct send with a dashed `group-id` is refused, even with `directMessages` on", () => {
    expect(proxyAllowsSend({ recipient: [PEER_ACI], "group-id": "G" }, on)).toBe(false);
    expect(proxyAllowsSend({ "group-id": "G", message: "x" }, off)).toBe(false);
  });

  test("any key that `toSendParams` does not write is refused, and `account` must be a string", () => {
    expect(proxyAllowsSend({ groupId: "G", someLaterAlias: ["+447700900000"] }, off)).toBe(false);
    expect(proxyAllowsSend({ groupId: "G", account: 1 }, off)).toBe(false);
    expect(proxyAllowsSend({ groupId: "G", account: ACCOUNT }, off)).toBe(true);
    expect(proxyAllowsSend([], off)).toBe(false);
  });

  // The attachment rule of the bridge proxy: at most one attachment per send. signal-cli 0.14.8 also reads a local file path or a
  // URI as an attachment, so a send could attach a file from the cell disk. Each case runs as a group send (both modes) and as a
  // direct send (`directMessages` on), so that it is refused in `directMessages` false and true.
  const DATA_URI = "data:text/plain;base64,eA==";
  const shapes = (extra: Record<string, unknown>) => [
    { params: { groupId: "G", message: "x", ...extra }, options: off },
    { params: { groupId: "G", message: "x", ...extra }, options: on },
    { params: { recipient: [PEER_ACI], message: "x", ...extra }, options: on },
  ];

  test.each([
    ["a file path", { attachments: ["/var/lib/signal-cli/data/accounts.json"] }],
    ["a relative file path", { attachments: ["../data/accounts.json"] }],
    ["a `file:` URI", { attachments: ["file:///var/lib/signal-cli/data/accounts.json"] }],
    ["an `http:` URI", { attachments: ["http://169.254.169.254/latest/meta-data"] }],
    ["an upper-case `DATA:` prefix", { attachments: ["DATA:text/plain;base64,eA=="] }],
    ["two attachments", { attachments: [DATA_URI, DATA_URI] }],
    ["a `data:` URI and a file path", { attachments: [DATA_URI, "/etc/passwd"] }],
    ["`attachments` as a string, not an array", { attachments: DATA_URI }],
    ["an attachment that is not a string", { attachments: [{ path: "/etc/passwd" }] }],
    ["a string `editTimestamp`", { editTimestamp: "1700000000000" }],
    ["a non-finite `editTimestamp`", { editTimestamp: Number.POSITIVE_INFINITY }],
    ["a NaN `editTimestamp`", { editTimestamp: Number.NaN }],
    ["a string `quoteTimestamp`", { quoteTimestamp: "1700000000000", quoteAuthor: PEER_ACI }],
    ["a phone number as `quoteAuthor`", { quoteTimestamp: 1_700_000_000_000, quoteAuthor: PEER }],
    ["a non-string `quoteAuthor`", { quoteTimestamp: 1_700_000_000_000, quoteAuthor: 1 }],
  ])("a send with %s is refused in both modes", (_name, extra) => {
    for (const { params, options } of shapes(extra)) expect(proxyAllowsSend(params, options)).toBe(false);
  });

  test("a send with one `data:` attachment, a finite `editTimestamp` and an ACI `quoteAuthor` still passes in both modes", () => {
    const extra = { attachments: [DATA_URI], editTimestamp: 1_700_000_000_001, quoteTimestamp: 1_700_000_000_000, quoteAuthor: PEER_ACI };
    for (const { params, options } of shapes(extra)) expect(proxyAllowsSend(params, options)).toBe(true);
    for (const { params, options } of shapes({ attachments: [] })) expect(proxyAllowsSend(params, options)).toBe(true);
  });

  test("the full output of `toSendParams` still passes for a group send and a direct send", () => {
    const quote = { targetSentAt: 1_700_000_000_000, authorAci: PEER_ACI };
    const group = toSendParams({ kind: "group", groupId: "g1" }, "x", ACCOUNT, ["data:text/plain;base64,eA=="], 1_700_000_000_001, quote);
    const direct = toSendParams({ kind: "direct", peerAci: PEER_ACI }, "x", ACCOUNT, ["data:text/plain;base64,eA=="], undefined, quote);
    const noAccount = toSendParams({ kind: "group", groupId: "g1" }, "x", undefined, undefined);
    expect(proxyAllowsSend(group, off)).toBe(true);
    expect(proxyAllowsSend(direct, on)).toBe(true);
    expect(proxyAllowsSend(direct, off)).toBe(false);
    expect(proxyAllowsSend(noAccount, off)).toBe(true);
  });
});

describe("client", () => {
  async function started(directMessages: boolean) {
    const transport = new FakeTransport(ACCOUNT);
    transport.directMessages = directMessages;
    transport.accountAci = OWN_ACI;
    const client = new SignalClient({ transport, expectedAccount: ACCOUNT, clock: new ManualClock() });
    await client.start();
    return { transport, client };
  }

  test("the client keeps the account ACI while linked and forgets it at an unlink", async () => {
    const { transport, client } = await started(false);
    expect(client.getAccountAci()).toBe(OWN_ACI);
    transport.unlink();
    expect(client.getAccountAci()).toBeUndefined();
  });

  test("a direct send has its own record with the peer ACI, and an action ID cannot move between group and peer", async () => {
    const { transport, client } = await started(true);
    const record = await client.send("d1", { kind: "direct", peerAci: PEER_ACI }, "x");
    expect(record).toMatchObject({ actionId: "d1", groupId: "", peerAci: PEER_ACI, status: "sent" });
    expect(transport.sent).toEqual([{ groupId: "", peerAci: PEER_ACI, text: "x" }]);
    await expect(client.send("d1", "group-1", "x")).rejects.toThrow("The action ID is in use.");
    // The same action ID again for the same peer is not sent twice.
    await client.send("d1", { kind: "direct", peerAci: PEER_ACI }, "x");
    expect(transport.sent.length).toBe(1);
  });

  test("a direct send on a transport with direct sends off is `failed`, never sent", async () => {
    const { transport, client } = await started(false);
    expect((await client.send("d1", { kind: "direct", peerAci: PEER_ACI }, "x")).status).toBe("failed");
    expect(transport.sent).toEqual([]);
  });

  test("a quote goes to the transport, and the same action ID with another quote is a conflict", async () => {
    const { transport, client } = await started(false);
    await client.send("q1", "group-1", "r", { quote: { targetSentAt: 7, authorAci: PEER_ACI } });
    expect(transport.sent[0]).toEqual({ groupId: "group-1", text: "r", quote: { targetSentAt: 7, authorAci: PEER_ACI } });
    await expect(client.send("q1", "group-1", "r", { quote: { targetSentAt: 8, authorAci: PEER_ACI } })).rejects.toThrow(
      "The action ID is in use.",
    );
  });

  test("a received one-to-one message reaches the listeners when the transport delivers it", async () => {
    const { transport, client } = await started(true);
    const seen: IncomingMessage[] = [];
    client.onMessage((m) => seen.push(m));
    transport.pushMessage({ conversation: { kind: "direct", peerAci: PEER_ACI }, sender: PEER, sentAt: 1, text: "x" });
    await flush();
    expect(seen[0]?.conversation).toEqual({ kind: "direct", peerAci: PEER_ACI });
  });
});
