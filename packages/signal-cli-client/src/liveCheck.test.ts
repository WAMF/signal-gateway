import { expect, test } from "bun:test";
import { FakeTransport } from "./fake";
import { isLoopbackUrl, replyText, runLiveCheck, sendText } from "./liveCheck";
import { SendRejectedError } from "./types";

const marker = "SYNTH-1-2";
const run = (transport: FakeTransport, replyTimeoutMs = 50) =>
  runLiveCheck({ transport, groupId: "group-1", marker, replyTimeoutMs });
const reply = (groupId: string, text: string) => ({
  conversation: { kind: "group" as const, groupId },
  sender: "+10000000001",
  sentAt: 5,
  text,
});

test("passes when one message goes out and the reply comes in", async () => {
  const transport = new FakeTransport();
  setTimeout(() => transport.pushMessage(reply("group-1", replyText(marker))), 10);
  const result = await run(transport);
  expect(result).toEqual({ outcome: "pass", marker, sent: true, received: true });
  expect(transport.sent).toEqual([{ groupId: "group-1", text: sendText(marker) }]);
  expect(transport.closeCalls).toBeGreaterThan(0);
});

test("ignores other text and other groups, then times out", async () => {
  const transport = new FakeTransport();
  setTimeout(() => {
    transport.pushMessage(reply("group-1", "something else"));
    transport.pushMessage(reply("group-2", replyText(marker)));
  }, 10);
  const result = await run(transport);
  expect(result.outcome).toBe("no-reply");
  expect(result.sent).toBe(true);
});

test("a rejected send is refused and nothing is awaited", async () => {
  const transport = new FakeTransport();
  transport.failNextSend("reject");
  expect((await run(transport)).outcome).toBe("refused");
});

test("an unknown send is reported and never resent", async () => {
  const transport = new FakeTransport();
  transport.failNextSend("unknown");
  expect((await run(transport)).outcome).toBe("send-unknown");
  expect(transport.sent).toHaveLength(1);
});

test("an unlinked account stops the check", async () => {
  const transport = new FakeTransport();
  transport.failNextSend("unlinked");
  expect((await run(transport)).outcome).toBe("unlinked");
});

test("a connect failure is reported and sends nothing", async () => {
  const transport = new FakeTransport();
  transport.connectError = new Error("down");
  expect((await run(transport)).outcome).toBe("connect-failed");
  expect(transport.sent).toHaveLength(0);
});

test("a rejected token on connect is refused and sends nothing", async () => {
  const transport = new FakeTransport();
  transport.connectError = new SendRejectedError("401");
  expect((await run(transport)).outcome).toBe("refused");
  expect(transport.sent).toHaveLength(0);
});

test("a dropped event stream after the send ends the wait as stream-lost", async () => {
  const transport = new FakeTransport();
  setTimeout(() => transport.dropConnection(), 10);
  const started = Date.now();
  const result = await run(transport, 5000);
  expect(result).toEqual({ outcome: "stream-lost", marker, sent: true, received: false });
  expect(Date.now() - started).toBeLessThan(2000);
  expect(transport.sent).toHaveLength(1);
});

test("a stream that dropped during connect sends nothing", async () => {
  const transport = new FakeTransport();
  transport.duringConnect = () => transport.dropConnection();
  const result = await run(transport);
  expect(result).toEqual({ outcome: "connect-failed", marker, sent: false, received: false });
  expect(transport.sent).toHaveLength(0);
});

test("only a loopback http bridge is accepted", () => {
  expect(isLoopbackUrl("http://127.0.0.1:8080")).toBe(true);
  expect(isLoopbackUrl("http://localhost:8080")).toBe(true);
  expect(isLoopbackUrl("https://bridge.example.com")).toBe(false);
  expect(isLoopbackUrl("http://10.0.0.5:8080")).toBe(false);
  expect(isLoopbackUrl("not a url")).toBe(false);
});
