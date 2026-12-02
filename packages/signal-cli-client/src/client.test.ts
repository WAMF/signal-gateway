import { beforeEach, expect, test } from "bun:test";
import { SignalClient } from "./client";
import { FakeTransport } from "./fake";
import { flush, ManualClock } from "./testing";
import { ActionIdConflictError, type ConnectionState, RefusedError, SendRejectedError } from "./types";

const ACCOUNT = "+10000000000";
const GROUP = "group-synthetic-1";
const message = (text: string) => ({
  conversation: { kind: "group" as const, groupId: GROUP },
  sender: "+10000000009",
  sentAt: 5,
  text,
});

let transport: FakeTransport;
let clock: ManualClock;
let client: SignalClient;

beforeEach(async () => {
  transport = new FakeTransport(ACCOUNT);
  clock = new ManualClock();
  client = new SignalClient({ transport, expectedAccount: ACCOUNT, clock });
  await client.start();
});

test("connects to the expected account", () => {
  expect(client.getState()).toBe("connected");
});

// Send status

test("a send moves through sending to sent", async () => {
  const release = transport.holdSends();
  const pending = client.send("a1", GROUP, "synthetic one");
  await flush();
  expect(client.getSendRecord("a1")?.status).toBe("sending");
  release();
  const record = await pending;
  expect(record.status).toBe("sent");
  expect(record.sentAt).toBeNumber();
});

test("a rejected send is failed", async () => {
  transport.failNextSend("reject");
  expect((await client.send("a1", GROUP, "synthetic")).status).toBe("failed");
});

test("a send with no answer is unknown", async () => {
  transport.failNextSend("unknown");
  expect((await client.send("a1", GROUP, "synthetic")).status).toBe("unknown");
});

test("a send while disconnected is failed and does not reach the transport", async () => {
  transport.dropConnection();
  expect((await client.send("a1", GROUP, "synthetic")).status).toBe("failed");
  expect(transport.sent).toHaveLength(0);
});

// No duplicate sends

test("one action ID sends once, even for concurrent calls", async () => {
  const [a, b] = await Promise.all([client.send("a1", GROUP, "synthetic"), client.send("a1", GROUP, "synthetic")]);
  expect(a.status).toBe("sent");
  expect(b).toEqual(a);
  expect(transport.sent).toHaveLength(1);
});

test("a repeat of a finished action ID returns the first result", async () => {
  const first = await client.send("a1", GROUP, "synthetic");
  const again = await client.send("a1", GROUP, "synthetic");
  expect(again).toEqual(first);
  expect(transport.sent).toHaveLength(1);
});

test("an action ID reused with another text or group is refused and sends nothing", async () => {
  await client.send("a1", GROUP, "synthetic");
  await expect(client.send("a1", GROUP, "changed text")).rejects.toBeInstanceOf(ActionIdConflictError);
  await expect(client.send("a1", "other-group", "synthetic")).rejects.toBeInstanceOf(ActionIdConflictError);
  expect(transport.sent).toHaveLength(1);
});

test("an unknown send is never resent, even on the same action ID", async () => {
  transport.failNextSend("unknown");
  await client.send("a1", GROUP, "synthetic");
  const again = await client.send("a1", GROUP, "synthetic");
  expect(again.status).toBe("unknown");
  expect(transport.sent).toHaveLength(1);
});

test("after a restart, a retry with an unknown action ID is unknown and is not sent", async () => {
  await client.send("a1", GROUP, "synthetic");
  expect(transport.sent).toHaveLength(1);
  // A restart loses all send records: a new client on the same transport has none.
  const restarted = new SignalClient({ transport, expectedAccount: ACCOUNT, clock });
  await restarted.start();
  const retry = await restarted.send("a1", GROUP, "synthetic", { isRetry: true });
  expect(retry.status).toBe("unknown");
  expect(transport.sent).toHaveLength(1);
  // Without the flag, the same call is a first attempt.
  expect((await restarted.send("a2", GROUP, "synthetic")).status).toBe("sent");
});

test("a reconnect does not resend an unknown send", async () => {
  transport.failNextSend("unknown");
  await client.send("a1", GROUP, "synthetic");
  transport.dropConnection();
  clock.advance(1000);
  await flush();
  expect(client.getState()).toBe("connected");
  expect(transport.sent).toHaveLength(1);
});

test("sends to one group keep their order", async () => {
  const release = transport.holdSends();
  const all = ["one", "two", "three"].map((t, i) => client.send(`a${i}`, GROUP, t));
  await flush();
  release();
  await Promise.all(all);
  expect(transport.sent.map((s) => s.text)).toEqual(["one", "two", "three"]);
});

// Reconnect and stale data

test("a dropped connection marks data stale and reconnects with back-off", async () => {
  const states: ConnectionState[] = [];
  client.onState((s) => states.push(s));
  transport.pushMessage(message("synthetic in"));
  transport.dropConnection();
  expect(client.getState()).toBe("stale");
  expect(client.getMessages().stale).toBe(true);

  transport.connectError = new Error("down");
  clock.advance(1000); // first retry fails
  await flush();
  expect(client.getState()).toBe("stale");
  expect(transport.connectCalls).toBe(2);
  clock.advance(1999); // next delay is 2000
  await flush();
  expect(transport.connectCalls).toBe(2);
  clock.advance(1);
  await flush();
  expect(client.getState()).toBe("connected");
  expect(client.getMessages().stale).toBe(false);
  expect(states).toEqual(["stale", "connecting", "stale", "connecting", "connected"]);
});

test("received messages reach listeners", async () => {
  const seen: string[] = [];
  client.onMessage((m) => seen.push(m.text));
  transport.pushMessage(message("synthetic in"));
  expect(seen).toEqual(["synthetic in"]);
});

// Unlink and mismatch

test("unlink stops the client, clears messages and refuses sends", async () => {
  transport.pushMessage(message("synthetic in"));
  transport.unlink();
  expect(client.getState()).toBe("stopped");
  expect(client.getStopReason()).toBe("unlinked");
  expect(client.getMessages().messages).toHaveLength(0);
  expect((await client.send("a1", GROUP, "synthetic")).status).toBe("failed");
  clock.advance(120_000);
  await flush();
  expect(transport.connectCalls).toBe(1);
});

test("an unlink error during a send stops the client and leaves the send unknown", async () => {
  transport.failNextSend("unlinked");
  expect((await client.send("a1", GROUP, "synthetic")).status).toBe("unknown");
  expect(client.getStopReason()).toBe("unlinked");
});

test("expectAccount sets the account that the client must use, and clears it", async () => {
  const other = new FakeTransport("+10000000077");
  const free = new SignalClient({ transport: other, clock });
  free.expectAccount(ACCOUNT);
  await free.start();
  expect(free.getStopReason()).toBe("account-mismatch");
  const open = new SignalClient({ transport: new FakeTransport("+10000000077"), expectedAccount: ACCOUNT, clock });
  open.expectAccount(undefined);
  await open.start();
  expect(open.getState()).toBe("connected");
});

test("a different account on connect stops the client", async () => {
  const other = new FakeTransport("+10000000077");
  const mismatched = new SignalClient({ transport: other, expectedAccount: ACCOUNT, clock });
  await mismatched.start();
  expect(mismatched.getState()).toBe("stopped");
  expect(mismatched.getStopReason()).toBe("account-mismatch");
  expect((await mismatched.send("a1", GROUP, "synthetic")).status).toBe("failed");
  expect(other.sent).toHaveLength(0);
  expect(other.closeCalls).toBe(1);
});

test("a message that arrives before the account check is dropped", async () => {
  const other = new FakeTransport("+10000000077");
  other.duringConnect = () => other.pushMessage(message("synthetic early"));
  const received: string[] = [];
  const mismatched = new SignalClient({ transport: other, expectedAccount: ACCOUNT, clock });
  mismatched.onMessage((m) => received.push(m.text));
  await mismatched.start();
  expect(mismatched.getStopReason()).toBe("account-mismatch");
  expect(received).toHaveLength(0);
  expect(mismatched.getMessages().messages).toHaveLength(0);
});

test("a different account after a reconnect stops the client", async () => {
  transport.dropConnection();
  transport.account = "+10000000077";
  clock.advance(1000);
  await flush();
  expect(client.getStopReason()).toBe("account-mismatch");
});

// Retention and the no-storage rule

test("message text leaves memory after 5 minutes", () => {
  transport.pushMessage(message("synthetic in"));
  clock.advance(5 * 60_000 - 1);
  expect(client.getMessages().messages).toHaveLength(1);
  clock.advance(1);
  expect(client.getMessages().messages).toHaveLength(0);
});

test("send records leave memory after 24 hours", async () => {
  await client.send("a1", GROUP, "synthetic");
  clock.advance(24 * 3_600_000 - 1);
  expect(client.getSendRecord("a1")).toBeDefined();
  clock.advance(1);
  expect(client.getSendRecord("a1")).toBeUndefined();
});

test("no message text is stored in send records, state or logs", async () => {
  const secret = "SYNTHETIC-SECRET-TEXT-9f3a";
  const logged: string[] = [];
  const spies = (["log", "info", "warn", "error", "debug"] as const).map((level) => {
    const original = console[level];
    console[level] = (...args: unknown[]) => void logged.push(JSON.stringify(args));
    return () => {
      console[level] = original;
    };
  });
  try {
    transport.failNextSend("reject");
    const failed = await client.send("a1", GROUP, secret);
    transport.failNextSend("unknown");
    const unknown = await client.send("a2", GROUP, secret);
    const sent = await client.send("a3", GROUP, secret);
    transport.dropConnection();
    transport.pushMessage(message(secret));
    clock.advance(1000);
    await flush();
    const snapshot = JSON.stringify([failed, unknown, sent, client.getSendRecord("a1"), client.getSendRecord("a2")]);
    expect(snapshot).not.toContain(secret);
    expect(logged.join("")).not.toContain(secret);
  } finally {
    for (const restore of spies) restore();
  }
});

test("after the message window passes, the client holds no text", async () => {
  const secret = "SYNTHETIC-SECRET-TEXT-9f3a";
  transport.pushMessage(message(secret));
  clock.advance(5 * 60_000);
  expect(JSON.stringify(client.getMessages())).not.toContain(secret);
});

test("a stopped client can be restarted by a human call", async () => {
  await client.stop();
  expect(client.getState()).toBe("stopped");
  await client.start();
  expect(client.getState()).toBe("connected");
});

// Lifecycle edge cases

test("a disconnect during connect is not overwritten by the late connect result", async () => {
  await client.stop();
  const release = transport.holdConnects();
  const starting = client.start();
  await flush();
  transport.dropConnection(); // Before `connect` resolves.
  expect(client.getState()).toBe("stale");
  release();
  await starting;
  expect(client.getState()).toBe("stale");
  clock.advance(1000); // The reconnect timer runs and connects again.
  await flush();
  expect(client.getState()).toBe("connected");
});

test("stop cancels queued sends and they stay unsent after a restart", async () => {
  const release = transport.holdSends();
  const first = client.send("a1", GROUP, "synthetic one");
  const second = client.send("a2", GROUP, "synthetic two");
  await flush();
  await client.stop();
  expect((await second).status).toBe("failed"); // Settles at once, without waiting for the first send.
  await client.start();
  release();
  await first;
  await flush();
  expect(transport.sent.map((s) => s.text)).toEqual(["synthetic one"]);
});

test("queued text is dropped after the message window", async () => {
  const release = transport.holdSends();
  const first = client.send("a1", GROUP, "synthetic one");
  const second = client.send("a2", GROUP, "synthetic two");
  await flush();
  clock.advance(5 * 60_000);
  expect((await second).status).toBe("failed");
  release();
  await first;
  await flush();
  expect(transport.sent.map((s) => s.text)).toEqual(["synthetic one"]);
});

// Action ID dedupe

test("a repeat after the status window is not sent again", async () => {
  await client.send("a1", GROUP, "synthetic");
  clock.advance(25 * 60 * 60_000);
  expect(client.getSendRecord("a1")).toBeUndefined();
  const again = await client.send("a1", GROUP, "synthetic");
  expect(again.status).toBe("unknown");
  expect(transport.sent).toHaveLength(1);
  await expect(client.send("a1", GROUP, "changed")).rejects.toBeInstanceOf(ActionIdConflictError);
});

test("an action ID can be used again after the dedupe window", async () => {
  await client.send("a1", GROUP, "synthetic");
  clock.advance(8 * 24 * 60 * 60_000);
  expect((await client.send("a1", GROUP, "synthetic")).status).toBe("sent");
});

test("send records leave memory on time even when nobody reads them", async () => {
  await client.send("a1", GROUP, "synthetic");
  clock.advance(24 * 60 * 60_000);
  // The timer purged the record. A read now only confirms it.
  expect(client.getSendRecord("a1")).toBeUndefined();
});

// Refused credential

test("a refused credential at connect stops the client and does not reconnect", async () => {
  await client.stop();
  transport.connectError = new RefusedError("refused");
  await client.start();
  expect(client.getState()).toBe("stopped");
  expect(client.getStopReason()).toBe("refused");
  const calls = transport.connectCalls;
  clock.advance(60_000);
  await flush();
  expect(transport.connectCalls).toBe(calls);
});

test("a refused credential on send stops the client", async () => {
  transport.failNextSend("refused");
  expect((await client.send("a1", GROUP, "synthetic")).status).toBe("failed");
  expect(client.getStopReason()).toBe("refused");
});

// Account from the bridge

test("without a pinned account the client takes the first account and reports it as linked", async () => {
  const t = new FakeTransport("+10000000001");
  const c = new SignalClient({ transport: t, clock });
  expect(c.isLinked()).toBe(false);
  await c.start();
  expect(c.getState()).toBe("connected");
  expect(c.isLinked()).toBe(true);
});

test("an unpinned client forgets the account on unlink, and a later link may be another account", async () => {
  const t = new FakeTransport("+10000000001");
  const c = new SignalClient({ transport: t, clock });
  await c.start();
  t.unlink();
  expect(c.getStopReason()).toBe("unlinked");
  expect(c.isLinked()).toBe(false);
  t.account = "+10000000002";
  await c.start();
  expect(c.getState()).toBe("connected");
  expect(c.isLinked()).toBe(true);
});

test("an unpinned client stops when the account changes without an unlink", async () => {
  const t = new FakeTransport("+10000000001");
  const c = new SignalClient({ transport: t, clock });
  await c.start();
  t.account = "+10000000002";
  t.dropConnection();
  clock.advance(60_000);
  await flush();
  expect(c.getStopReason()).toBe("account-mismatch");
});

test("a pinned client is not linked before it connects, and keeps its pin after an unlink", async () => {
  const t = new FakeTransport(ACCOUNT);
  const c = new SignalClient({ transport: t, expectedAccount: ACCOUNT, clock });
  expect(c.isLinked()).toBe(false);
  await c.start();
  expect(c.isLinked()).toBe(true);
  t.unlink();
  expect(c.isLinked()).toBe(false);
  t.account = "+10000000002";
  await c.start();
  expect(c.getStopReason()).toBe("account-mismatch");
});

// Edit send

test("an edit send passes the target Signal timestamp to the transport", async () => {
  const record = await client.send("e1", GROUP, "synthetic new text", { editTimestamp: 777 });
  expect(record.status).toBe("sent");
  expect(transport.sent).toEqual([{ groupId: GROUP, text: "synthetic new text", editTimestamp: 777 }]);
});

test("a plain send has no edit timestamp", async () => {
  await client.send("p1", GROUP, "synthetic plain");
  expect(transport.sent[0]).toEqual({ groupId: GROUP, text: "synthetic plain" });
});

test("an action ID reused for another edit target is refused and sends nothing", async () => {
  await client.send("e1", GROUP, "synthetic same", { editTimestamp: 1 });
  await expect(client.send("e1", GROUP, "synthetic same", { editTimestamp: 2 })).rejects.toBeInstanceOf(
    ActionIdConflictError,
  );
  expect(transport.sent.length).toBe(1);
});

test("an unknown edit is never resent", async () => {
  transport.failNextSend("unknown");
  const first = await client.send("e1", GROUP, "synthetic same", { editTimestamp: 5 });
  expect(first.status).toBe("unknown");
  const again = await client.send("e1", GROUP, "synthetic same", { editTimestamp: 5 });
  expect(again.status).toBe("unknown");
  expect(transport.sent.length).toBe(1);
});

// Send with a file

const DATA_URI = "data:image/png;base64,AAAA";

test("a send with a file passes the data URI to the transport once", async () => {
  const record = await client.send("f1", GROUP, "synthetic caption", { attachments: [DATA_URI] });
  expect(record.status).toBe("sent");
  expect(transport.sent).toEqual([{ groupId: GROUP, text: "synthetic caption", attachments: [DATA_URI] }]);
});

test("a repeat of a send with a file is not sent again, and another file is a conflict", async () => {
  await client.send("f2", GROUP, "synthetic caption", { attachments: [DATA_URI] });
  await client.send("f2", GROUP, "synthetic caption", { attachments: [DATA_URI] });
  expect(transport.sent).toHaveLength(1);
  await expect(
    client.send("f2", GROUP, "synthetic caption", { attachments: ["data:image/png;base64,BBBB"] }),
  ).rejects.toBeInstanceOf(ActionIdConflictError);
  await expect(client.send("f2", GROUP, "synthetic caption")).rejects.toBeInstanceOf(ActionIdConflictError);
});

test("an unknown outcome of a send with a file is never sent again", async () => {
  transport.failNextSend("unknown");
  const record = await client.send("f3", GROUP, "synthetic caption", { attachments: [DATA_URI] });
  expect(record.status).toBe("unknown");
  const again = await client.send("f3", GROUP, "synthetic caption", { attachments: [DATA_URI], isRetry: true });
  expect(again.status).toBe("unknown");
  expect(transport.sent).toHaveLength(1);
});

test("the client refuses an attachment that is not a data URI", async () => {
  await expect(client.send("f4", GROUP, "synthetic caption", { attachments: ["/etc/passwd"] })).rejects.toBeInstanceOf(
    SendRejectedError,
  );
  expect(transport.sent).toHaveLength(0);
});
