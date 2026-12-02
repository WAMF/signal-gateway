import { beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { PLACEHOLDER_TYPES, SignalClient } from "@wamf/signal-cli-client";
import { FakeTransport } from "@wamf/signal-cli-client/fake";
import { flush, ManualClock } from "@wamf/signal-cli-client/testing";
import { loadConfig } from "./config";
import { type AdminState, type GroupMap, staticGroupMap } from "./groupDirectory";
import type { IngestLink, IngestRequest, IngestResult } from "./ingestLink";
import { createLogger } from "./logger";
import { MAX_WAITING, Receiver, receiverFromConfig } from "./receiver";

const ACCOUNT = "+10000000000";
const SENDER = "+19999999999";
const GROUP_ID = "synthetic-group-id";
const ALIAS = "test-group";
const MARKER = "MARKER-text-must-not-appear";
const NAME_MARKER = "MARKER-name-must-not-appear";
const EPOCH = 1_700_000_000_000;
const KEY = Buffer.from("synthetic-sender-ref-key");

class FakeIngest implements IngestLink {
  calls: IngestRequest[] = [];
  answers: IngestResult[] = [];
  /** Holds every call until `release` runs. */
  gate: Promise<void> | undefined;
  async ingest(request: IngestRequest): Promise<IngestResult> {
    this.calls.push(request);
    await this.gate;
    return this.answers.shift() ?? "ok";
  }
}

let transport: FakeTransport;
let client: SignalClient;
let link: FakeIngest;
let open: boolean;
let lines: string[];
let receiver: Receiver;

function makeReceiver(options: { key?: Buffer; epoch?: number; groups?: GroupMap } = {}) {
  return new Receiver({
    client,
    link,
    gateway: { isOpen: () => open },
    groups: options.groups ?? { [ALIAS]: GROUP_ID },
    logger: createLogger((line) => lines.push(line)),
    epoch: options.epoch ?? EPOCH,
    eventKeySecret: options.key ?? KEY,
  });
}

const push = (text: string, sentAt = 1_000, sender = SENDER, groupId = GROUP_ID) =>
  transport.pushMessage({ conversation: { kind: "group", groupId }, sender, sentAt, text });
const settle = async () => {
  for (let i = 0; i < 5; i++) await flush();
};

beforeEach(async () => {
  transport = new FakeTransport(ACCOUNT);
  client = new SignalClient({ transport, expectedAccount: ACCOUNT, clock: new ManualClock() });
  link = new FakeIngest();
  open = true;
  lines = [];
  receiver = makeReceiver();
  receiver.start();
  await client.start();
});

describe("receiver", () => {
  test("a sent copy from the account's own phone reaches ingest with the flag, no sender ref and no name", async () => {
    transport.pushMessage({
      conversation: { kind: "group", groupId: GROUP_ID },
      sender: ACCOUNT,
      sentAt: 4_000,
      text: "synthetic sent",
      fromOwnAccount: true,
      senderName: NAME_MARKER,
    });
    await settle();
    const [call] = link.calls;
    expect(call).toMatchObject({
      conversation: { kind: "group", ref: ALIAS },
      signalTimestamp: 4_000,
      text: "synthetic sent",
      fromOwnAccount: true,
    });
    expect(call && "senderRef" in call).toBe(false);
    expect(call && "senderName" in call).toBe(false);
    expect(JSON.stringify(call)).not.toContain(ACCOUNT);
    expect(JSON.stringify(call)).not.toContain(NAME_MARKER);
    expect(call?.eventKey).toMatch(/^[0-9a-f]{64}$/);
  });

  test("an edit and a delete made on the account's own phone reach ingest with the flag and the target time, no sender ref, no name, no text for a delete", async () => {
    transport.pushMessage({
      conversation: { kind: "group", groupId: GROUP_ID },
      sender: ACCOUNT,
      sentAt: 5_000,
      text: "synthetic phone edit",
      editOf: 4_000,
      fromOwnAccount: true,
    });
    transport.pushMessage({
      conversation: { kind: "group", groupId: GROUP_ID },
      sender: ACCOUNT,
      sentAt: 6_000,
      text: "",
      deleteOf: 4_000,
      fromOwnAccount: true,
    });
    await settle();
    const [edit, del] = link.calls;
    expect(edit).toMatchObject({
      signalTimestamp: 5_000,
      text: "synthetic phone edit",
      editOf: 4_000,
      fromOwnAccount: true,
    });
    expect(del).toMatchObject({ signalTimestamp: 6_000, text: "", deleteOf: 4_000, fromOwnAccount: true });
    for (const call of [edit, del]) {
      expect(call && "senderRef" in call).toBe(false);
      expect(call && "senderName" in call).toBe(false);
      expect(JSON.stringify(call)).not.toContain(ACCOUNT);
    }
    expect(edit?.eventKey).not.toBe(del?.eventKey);
  });

  test("a received message and a sent copy with the same time have different event keys", async () => {
    push("one", 4_000, ACCOUNT);
    transport.pushMessage({
      conversation: { kind: "group", groupId: GROUP_ID },
      sender: ACCOUNT,
      sentAt: 4_000,
      text: "one",
      fromOwnAccount: true,
    });
    await settle();
    expect(link.calls[0]?.eventKey).not.toBe(link.calls[1]?.eventKey);
  });

  test("a received message reaches ingest with the alias, the epoch, sequence 1, the Signal timestamp and the text", async () => {
    push("hello", 1234);
    await settle();
    expect(link.calls).toHaveLength(1);
    const [call] = link.calls;
    expect(call).toMatchObject({
      conversation: { kind: "group", ref: ALIAS },
      epoch: EPOCH,
      groupSeq: 1,
      signalTimestamp: 1234,
      text: "hello",
    });
    expect(call?.eventKey).toMatch(/^[0-9a-f]{64}$/);
    expect(call?.senderRef).toMatch(/^[0-9a-f]{64}$/);
  });

  test("a received edit reaches ingest with the edit target, the same sender ref and its own event key", async () => {
    push("synthetic first", 1_000);
    transport.pushMessage({
      conversation: { kind: "group", groupId: GROUP_ID },
      sender: SENDER,
      sentAt: 2_000,
      text: "synthetic edited",
      editOf: 1_000,
    });
    await settle();
    const [first, edit] = link.calls;
    expect(first?.editOf).toBeUndefined();
    expect(edit).toMatchObject({
      conversation: { kind: "group", ref: ALIAS },
      groupSeq: 2,
      signalTimestamp: 2_000,
      editOf: 1_000,
    });
    expect(edit?.senderRef).toBe(first?.senderRef as string);
    expect(edit?.eventKey).not.toBe(first?.eventKey as string);
    expect(lines.join("\n")).not.toContain("synthetic edited");
  });

  test("a delete reaches ingest with the alias, the sender ref and the target time, and nothing is logged", async () => {
    push("synthetic first", 1_000);
    transport.pushMessage({
      conversation: { kind: "group", groupId: GROUP_ID },
      sender: SENDER,
      sentAt: 3_000,
      text: "",
      deleteOf: 1_000,
    });
    await settle();
    const [first, del] = link.calls;
    expect(del).toMatchObject({
      conversation: { kind: "group", ref: ALIAS },
      groupSeq: 2,
      signalTimestamp: 3_000,
      deleteOf: 1_000,
      text: "",
    });
    expect(del?.senderRef).toBe(first?.senderRef as string);
    expect(del?.attachments).toBeUndefined();
    expect(del?.senderName).toBeUndefined();
    const logged = lines.join("\n");
    for (const marker of ["1000", "3000", SENDER, GROUP_ID]) expect(logged).not.toContain(marker);
  });

  describe("adminDelete", () => {
    /** A group map with a fixed answer for the admin check. It records the IDs that it was asked about. */
    function withAdminState(state: AdminState) {
      const asked: string[][] = [];
      const map: GroupMap = {
        ...staticGroupMap({ [ALIAS]: GROUP_ID }),
        adminState: (_groupId, ids) => {
          asked.push(ids);
          return state;
        },
      };
      return { asked, map };
    }
    const restart = async (groups: GroupMap) => {
      receiver.stop();
      receiver = makeReceiver({ groups });
      receiver.start();
    };
    const adminDelete = (extra: Record<string, unknown> = {}) =>
      transport.pushMessage({
        conversation: { kind: "group", groupId: GROUP_ID },
        sender: SENDER,
        sentAt: 3_000,
        text: "",
        deleteOf: 1_000,
        adminDelete: true,
        ...extra,
      });

    test("a sender in the admin list: the delete reaches ingest as `admin`, with the sender ref and the target time", async () => {
      const { map, asked } = withAdminState("admin");
      await restart(map);
      adminDelete({ senderAlt: "synthetic-uuid-1" });
      await settle();
      expect(link.calls).toHaveLength(1);
      expect(link.calls[0]).toMatchObject({
        conversation: { kind: "group", ref: ALIAS },
        deleteOf: 1_000,
        text: "",
        adminDelete: "admin",
      });
      expect(link.calls[0]?.senderRef).toBeDefined();
      expect(asked).toEqual([[SENDER, "synthetic-uuid-1"]]);
      expect(JSON.stringify(link.calls[0])).not.toContain("synthetic-uuid-1");
      expect("senderAlt" in (link.calls[0] ?? {})).toBe(false);
    });

    test("a sender not in the admin list: the delete is dropped, takes no sequence number, and is logged by a fixed code", async () => {
      const { map } = withAdminState("not-admin");
      await restart(map);
      adminDelete();
      push("synthetic after", 4_000);
      await settle();
      expect(link.calls).toHaveLength(1);
      expect(link.calls[0]).toMatchObject({ groupSeq: 1, text: "synthetic after" });
      const logged = lines.join("\n");
      expect(logged).toContain("not-group-admin");
      for (const marker of ["1000", "3000", SENDER, GROUP_ID]) expect(logged).not.toContain(marker);
    });

    test("no admin list from the bridge: the delete is applied as `unknown`", async () => {
      const { map } = withAdminState("unknown");
      await restart(map);
      adminDelete();
      await settle();
      expect(link.calls[0]).toMatchObject({ deleteOf: 1_000, adminDelete: "unknown" });
    });

    test("a group map with no admin check (a fixed map) applies the delete as `unknown`", async () => {
      adminDelete();
      await settle();
      expect(link.calls[0]).toMatchObject({ adminDelete: "unknown" });
    });

    test("a sent copy from the account's own phone is applied as `phone`, with no sender ref and no admin check", async () => {
      const { map, asked } = withAdminState("not-admin");
      await restart(map);
      adminDelete({ sender: ACCOUNT, fromOwnAccount: true });
      await settle();
      expect(link.calls[0]).toMatchObject({ deleteOf: 1_000, adminDelete: "phone", fromOwnAccount: true });
      expect("senderRef" in (link.calls[0] ?? {})).toBe(false);
      expect(asked).toEqual([]);
      expect(JSON.stringify(link.calls[0])).not.toContain(ACCOUNT);
    });

    test("a plain delete is not checked and carries no admin value", async () => {
      const { map, asked } = withAdminState("not-admin");
      await restart(map);
      transport.pushMessage({
        conversation: { kind: "group", groupId: GROUP_ID },
        sender: SENDER,
        sentAt: 3_000,
        text: "",
        deleteOf: 1_000,
      });
      await settle();
      expect(link.calls[0]?.adminDelete).toBeUndefined();
      expect(asked).toEqual([]);
    });
  });

  test("a placeholder reaches ingest with its type code and an empty text", async () => {
    for (const [index, placeholder] of PLACEHOLDER_TYPES.entries()) {
      transport.pushMessage({
        conversation: { kind: "group", groupId: GROUP_ID },
        sender: SENDER,
        sentAt: 5_000 + index,
        text: "",
        placeholder,
      });
    }
    await settle();
    expect(link.calls.map((call) => [call.placeholder, call.text])).toEqual(
      PLACEHOLDER_TYPES.map((placeholder) => [placeholder, ""]),
    );
    expect(link.calls.map((call) => call.groupSeq)).toEqual(PLACEHOLDER_TYPES.map((_, index) => index + 1));
    expect(link.calls[0]?.senderRef).toMatch(/^[0-9a-f]{64}$/);
    push("synthetic text", 6_000);
    await settle();
    expect(link.calls.at(-1)?.placeholder).toBeUndefined();
  });

  test("the profile name goes to ingest as senderName, and it does not change the sender ref or the event key", async () => {
    const NAME = "Sample Person A";
    transport.pushMessage({
      conversation: { kind: "group", groupId: GROUP_ID },
      sender: SENDER,
      sentAt: 1_000,
      text: "one",
      senderName: NAME,
    });
    // The same message again with no name, and a later one with another name.
    transport.pushMessage({
      conversation: { kind: "group", groupId: GROUP_ID },
      sender: SENDER,
      sentAt: 1_000,
      text: "one",
    });
    transport.pushMessage({
      conversation: { kind: "group", groupId: GROUP_ID },
      sender: SENDER,
      sentAt: 2_000,
      text: "two",
      senderName: "Sample Person B",
    });
    await settle();
    const [named, unnamed, renamed] = link.calls;
    expect(named?.senderName).toBe(NAME);
    expect(unnamed && "senderName" in unnamed).toBe(false);
    expect(renamed?.senderName).toBe("Sample Person B");
    // The ref stays the opaque digest of the sender only, and the event key does not read the name.
    expect(unnamed?.senderRef).toBe(named?.senderRef as string);
    expect(renamed?.senderRef).toBe(named?.senderRef as string);
    expect(unnamed?.eventKey).toBe(named?.eventKey as string);
  });

  test("the call never carries the Signal group ID or the sender ID", async () => {
    push("hello");
    await settle();
    const body = JSON.stringify(link.calls);
    expect(body).not.toContain(GROUP_ID);
    expect(body).not.toContain(SENDER);
    expect(body).not.toContain(SENDER.slice(1));
  });

  test("messages go in arrival order with a rising sequence, one call at a time", async () => {
    let release: () => void = () => {};
    link.gate = new Promise((resolve) => {
      release = resolve;
    });
    push("one", 1);
    push("two", 2);
    push("three", 3);
    await settle();
    expect(link.calls).toHaveLength(1);
    release();
    link.gate = undefined;
    await settle();
    expect(link.calls.map((c) => [c.groupSeq, c.text])).toEqual([
      [1, "one"],
      [2, "two"],
      [3, "three"],
    ]);
  });

  test("the same message delivered twice has the same event key; another message has another key", async () => {
    push("same", 5);
    push("same", 5);
    push("same", 6);
    await settle();
    const [a, b, c] = link.calls.map((call) => call.eventKey);
    expect(a).toBe(b as string);
    expect(a).not.toBe(c as string);
  });

  test("a restart keeps the event key and the sender ref: the same message gets the same ones from a new receiver", async () => {
    push("same", 5);
    await settle();
    receiver.stop();
    // A new process: a new receiver and a new epoch, with the key read from the same configuration.
    receiver = makeReceiver({ key: Buffer.from(KEY), epoch: EPOCH + 1 });
    receiver.start();
    push("same", 5);
    await settle();
    expect(link.calls).toHaveLength(2);
    const [first, second] = link.calls;
    expect(second?.eventKey).toBe(first?.eventKey as string);
    expect(second?.senderRef).toBe(first?.senderRef as string);
  });

  test("the process wiring: two processes built from the same configuration give the same event key", async () => {
    const files: Record<string, string> = {
      "/s/cred": "synthetic-credential",
      "/s/bridge": "synthetic-token",
      "/s/key": "synthetic-sender-ref-key-synthetic-sender-ref-key",
    };
    const env = {
      BACKEND_URL: "https://backend.invalid",
      GATEWAY_CREDENTIAL_FILE: "/s/cred",
      BRIDGE_TOKEN_FILE: "/s/bridge",
      SENDER_REF_KEY_FILE: "/s/key",
      BRIDGE_URL: "http://bridge:8080",
      BRIDGE_ACCOUNT: ACCOUNT,
    };
    const deps = {
      client,
      link,
      groups: { [ALIAS]: GROUP_ID },
      gateway: { isOpen: () => open },
      logger: createLogger((line) => lines.push(line)),
    };
    receiver.stop();
    receiver = receiverFromConfig(
      loadConfig(env, (path) => files[path] as string),
      { ...deps, epoch: EPOCH },
    );
    receiver.start();
    push("same", 5);
    await settle();
    receiver.stop();
    receiver = receiverFromConfig(
      loadConfig(env, (path) => files[path] as string),
      { ...deps, epoch: EPOCH + 1 },
    );
    receiver.start();
    push("same", 5);
    await settle();
    const [first, second] = link.calls;
    expect(link.calls).toHaveLength(2);
    expect(second?.eventKey).toBe(first?.eventKey as string);
  });

  test("another key gives another event key and sender ref", async () => {
    push("same", 5);
    await settle();
    receiver.stop();
    receiver = makeReceiver({ key: Buffer.from("another-key") });
    receiver.start();
    push("same", 5);
    await settle();
    const [first, second] = link.calls;
    expect(second?.eventKey).not.toBe(first?.eventKey as string);
    expect(second?.senderRef).not.toBe(first?.senderRef as string);
  });

  test("the sender ref is the same for one sender, differs between senders, and is not a plain hash of the number", async () => {
    push("a", 1, SENDER);
    push("b", 2, SENDER);
    push("c", 3, "+10000000008");
    await settle();
    const [a, b, c] = link.calls.map((call) => call.senderRef);
    expect(a).toBe(b as string);
    expect(a).not.toBe(c as string);
    expect(a).not.toBe(createHash("sha256").update(SENDER).digest("hex"));
    expect(a).not.toBe(link.calls[0]?.eventKey as string);
  });

  test("a closed gateway: no call, the text is dropped, and the next message leaves a sequence gap", async () => {
    open = false;
    push(MARKER, 1);
    await settle();
    expect(link.calls).toEqual([]);
    open = true;
    push("after", 2);
    await settle();
    expect(link.calls.map((c) => c.groupSeq)).toEqual([2]);
    expect(lines.some((line) => line.includes('"errorCode":"blocked"'))).toBe(true);
  });

  test("the gateway closes while messages wait: every waiting message is dropped and nothing more is called", async () => {
    let release: () => void = () => {};
    link.gate = new Promise((resolve) => {
      release = resolve;
    });
    link.answers = ["unreachable"];
    push(MARKER, 1);
    push(MARKER, 2);
    push(MARKER, 3);
    await settle();
    open = false;
    release();
    link.gate = undefined;
    await settle();
    expect(link.calls).toHaveLength(1);
    expect(lines.some((line) => line.includes('"errorCode":"blocked"') && line.includes('"count":3'))).toBe(true);
  });

  test("no answer from the backend: tried 3 times with the same event key, then dropped", async () => {
    link.answers = ["unreachable", "unreachable", "unreachable"];
    push("x");
    await settle();
    expect(link.calls).toHaveLength(3);
    expect(new Set(link.calls.map((c) => c.eventKey)).size).toBe(1);
    expect(lines.some((line) => line.includes('"errorCode":"unreachable"'))).toBe(true);
  });

  test("a refusal is not retried, and the next message still goes", async () => {
    link.answers = ["refused"];
    push("x", 1);
    push("y", 2);
    await settle();
    expect(link.calls.map((c) => c.groupSeq)).toEqual([1, 2]);
    expect(lines.some((line) => line.includes('"errorCode":"refused"'))).toBe(true);
  });

  test("a message for another group is not sent", async () => {
    push("x", 1, SENDER, "other-group-id");
    await settle();
    expect(link.calls).toEqual([]);
  });

  test("more than the waiting limit: the extra messages are dropped", async () => {
    link.gate = new Promise(() => {});
    for (let i = 0; i < MAX_WAITING + 3; i++) push(`m${i}`, i);
    await settle();
    expect(lines.filter((line) => line.includes('"errorCode":"overflow"'))).toHaveLength(2);
  });

  test("after stop, nothing is called", async () => {
    receiver.stop();
    push("x");
    await settle();
    expect(link.calls).toEqual([]);
  });

  test("no log line holds message text, the sender, the profile name or the Signal group ID", async () => {
    link.answers = ["unreachable", "unreachable", "unreachable", "invalid", "refused"];
    transport.pushMessage({
      conversation: { kind: "group", groupId: GROUP_ID },
      sender: SENDER,
      sentAt: 1,
      text: MARKER,
      senderName: NAME_MARKER,
    });
    push(MARKER, 2);
    push(MARKER, 3);
    open = false;
    push(MARKER, 4);
    await settle();
    expect(lines.length).toBeGreaterThan(0);
    for (const line of lines) {
      expect(line).not.toContain(MARKER);
      expect(line).not.toContain(NAME_MARKER);
      expect(line).not.toContain(SENDER);
      expect(line).not.toContain(GROUP_ID);
    }
  });
});
