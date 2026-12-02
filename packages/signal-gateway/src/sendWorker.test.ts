import { beforeEach, describe, expect, test } from "bun:test";
import { SignalClient } from "@wamf/signal-cli-client";
import { FakeTransport } from "@wamf/signal-cli-client/fake";
import { flush, ManualClock } from "@wamf/signal-cli-client/testing";
import { createLogger } from "./logger";
import type {
  HoldRead,
  LateRecord,
  MoveRequest,
  MoveResult,
  QueuedGroupSend,
  QueuedSend,
  RecoveryResult,
  SendFileRead,
  SendQueueLink,
} from "./sendQueueLink";
import { QUEUE_EXPIRY_MS, RETRY_MS, SendWorker } from "./sendWorker";

const ACCOUNT = "+10000000000";
const GROUP_ID = "synthetic-group-id";
const ALIAS = "test-group";
const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
const PDF = new TextEncoder().encode("%PDF-1.7 synthetic");
const NAME_MARKER = "FILENAME-marker-must-not-appear.png";
const withFile = (send: QueuedSend, extra: Partial<NonNullable<QueuedSend["attachment"]>> = {}): QueuedSend => ({
  ...send,
  attachment: { contentType: "image/png", size: PNG.length, fileName: NAME_MARKER, ...extra },
});
const MARKER = "MARKER-text-must-not-appear";

class FakeQueue implements SendQueueLink {
  push: ((sends: QueuedSend[]) => void) | undefined;
  moves: MoveRequest[] = [];
  /** Per call, the answer for a move that matches. First match wins; a used one is removed when `once`. */
  answers: { match: (m: MoveRequest) => boolean; result: MoveResult }[] = [];
  watchQueued(onSends: (sends: QueuedSend[]) => void) {
    this.push = onSends;
    return () => {
      this.push = undefined;
    };
  }
  async moveSendState(request: MoveRequest): Promise<MoveResult> {
    this.moves.push(request);
    // Like the backend: an `unknown` row holds the group, so the hold read says so and the next marker write is refused.
    const result = this.answers.find((a) => a.match(request))?.result ?? "ok";
    if (request.to === "unknown" && result !== "unreachable") this.hold = "held";
    return result;
  }
  answer(match: (m: MoveRequest) => boolean, result: MoveResult) {
    this.answers.push({ match, result });
  }
  /** The hold read before each dispatch. */
  hold: HoldRead = "clear";
  holdReads: string[] = [];
  async readHold(groupAlias: string): Promise<HoldRead> {
    this.holdReads.push(groupAlias);
    return this.hold;
  }
  late: { actionId: string; outcome: string }[] = [];
  async recordLateResult(actionId: string, outcome: "sent" | "failed"): Promise<LateRecord> {
    this.late.push({ actionId, outcome });
    return "recorded";
  }
  async recoverOnStart(): Promise<RecoveryResult> {
    return { state: "ok", moved: 0, more: false, held: [] };
  }
  /** The file reads: the action IDs asked, in order, and what the next read answers. */
  fileReads: string[] = [];
  fileAnswer: SendFileRead = { state: "ok", file: { contentType: "image/png", bytes: PNG } };
  async fetchSendFile(actionId: string): Promise<SendFileRead> {
    // The row must be in `sending` when the file is read: the marker write comes first.
    this.fileReads.push(`${actionId}@${this.moves.map((m) => `${m.from}>${m.to}`).join(",")}`);
    return this.fileAnswer;
  }
}

let transport: FakeTransport;
let queue: FakeQueue;
let clock: ManualClock;
let client: SignalClient;
let open: boolean;
let worker: SendWorker;
let lines: string[];

const row = (actionId: string, text = MARKER, ageMs = 1000): QueuedGroupSend => ({
  actionId,
  groupAlias: ALIAS,
  acceptedAt: new Date(clock.now() - ageMs).toISOString(),
  text,
});
const to = (state: string) => (m: MoveRequest) => m.to === state;
const states = () => queue.moves.map((m) => `${m.actionId}:${m.from}>${m.to}`);

beforeEach(async () => {
  transport = new FakeTransport(ACCOUNT);
  queue = new FakeQueue();
  clock = new ManualClock();
  client = new SignalClient({ transport, expectedAccount: ACCOUNT, clock });
  await client.start();
  open = true;
  lines = [];
  worker = new SendWorker({
    client,
    link: queue,
    gateway: { isOpen: () => open },
    groups: { [ALIAS]: GROUP_ID },
    logger: createLogger(
      (line) => lines.push(line),
      () => clock.now(),
    ),
    clock,
  });
  worker.start();
});

const deliver = async (...sends: QueuedSend[]) => {
  queue.push?.(sends);
  await flush();
};

describe("send worker", () => {
  test("marker first, then one send, then `sent`", async () => {
    await deliver(row("a1"));
    expect(states()).toEqual(["a1:queued>sending", "a1:sending>sent"]);
    expect(transport.sent).toEqual([{ groupId: GROUP_ID, text: MARKER }]);
  });

  test("sends in admit order", async () => {
    await deliver(row("a1", "first"), row("a2", "second"), row("a3", "third"));
    expect(transport.sent.map((s) => s.text)).toEqual(["first", "second", "third"]);
    expect(states().filter((s) => s.includes("queued>sending"))).toEqual([
      "a1:queued>sending",
      "a2:queued>sending",
      "a3:queued>sending",
    ]);
  });

  test("a snapshot that still lists a taken row does not send it twice", async () => {
    await deliver(row("a1"));
    await deliver(row("a1"));
    expect(transport.sent.length).toBe(1);
  });

  test("a marker write that the backend refuses with `conflict` sends nothing and writes nothing else", async () => {
    queue.answer(to("sending"), "conflict");
    await deliver(row("a1"));
    expect(transport.sent).toEqual([]);
    expect(states()).toEqual(["a1:queued>sending"]);
  });

  test("rights removed after queueing: the marker write is refused, the row fails as never dispatched", async () => {
    queue.answer(to("sending"), "forbidden");
    await deliver(row("a1"));
    expect(transport.sent).toEqual([]);
    expect(queue.moves[1]).toMatchObject({
      actionId: "a1",
      from: "queued",
      to: "failed",
      errorCode: "rights-removed",
      neverDispatched: true,
    });
  });

  test("an edit whose time limit passed while it waited fails with its own code, not a rights code", async () => {
    queue.answer(to("sending"), "edit-expired");
    await deliver(row("a1"));
    expect(transport.sent).toEqual([]);
    expect(queue.moves[1]).toMatchObject({
      actionId: "a1",
      to: "failed",
      errorCode: "edit-expired",
      neverDispatched: true,
    });
  });

  test("a held group: the marker write is refused and nothing is sent", async () => {
    queue.answer(to("sending"), "held");
    await deliver(row("a1"));
    expect(transport.sent).toEqual([]);
    expect(queue.moves[1]).toMatchObject({ to: "failed", errorCode: "group-held" });
  });

  test("a lost marker answer: no send, and the row is set to `unknown` from `sending`", async () => {
    queue.answer((m) => m.to === "sending", "unreachable");
    await deliver(row("a1"));
    expect(transport.sent).toEqual([]);
    expect(queue.moves[1]).toMatchObject({ from: "sending", to: "unknown", errorCode: "marker-lost" });
  });

  test("a lost marker answer that did not commit: no send, and the row fails from `queued`", async () => {
    queue.answer((m) => m.to === "sending", "unreachable");
    queue.answer((m) => m.to === "unknown", "conflict");
    await deliver(row("a1"));
    expect(transport.sent).toEqual([]);
    expect(queue.moves[2]).toMatchObject({
      from: "queued",
      to: "failed",
      errorCode: "marker-failed",
      neverDispatched: true,
    });
  });

  test("a send older than 5 minutes is not dispatched and fails as `queued-timeout`", async () => {
    await deliver(row("a1", MARKER, QUEUE_EXPIRY_MS + 1000));
    expect(transport.sent).toEqual([]);
    expect(queue.moves).toEqual([
      { actionId: "a1", from: "queued", to: "failed", errorCode: "queued-timeout", neverDispatched: true },
    ]);
  });

  test("an alias the gateway does not serve is never sent", async () => {
    await deliver({ ...row("a1"), groupAlias: "other-group" });
    expect(transport.sent).toEqual([]);
    expect(queue.moves[0]).toMatchObject({ to: "failed", errorCode: "group-unknown" });
  });

  test("a send the bridge rejects ends `failed` with the never-dispatched proof", async () => {
    transport.failNextSend("reject");
    await deliver(row("a1"));
    expect(queue.moves.at(-1)).toMatchObject({ from: "sending", to: "failed", neverDispatched: true });
  });

  test("a send in doubt ends `unknown` and is not sent again", async () => {
    transport.failNextSend("unknown");
    await deliver(row("a1"));
    expect(queue.moves.at(-1)).toMatchObject({ from: "sending", to: "unknown", errorCode: "send-unknown" });
    await deliver(row("a1"));
    expect(transport.sent.length).toBe(1);
  });

  test("a lost outcome answer is written again, and the send is not repeated", async () => {
    let calls = 0;
    queue.answer((m) => {
      if (m.to !== "sent") return false;
      calls++;
      return calls < 3;
    }, "unreachable");
    await deliver(row("a1"));
    expect(queue.moves.filter((m) => m.to === "sent").length).toBe(3);
    expect(transport.sent.length).toBe(1);
  });

  test("a blocked gateway sends nothing; the worker looks again and sends when the gateway opens", async () => {
    open = false;
    await deliver(row("a1"));
    expect(queue.moves).toEqual([]);
    open = true;
    clock.advance(RETRY_MS);
    await flush();
    expect(transport.sent.length).toBe(1);
  });

  test("a stopped worker takes no new row", async () => {
    worker.stop();
    expect(queue.push).toBeUndefined();
  });

  test("logs hold no message text", async () => {
    transport.failNextSend("unknown");
    await deliver(row("a1"), row("a2", MARKER, QUEUE_EXPIRY_MS + 1000));
    expect(lines.length).toBeGreaterThan(0);
    expect(lines.join("\n")).not.toContain(MARKER);
  });
});

describe("unknown hold", () => {
  test("the hold is read before the marker write", async () => {
    await deliver(row("a1"));
    expect(queue.holdReads).toEqual([ALIAS]);
    expect(states()[0]).toBe("a1:queued>sending");
  });

  test("a held group: no marker write, no send, the row fails as never dispatched", async () => {
    queue.hold = "held";
    await deliver(row("a1"));
    expect(transport.sent).toEqual([]);
    expect(queue.moves).toEqual([
      { actionId: "a1", from: "queued", to: "failed", errorCode: "group-held", neverDispatched: true },
    ]);
  });

  test("the backend unreachable for the hold read: fail closed, no marker write, no send, then it goes on when the read works", async () => {
    queue.hold = "unreachable";
    await deliver(row("a1"));
    expect(transport.sent).toEqual([]);
    expect(queue.moves).toEqual([]);
    queue.hold = "clear";
    clock.advance(RETRY_MS);
    await flush();
    expect(transport.sent.length).toBe(1);
    expect(states()).toEqual(["a1:queued>sending", "a1:sending>sent"]);
  });

  test("an unknown outcome holds the group: the next send in the queue is not sent", async () => {
    transport.failNextSend("unknown");
    await deliver(row("a1", "first"), row("a2", "second"));
    expect(transport.sent.map((s) => s.text)).toEqual(["first"]);
    expect(states()).toContain("a1:sending>unknown");
    expect(queue.moves.at(-1)).toMatchObject({ actionId: "a2", to: "failed", errorCode: "group-held" });
  });

  test("an unknown outcome that the backend does not store keeps the group paused until it is stored", async () => {
    transport.failNextSend("unknown");
    queue.answer(to("unknown"), "unreachable");
    await deliver(row("a1", "first"), row("a2", "second"));
    expect(transport.sent.map((s) => s.text)).toEqual(["first"]);
    expect(states().filter((s) => s === "a2:queued>sending")).toEqual([]);
    queue.answers = [];
    clock.advance(RETRY_MS);
    await flush();
    expect(states()).toContain("a1:sending>unknown");
    expect(queue.moves.at(-1)).toMatchObject({ actionId: "a2", to: "failed", errorCode: "group-held" });
    expect(transport.sent.map((s) => s.text)).toEqual(["first"]);
  });

  test("a late success after the hold is recorded and never resent", async () => {
    queue.answer((m) => m.from === "sending" && m.to === "sent", "conflict");
    await deliver(row("a1"));
    expect(queue.late).toEqual([{ actionId: "a1", outcome: "sent" }]);
    expect(transport.sent.length).toBe(1);
    await deliver(row("a1"));
    expect(transport.sent.length).toBe(1);
  });

  test("a late failure is recorded the same way", async () => {
    queue.answer((m) => m.from === "sending" && m.to === "failed", "conflict");
    transport.failNextSend("reject");
    await deliver(row("a1"));
    expect(queue.late).toEqual([{ actionId: "a1", outcome: "failed" }]);
  });

  test("a plain send reports its Signal timestamp with `sent`", async () => {
    await deliver(row("a1"));
    const sent = queue.moves.find(to("sent"));
    expect(sent?.sentAt).toBeNumber();
  });

  test("an edit is sent with the edit timestamp and reports no timestamp of its own", async () => {
    await deliver({ ...row("e1", "synthetic new text"), editTimestamp: 4242 });
    expect(states()).toEqual(["e1:queued>sending", "e1:sending>sent"]);
    expect(transport.sent).toEqual([{ groupId: GROUP_ID, text: "synthetic new text", editTimestamp: 4242 }]);
    expect(queue.moves.find(to("sent"))?.sentAt).toBeUndefined();
  });

  test("an edit that the bridge refuses ends `failed`, and an edit in doubt ends `unknown`", async () => {
    transport.failNextSend("reject");
    await deliver({ ...row("e1", "synthetic one"), editTimestamp: 1 });
    expect(queue.moves.at(-1)).toMatchObject({ actionId: "e1", to: "failed", errorCode: "send-failed" });
    transport.failNextSend("unknown");
    await deliver({ ...row("e2", "synthetic two"), editTimestamp: 1 });
    expect(queue.moves.at(-1)).toMatchObject({ actionId: "e2", to: "unknown" });
    expect(transport.sent.length).toBe(1);
  });
});

describe("send with a file", () => {
  test("the file is read after the marker, and the send carries it as a data URI", async () => {
    await deliver(withFile(row("f1")));
    expect(queue.fileReads).toEqual(["f1@queued>sending"]);
    expect(states()).toEqual(["f1:queued>sending", "f1:sending>sent"]);
    expect(transport.sent).toHaveLength(1);
    const [only] = transport.sent;
    expect(only?.text).toBe(MARKER);
    expect(only?.attachments).toHaveLength(1);
    expect(
      only?.attachments?.[0]?.startsWith("data:image/png;filename=FILENAME-marker-must-not-appear.png;base64,"),
    ).toBe(true);
    expect(only?.attachments?.[0]?.endsWith(Buffer.from(PNG).toString("base64"))).toBe(true);
  });

  test("a send with no file never reads a file and has no attachments", async () => {
    await deliver(row("t1"));
    expect(queue.fileReads).toEqual([]);
    expect(transport.sent[0]).toEqual({ groupId: GROUP_ID, text: MARKER });
  });

  test("a refused marker or a hold never reads the file", async () => {
    queue.answer((m) => m.actionId === "f2" && m.to === "sending", "forbidden");
    await deliver(withFile(row("f2")));
    queue.hold = "held";
    await deliver(withFile(row("f3")));
    expect(queue.fileReads).toEqual([]);
    expect(transport.sent).toEqual([]);
  });

  test("a file that cannot be read after the marker: failed with proof that nothing left, zero sends", async () => {
    queue.fileAnswer = { state: "unreachable" };
    await deliver(withFile(row("f4")));
    expect(queue.moves.at(-1)).toEqual({
      actionId: "f4",
      from: "sending",
      to: "failed",
      errorCode: "file-unavailable",
      neverDispatched: true,
    });
    expect(transport.sent).toEqual([]);
  });

  test("bytes that do not match the declared type: failed, zero sends", async () => {
    queue.fileAnswer = { state: "ok", file: { contentType: "image/png", bytes: PDF } };
    await deliver(withFile(row("f5")));
    expect(queue.moves.at(-1)).toMatchObject({ to: "failed", errorCode: "file-check-failed", neverDispatched: true });
    expect(transport.sent).toEqual([]);
  });

  test("a file whose type differs from the queue facts: failed, zero sends", async () => {
    queue.fileAnswer = { state: "ok", file: { contentType: "application/pdf", bytes: PDF } };
    await deliver(withFile(row("f6")));
    expect(queue.moves.at(-1)).toMatchObject({ to: "failed", errorCode: "file-check-failed" });
    expect(transport.sent).toEqual([]);
  });

  test("a file over 20 MB: failed, zero sends", async () => {
    const big = new Uint8Array(20 * 1024 * 1024 + 1);
    big.set(PNG);
    queue.fileAnswer = { state: "ok", file: { contentType: "image/png", bytes: big } };
    await deliver(withFile(row("f7")));
    expect(queue.moves.at(-1)).toMatchObject({ to: "failed", errorCode: "file-check-failed" });
    expect(transport.sent).toEqual([]);
  });

  test("an unknown outcome of a send with a file holds the group and is never sent again", async () => {
    transport.failNextSend("unknown");
    await deliver(withFile(row("f8")));
    expect(queue.moves.at(-1)).toMatchObject({ to: "unknown" });
    await deliver(withFile(row("f8")), withFile(row("f9")));
    expect(transport.sent).toHaveLength(1);
  });

  test("log lines hold no file name, no file content and no content type", async () => {
    queue.fileAnswer = { state: "unreachable" };
    await deliver(withFile(row("f10")));
    queue.fileAnswer = { state: "ok", file: { contentType: "image/png", bytes: PNG } };
    await deliver(withFile(row("f11")));
    const text = lines.join("\n");
    expect(text).not.toContain(NAME_MARKER);
    expect(text).not.toContain(MARKER);
    expect(text).not.toContain("image/png");
    expect(text).not.toContain(Buffer.from(PNG).toString("base64"));
  });
});
