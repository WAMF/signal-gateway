import { expect, test } from "bun:test";
import { messageFromEvent } from "./envelope";

// Synthetic events in the signal-cli 0.14.8 shape. No real number, name or text.
const SENDER = "+10000000001";
const text = (timestamp: number, message: string, sourceName?: unknown) => ({
  envelope: {
    sourceNumber: SENDER,
    ...(sourceName === undefined ? {} : { sourceName }),
    timestamp,
    dataMessage: { timestamp, message, groupInfo: { groupId: "group-1", type: "DELIVER" } },
  },
});
const edit = (timestamp: number, target: number, message: string, groupId = "group-1", sourceName?: string) => ({
  envelope: {
    sourceNumber: SENDER,
    ...(sourceName === undefined ? {} : { sourceName }),
    timestamp,
    editMessage: {
      targetSentTimestamp: target,
      dataMessage: { timestamp, message, groupInfo: { groupId, type: "DELIVER" } },
    },
  },
});

test("a group text message maps to group, sender, time and text, with no edit target", () => {
  expect(messageFromEvent(text(1_000, "synthetic"))).toMatchObject({
    conversation: { kind: "group", groupId: "group-1" },
    sender: SENDER,
    sentAt: 1_000,
    text: "synthetic",
  });
});

test("a received edit reads editMessage.dataMessage and carries the target time", () => {
  expect(messageFromEvent(edit(2_000, 1_000, "synthetic edited"))).toMatchObject({
    conversation: { kind: "group", groupId: "group-1" },
    sender: SENDER,
    sentAt: 2_000,
    text: "synthetic edited",
    editOf: 1_000,
  });
});

test("an edit wrapped in JSON-RPC params is read the same way", () => {
  expect(messageFromEvent({ params: edit(2_000, 1_000, "synthetic edited") })?.editOf).toBe(1_000);
});

test("an edit with no text, no group or no target is dropped", () => {
  expect(messageFromEvent(edit(2_000, 1_000, ""))).toBeUndefined();
  const noGroup = edit(2_000, 1_000, "synthetic");
  noGroup.envelope.editMessage.dataMessage.groupInfo = undefined as never;
  expect(messageFromEvent(noGroup)).toBeUndefined();
  const noTarget = edit(2_000, 1_000, "synthetic") as { envelope: { editMessage: Record<string, unknown> } };
  delete noTarget.envelope.editMessage.targetSentTimestamp;
  expect(messageFromEvent(noTarget)).toBeUndefined();
});

test("an edit reads no attachment entry: it changes the text only", () => {
  const withFile = edit(2_000, 1_000, "synthetic edited") as {
    envelope: { editMessage: { dataMessage: Record<string, unknown> } };
  };
  withFile.envelope.editMessage.dataMessage.attachments = [{ id: "file-1", contentType: "image/png", size: 10 }];
  const message = messageFromEvent(withFile);
  expect(message?.editOf).toBe(1_000);
  expect(message?.attachments).toBeUndefined();
  withFile.envelope.editMessage.dataMessage.message = "";
  expect(messageFromEvent(withFile)).toBeUndefined();
});

test("an event that is not a message is dropped", () => {
  expect(messageFromEvent({ envelope: { sourceNumber: SENDER, timestamp: 1, receiptMessage: {} } })).toBeUndefined();
  expect(messageFromEvent("not json object")).toBeUndefined();
});

// The Signal profile name (`sourceName`). Cleaned and cut here, so no other file sees the raw value.
test("a profile name maps to senderName, cleaned and cut to 80 characters", () => {
  expect(messageFromEvent(text(1_000, "synthetic", "Sample Person A"))?.senderName).toBe("Sample Person A");
  expect(messageFromEvent(text(1_000, "synthetic", "\u202eSample\nPerson\u0007"))?.senderName).toBe("Sample Person");
  expect(messageFromEvent(text(1_000, "synthetic", "n".repeat(200)))?.senderName).toBe("n".repeat(80));
  expect(messageFromEvent(edit(2_000, 1_000, "synthetic edited", "group-1", "Sample Person B"))?.senderName).toBe(
    "Sample Person B",
  );
});

test("no profile name, an empty one or one that is not text gives no senderName, and the message is kept", () => {
  for (const name of [undefined, null, "", "  ", "\u200f", 7, { first: "x" }]) {
    const message = messageFromEvent(text(1_000, "synthetic", name));
    expect(message).toEqual({
      conversation: { kind: "group", groupId: "group-1" },
      sender: SENDER,
      sentAt: 1_000,
      text: "synthetic",
    });
    expect(message && "senderName" in message).toBe(false);
  }
});
