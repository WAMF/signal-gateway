import { beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type IncomingMessage, SignalClient } from "@wamf/signal-cli-client";
import { FakeTransport } from "@wamf/signal-cli-client/fake";
import { flush, ManualClock } from "@wamf/signal-cli-client/testing";
import { loadConfig } from "./config";
import { Gateway } from "./gateway";
import type { IngestLink, IngestRequest } from "./ingestLink";
import { createLogger } from "./logger";
import { AccountPin, bindPeerMapToPin } from "./accountPin";
import { aciRef, filePeerMapStore, memoryPeerMapStore, PeerMap } from "./peerMap";
import { Receiver } from "./receiver";
import type { HoldRead, MoveRequest, QueuedSend, SendQueueLink } from "./sendQueueLink";
import { SendWorker } from "./sendWorker";
import type { HeartbeatAccount, StateLink } from "./stateLink";
import { fixedGroups } from "./testGroups";

/**
 * The `directMessages` option, the ref-to-recipient map, quotes in and
 * out, and the own-account ACI ref. Every ID here is synthetic.
 */

const ACCOUNT = "+10000000000";
const OWN_ACI = "00000000-0000-4000-8000-0000000000aa";
const PEER_ACI = "00000000-0000-4000-8000-000000000001";
const MEMBER_ACI = "00000000-0000-4000-8000-000000000002";
const PEER = "+19999999999";
const GROUP_ID = "synthetic-group-id";
const ALIAS = "test-group";
const KEY = Buffer.from("synthetic-sender-ref-key-0123456789abcdef");
const MARKER = "MARKER-text-must-not-appear";
const ref = (aci: string) => aciRef(KEY, aci);

const settle = async () => {
  for (let i = 0; i < 5; i++) await flush();
};

function directFrom(aci: string, extra: Partial<IncomingMessage> = {}): Omit<IncomingMessage, "receivedAt"> {
  return { conversation: { kind: "direct", peerAci: aci }, sender: PEER, senderAci: aci, sentAt: 1_000, text: MARKER, ...extra };
}

function groupFrom(aci: string, extra: Partial<IncomingMessage> = {}): Omit<IncomingMessage, "receivedAt"> {
  return { conversation: { kind: "group", groupId: GROUP_ID }, sender: PEER, senderAci: aci, sentAt: 2_000, text: MARKER, ...extra };
}

let transport: FakeTransport;
let client: SignalClient;
let clock: ManualClock;
let calls: IngestRequest[];
let lines: string[];
let peers: PeerMap;

async function startReceiver(directMessages: boolean) {
  const link: IngestLink = { ingest: async (request) => (calls.push(request), "ok") };
  new Receiver({
    client,
    link,
    gateway: { isOpen: () => true },
    groups: { [ALIAS]: GROUP_ID },
    logger: createLogger((line) => lines.push(line)),
    epoch: 1,
    eventKeySecret: KEY,
    directMessages,
    peers,
  }).start();
  await client.start();
}

beforeEach(() => {
  transport = new FakeTransport(ACCOUNT);
  transport.accountAci = OWN_ACI;
  clock = new ManualClock();
  client = new SignalClient({ transport, expectedAccount: ACCOUNT, clock });
  calls = [];
  lines = [];
  peers = new PeerMap(memoryPeerMapStore());
});

describe("receive with `directMessages` false (the default)", () => {
  test("a one-to-one message is dropped with `direct-off`, and the map learns nothing from it", async () => {
    await startReceiver(false);
    transport.pushMessage(directFrom(PEER_ACI));
    await settle();
    expect(calls).toEqual([]);
    expect(lines.join("\n")).toContain('"errorCode":"direct-off"');
    expect(lines.join("\n")).not.toContain(PEER_ACI);
    expect(peers.directPeer(ref(PEER_ACI))).toBeUndefined();
  });

  test("a group message is written as before", async () => {
    await startReceiver(false);
    transport.pushMessage(groupFrom(MEMBER_ACI));
    await settle();
    expect(calls[0]?.conversation).toEqual({ kind: "group", ref: ALIAS });
  });
});

describe("receive with `directMessages` true", () => {
  test("the peer ref is the peer's ACI ref, equal to its `senderAciRef`, and holds no Signal ID", async () => {
    await startReceiver(true);
    transport.pushMessage(directFrom(PEER_ACI));
    await settle();
    expect(calls[0]?.conversation).toEqual({ kind: "direct", ref: ref(PEER_ACI) });
    expect(calls[0]?.senderAciRef).toBe(ref(PEER_ACI));
    expect(JSON.stringify(calls[0])).not.toContain(PEER_ACI);
    expect(JSON.stringify(calls[0])).not.toContain(PEER);
    // The log never holds a peer ref.
    expect(lines.join("\n")).not.toContain(ref(PEER_ACI));
  });

  test("the map learns a direct peer only from that peer's own one-to-one message", async () => {
    await startReceiver(true);
    transport.pushMessage(groupFrom(MEMBER_ACI));
    transport.pushMessage(directFrom(PEER_ACI, { sender: ACCOUNT, senderAci: undefined, fromOwnAccount: true }));
    await settle();
    // A group member is an author only; a copy sent from the account's own phone is not a peer who wrote first.
    expect(peers.author(ref(MEMBER_ACI))).toBe(MEMBER_ACI);
    expect(peers.directPeer(ref(MEMBER_ACI))).toBeUndefined();
    expect(peers.directPeer(ref(PEER_ACI))).toBeUndefined();
    transport.pushMessage(directFrom(PEER_ACI, { sentAt: 3_000 }));
    await settle();
    expect(peers.directPeer(ref(PEER_ACI))).toBe(PEER_ACI);
  });

  test("a copy sent from the own phone is `fromOwnAccount` in the direct thread, with no sender ref", async () => {
    await startReceiver(true);
    transport.pushMessage(directFrom(PEER_ACI, { sender: ACCOUNT, senderAci: undefined, fromOwnAccount: true }));
    await settle();
    expect(calls[0]?.conversation).toEqual({ kind: "direct", ref: ref(PEER_ACI) });
    expect(calls[0]?.fromOwnAccount).toBe(true);
    expect(calls[0]).not.toHaveProperty("senderRef");
  });

  test("a direct and a group message have their own sequence and their own event keys", async () => {
    await startReceiver(true);
    transport.pushMessage(groupFrom(PEER_ACI, { sentAt: 1_000 }));
    transport.pushMessage(directFrom(PEER_ACI, { sentAt: 1_000 }));
    await settle();
    expect(calls.map((c) => c.groupSeq)).toEqual([1, 1]);
    expect(calls[0]?.eventKey).not.toBe(calls[1]?.eventKey as string);
  });

  test("files of a one-to-one message are not fetched; each one is `file-not-shown`", async () => {
    await startReceiver(true);
    transport.pushMessage(directFrom(PEER_ACI, { text: "", attachments: [{ id: "f1", voiceNote: false }] }));
    await settle();
    expect(calls[0]?.attachments).toEqual([{ kind: "file-not-shown", reason: "attachment-failed" }]);
  });
});

describe("inbound quotes", () => {
  test("a quote keeps the quoted timestamp and the author's ACI ref, never the author ACI", async () => {
    await startReceiver(false);
    transport.pushMessage(groupFrom(MEMBER_ACI, { quote: { targetSentAt: 900, authorAci: OWN_ACI } }));
    await settle();
    expect(calls[0]?.quote).toEqual({ signalTimestamp: 900, authorAciRef: ref(OWN_ACI) });
    expect(JSON.stringify(calls[0])).not.toContain(OWN_ACI);
  });

  test("a quote with no author keeps the timestamp only, and a message with no quote has none", async () => {
    await startReceiver(true);
    transport.pushMessage(directFrom(PEER_ACI, { quote: { targetSentAt: 900 } }));
    transport.pushMessage(directFrom(PEER_ACI, { sentAt: 5_000 }));
    await settle();
    expect(calls[0]?.quote).toEqual({ signalTimestamp: 900 });
    expect(calls[1]).not.toHaveProperty("quote");
  });
});

class Queue implements SendQueueLink {
  push: ((sends: QueuedSend[]) => void) | undefined;
  moves: MoveRequest[] = [];
  holdReads: unknown[][] = [];
  watchQueued(onSends: (sends: QueuedSend[]) => void) {
    this.push = onSends;
    return () => void (this.push = undefined);
  }
  async moveSendState(request: MoveRequest) {
    this.moves.push(request);
    return "ok" as const;
  }
  async readHold(...args: unknown[]): Promise<HoldRead> {
    this.holdReads.push(args);
    return "clear";
  }
  async recoverOnStart() {
    return { state: "ok" as const, moved: 0, more: false, held: [] };
  }
  async fetchSendFile() {
    return { state: "invalid" as const };
  }
  async recordLateResult() {
    return "recorded" as const;
  }
}

describe("send with `directMessages`", () => {
  let queue: Queue;
  const acceptedAt = () => new Date(clock.now()).toISOString();

  async function startWorker(directMessages: boolean) {
    transport.directMessages = directMessages;
    queue = new Queue();
    await client.start();
    new SendWorker({
      client,
      link: queue,
      gateway: { isOpen: () => true },
      groups: { [ALIAS]: GROUP_ID },
      logger: createLogger((line) => lines.push(line)),
      clock,
      directMessages,
      peers,
      senderRefKey: KEY,
    }).start();
  }
  const deliver = async (...sends: QueuedSend[]) => {
    queue.push?.(sends);
    await settle();
  };

  test("a direct send to a peer who wrote first goes to that peer's ACI, with the thread in the hold read", async () => {
    peers.learn(ref(PEER_ACI), PEER_ACI, true);
    await startWorker(true);
    await deliver({ actionId: "a1", peerRef: ref(PEER_ACI), acceptedAt: acceptedAt(), text: "hi" });
    expect(transport.sent).toEqual([{ groupId: "", peerAci: PEER_ACI, text: "hi" }]);
    expect(queue.moves.map((m) => m.to)).toEqual(["sending", "sent"]);
    expect(queue.holdReads[0]).toEqual([ref(PEER_ACI), { kind: "direct", ref: ref(PEER_ACI) }]);
  });

  test("a direct send to an unknown peer ref fails before any send: the gateway never starts a direct chat", async () => {
    // Known from a group only: an author, not a peer who wrote first.
    peers.learn(ref(MEMBER_ACI), MEMBER_ACI, false);
    await startWorker(true);
    await deliver(
      { actionId: "a1", peerRef: ref(MEMBER_ACI), acceptedAt: acceptedAt(), text: "x" },
      { actionId: "a2", peerRef: ref("00000000-0000-4000-8000-0000000000ff"), acceptedAt: acceptedAt(), text: "x" },
    );
    expect(transport.sent).toEqual([]);
    expect(queue.moves).toEqual([
      { actionId: "a1", from: "queued", to: "failed", errorCode: "peer-unknown", neverDispatched: true },
      { actionId: "a2", from: "queued", to: "failed", errorCode: "peer-unknown", neverDispatched: true },
    ]);
  });

  test("with `directMessages` false a direct send fails with `direct-off`, even for a known peer", async () => {
    peers.learn(ref(PEER_ACI), PEER_ACI, true);
    await startWorker(false);
    await deliver({ actionId: "a1", peerRef: ref(PEER_ACI), acceptedAt: acceptedAt(), text: "x" });
    expect(transport.sent).toEqual([]);
    expect(queue.moves[0]).toMatchObject({ to: "failed", errorCode: "direct-off", neverDispatched: true });
  });

  test("an outbound quote names the author from the map, or the account itself for its own post", async () => {
    peers.learn(ref(MEMBER_ACI), MEMBER_ACI, false);
    await startWorker(false);
    await deliver(
      { actionId: "a1", groupAlias: ALIAS, acceptedAt: acceptedAt(), text: "r1", quote: { signalTimestamp: 900, authorAciRef: ref(MEMBER_ACI) } },
      { actionId: "a2", groupAlias: ALIAS, acceptedAt: acceptedAt(), text: "r2", quote: { signalTimestamp: 901, authorAciRef: ref(OWN_ACI) } },
    );
    expect(transport.sent).toEqual([
      { groupId: GROUP_ID, text: "r1", quote: { targetSentAt: 900, authorAci: MEMBER_ACI } },
      { groupId: GROUP_ID, text: "r2", quote: { targetSentAt: 901, authorAci: OWN_ACI } },
    ]);
  });

  test("a quote of an unknown author is left out and the text is still sent; an edit sends no quote", async () => {
    await startWorker(false);
    await deliver(
      { actionId: "a1", groupAlias: ALIAS, acceptedAt: acceptedAt(), text: "r1", quote: { signalTimestamp: 900, authorAciRef: "unknown-ref" } },
      { actionId: "a2", groupAlias: ALIAS, acceptedAt: acceptedAt(), text: "r2", editTimestamp: 5, quote: { signalTimestamp: 900, authorAciRef: ref(OWN_ACI) } },
    );
    expect(transport.sent).toEqual([
      { groupId: GROUP_ID, text: "r1" },
      { groupId: GROUP_ID, text: "r2", editTimestamp: 5 },
    ]);
    expect(lines.join("\n")).toContain('"errorCode":"quote-author-unknown"');
  });
});

describe("own-account ACI ref", () => {
  class Link implements StateLink {
    beats: (HeartbeatAccount | undefined)[] = [];
    async publishGroups() {
      return "ok" as const;
    }
    async heartbeat(_s: unknown, _r?: unknown, _l?: boolean, _g?: boolean, account?: HeartbeatAccount) {
      this.beats.push(account);
      return "ok" as const;
    }
  }

  const gatewayWith = (link: Link, senderRefKey?: Buffer) =>
    new Gateway({
      client,
      state: link,
      groups: fixedGroups(ALIAS),
      logger: createLogger(() => {}),
      clock,
      ...(senderRefKey === undefined ? {} : { senderRefKey }),
    });

  test("the heartbeat of a linked account carries its ACI ref, keyed like `senderAciRef`", async () => {
    const link = new Link();
    await gatewayWith(link, KEY).start();
    expect(link.beats.at(-1)).toEqual({ accountAciRef: ref(OWN_ACI) });
    // The same function as the sender ACI ref, so an app can compare a sender with another account it runs.
    await startReceiver(false);
    transport.pushMessage(groupFrom(OWN_ACI));
    await settle();
    expect(calls[0]?.senderAciRef).toBe(link.beats.at(-1)?.accountAciRef as string);
  });

  test("no ACI from the bridge, or no key, gives no account field", async () => {
    transport.accountAci = undefined;
    const link = new Link();
    await gatewayWith(link, KEY).start();
    expect(link.beats.at(-1)).toBeUndefined();
    await client.stop();
    transport.accountAci = OWN_ACI;
    const other = new Link();
    await gatewayWith(other).start();
    expect(client.getAccountAci()).toBe(OWN_ACI);
    expect(other.beats.length).toBeGreaterThan(0);
    expect(other.beats.at(-1)).toBeUndefined();
  });
});

describe("the map belongs to the linked account", () => {
  const ACCOUNT_B = "+10000000002";
  const PIN_KEY = Buffer.from("synthetic-pin-key-synthetic-pin-key-0001");
  let path: string;
  let pin: AccountPin;

  beforeEach(() => {
    path = join(mkdtempSync(join(tmpdir(), "peer-map-")), "cell", "peer-map.json");
    peers = new PeerMap(filePeerMapStore(path));
    pin = new AccountPin({ key: PIN_KEY });
    pin.set(ACCOUNT);
    bindPeerMapToPin(peers, pin);
  });

  test("P writes to A, A is unlinked, B is linked: a direct send to P fails with `peer-unknown`", async () => {
    await startReceiver(true);
    transport.pushMessage(directFrom(PEER_ACI));
    transport.pushMessage(groupFrom(MEMBER_ACI));
    await settle();
    expect(peers.directPeer(ref(PEER_ACI))).toBe(PEER_ACI);
    await client.stop();

    // What the link worker does on an unlink, then on the link of another phone.
    pin.set(undefined);
    expect(peers.size).toBe(0);
    pin.set(ACCOUNT_B);
    transport.account = ACCOUNT_B;
    client.expectAccount(ACCOUNT_B);

    transport.directMessages = true;
    const queue = new Queue();
    await client.start();
    new SendWorker({
      client,
      link: queue,
      gateway: { isOpen: () => true },
      groups: { [ALIAS]: GROUP_ID },
      logger: createLogger((line) => lines.push(line)),
      clock,
      directMessages: true,
      peers,
      senderRefKey: KEY,
    }).start();
    queue.push?.([{ actionId: "a1", peerRef: ref(PEER_ACI), acceptedAt: new Date(clock.now()).toISOString(), text: "x" }]);
    await settle();
    expect(transport.sent).toEqual([]);
    expect(queue.moves).toEqual([
      { actionId: "a1", from: "queued", to: "failed", errorCode: "peer-unknown", neverDispatched: true },
    ]);
    // The quote authors that A read go too.
    expect(peers.author(ref(MEMBER_ACI))).toBeUndefined();
  });

  test("a restart after the switch does not bring P back", () => {
    peers.learn(ref(PEER_ACI), PEER_ACI, true);
    pin.set(undefined);
    pin.set(ACCOUNT_B);

    // The start of the next process: the pin is found again, then the map is bound.
    const restarted = new PeerMap(filePeerMapStore(path));
    const restartedPin = new AccountPin({ key: PIN_KEY });
    restartedPin.set(ACCOUNT_B);
    bindPeerMapToPin(restarted, restartedPin);
    expect(restarted.directPeer(ref(PEER_ACI))).toBeUndefined();
    expect(restarted.size).toBe(0);
    expect(readFileSync(path, "utf8")).not.toContain(PEER_ACI);
  });

  test("a restart with the same account keeps the map; a file of another account is cleared at start", () => {
    peers.learn(ref(PEER_ACI), PEER_ACI, true);
    const again = new PeerMap(filePeerMapStore(path));
    const samePin = new AccountPin({ key: PIN_KEY });
    samePin.set(ACCOUNT);
    bindPeerMapToPin(again, samePin);
    expect(again.directPeer(ref(PEER_ACI))).toBe(PEER_ACI);

    // A changed `BRIDGE_ACCOUNT`, or a switch that the last process did not write: the file is not used.
    const other = new PeerMap(filePeerMapStore(path));
    bindPeerMapToPin(other, new AccountPin({ fixed: ACCOUNT_B, key: PIN_KEY }));
    expect(other.directPeer(ref(PEER_ACI))).toBeUndefined();
    expect(new PeerMap(filePeerMapStore(path)).size).toBe(0);
  });

  test("a map file with no owner is cleared when the account is bound", () => {
    writeFileSync(path, JSON.stringify({ [ref(PEER_ACI)]: { aci: PEER_ACI, direct: true } }));
    const ownerless = new PeerMap(filePeerMapStore(path));
    expect(ownerless.directPeer(ref(PEER_ACI))).toBe(PEER_ACI);
    bindPeerMapToPin(ownerless, pin);
    expect(ownerless.size).toBe(0);
  });

  test("the file holds the keyed pin ref of the account, never the number", () => {
    peers.learn(ref(PEER_ACI), PEER_ACI, true);
    const text = readFileSync(path, "utf8");
    expect(text).toContain(pin.ref(ACCOUNT));
    expect(text).not.toContain(ACCOUNT);
  });
});

/** A queue whose `sending` marker call runs `duringMarker` before it answers: the wait where the account can change. */
class SlowMarkerQueue extends Queue {
  duringMarker: (() => void) | undefined;
  override async moveSendState(request: MoveRequest) {
    if (request.to === "sending") this.duringMarker?.();
    return super.moveSendState(request);
  }
}

describe("an in-flight send never crosses an account change", () => {
  const ACCOUNT_B = "+10000000002";
  const PIN_KEY = Buffer.from("synthetic-pin-key-synthetic-pin-key-0001");
  let pin: AccountPin;
  let queue: SlowMarkerQueue;
  const acceptedAt = () => new Date(clock.now()).toISOString();

  beforeEach(async () => {
    pin = new AccountPin({ key: PIN_KEY });
    pin.set(ACCOUNT);
    bindPeerMapToPin(peers, pin);
    peers.learn(ref(PEER_ACI), PEER_ACI, true);
    transport.directMessages = true;
    queue = new SlowMarkerQueue();
    await client.start();
    new SendWorker({
      client,
      link: queue,
      gateway: { isOpen: () => true },
      groups: { [ALIAS]: GROUP_ID },
      logger: createLogger((line) => lines.push(line)),
      clock,
      directMessages: true,
      peers,
      senderRefKey: KEY,
      pin,
    }).start();
  });

  // What the link worker does on an unlink and a link of another phone. P also writes to B, so the map finds P again.
  const switchToB = () => {
    pin.set(undefined);
    pin.set(ACCOUNT_B);
    peers.learn(ref(PEER_ACI), PEER_ACI, true);
  };

  test("A is unlinked and B is linked while the marker call waits: nothing is sent, the row fails `account-changed`", async () => {
    queue.duringMarker = switchToB;
    queue.push?.([{ actionId: "a1", peerRef: ref(PEER_ACI), acceptedAt: acceptedAt(), text: "x" }]);
    await settle();
    expect(transport.sent).toEqual([]);
    expect(queue.moves).toEqual([
      { actionId: "a1", from: "queued", to: "sending" },
      { actionId: "a1", from: "sending", to: "failed", errorCode: "account-changed", neverDispatched: true },
    ]);
    expect(lines.some((line) => line.includes("send.account-changed"))).toBe(true);
  });

  test("an unlink alone while the marker call waits fails the send: the peer is gone with the map", async () => {
    queue.duringMarker = () => pin.set(undefined);
    queue.push?.([{ actionId: "a1", peerRef: ref(PEER_ACI), acceptedAt: acceptedAt(), text: "x" }]);
    await settle();
    expect(transport.sent).toEqual([]);
    expect(queue.moves.at(-1)).toEqual({
      actionId: "a1",
      from: "sending",
      to: "failed",
      errorCode: "account-changed",
      neverDispatched: true,
    });
  });

  test("a group send fails the same way: B never posts what A queued", async () => {
    queue.duringMarker = switchToB;
    queue.push?.([{ actionId: "g1", groupAlias: ALIAS, acceptedAt: acceptedAt(), text: "x" }]);
    await settle();
    expect(transport.sent).toEqual([]);
    expect(queue.moves.map((m) => [m.to, m.errorCode])).toEqual([
      ["sending", undefined],
      ["failed", "account-changed"],
    ]);
  });

  test("with no account change the send goes as before", async () => {
    queue.push?.([{ actionId: "a1", peerRef: ref(PEER_ACI), acceptedAt: acceptedAt(), text: "hi" }]);
    await settle();
    expect(transport.sent).toEqual([{ groupId: "", peerAci: PEER_ACI, text: "hi" }]);
    expect(queue.moves.map((m) => m.to)).toEqual(["sending", "sent"]);
  });
});

describe("the ref-to-recipient map file", () => {
  test("it survives a restart, is written only on a change, and a damaged file is an empty map", () => {
    const path = join(mkdtempSync(join(tmpdir(), "peer-map-")), "cell", "peer-map.json");
    const first = new PeerMap(filePeerMapStore(path));
    first.learn(ref(PEER_ACI), PEER_ACI, true);
    expect(new PeerMap(filePeerMapStore(path)).directPeer(ref(PEER_ACI))).toBe(PEER_ACI);
    const store = memoryPeerMapStore();
    const map = new PeerMap(store);
    map.learn("r", PEER_ACI, false);
    map.learn("r", PEER_ACI, false);
    expect(store.saved).toBe(1);
    // A direct mark is never lost when the same person later writes in a group.
    map.learn("r", PEER_ACI, true);
    map.learn("r", PEER_ACI, false);
    expect(map.directPeer("r")).toBe(PEER_ACI);
    writeFileSync(path, "{not json");
    expect(new PeerMap(filePeerMapStore(path)).size).toBe(0);
    expect(readFileSync(path, "utf8")).toBe("{not json");
  });

  test("the oldest entry goes first when the map is full", () => {
    const map = new PeerMap(memoryPeerMapStore(), 2);
    map.learn("a", "aci-a", true);
    map.learn("b", "aci-b", true);
    map.learn("a", "aci-a", true);
    map.learn("c", "aci-c", true);
    expect(map.directPeer("b")).toBeUndefined();
    expect(map.directPeer("a")).toBe("aci-a");
    expect(map.size).toBe(2);
  });

  test("group authors never push out a direct peer while an author-only entry is left (review N1)", () => {
    const map = new PeerMap(memoryPeerMapStore(), 3);
    map.learn("peer", "aci-peer", true);
    for (const n of [1, 2, 3, 4, 5]) map.learn(`author-${n}`, `aci-${n}`, false);
    expect(map.directPeer("peer")).toBe("aci-peer");
    expect(map.author("author-5")).toBe("aci-5");
    expect(map.author("author-1")).toBeUndefined();
    expect(map.size).toBe(3);
  });
});

describe("config", () => {
  const env = {
    BACKEND_URL: "https://example.invalid",
    GATEWAY_CREDENTIAL_FILE: "/c",
    BRIDGE_URL: "http://bridge:8080",
    BRIDGE_TOKEN_FILE: "/t",
    SENDER_REF_KEY_FILE: "/k",
  };
  const read = (path: string) => (path === "/k" ? "k".repeat(32) : "secret");

  test("`DIRECT_MESSAGES` is false by default, true only for `true`, and needs `PEER_MAP_FILE`", () => {
    expect(loadConfig(env, read).directMessages).toBe(false);
    expect(loadConfig({ ...env, DIRECT_MESSAGES: "false" }, read).directMessages).toBe(false);
    expect(() => loadConfig({ ...env, DIRECT_MESSAGES: "true" }, read)).toThrow("PEER_MAP_FILE-missing");
    const on = loadConfig({ ...env, DIRECT_MESSAGES: "true", PEER_MAP_FILE: "/data/peer-map.json" }, read);
    expect(on.directMessages).toBe(true);
    expect(on.peerMapFile).toBe("/data/peer-map.json");
    expect(() => loadConfig({ ...env, DIRECT_MESSAGES: "yes" }, read)).toThrow("DIRECT_MESSAGES-invalid");
  });
});
