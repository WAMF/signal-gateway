import { expect, test } from "bun:test";
import { messageFromEvent } from "./envelope";
import { incomingMessageSchema, type PlaceholderType } from "./types";

// Synthetic events in the signal-cli 0.14.8 shape. No real number, name or text.
const SENDER = "+10000000001";
const text = (timestamp: number, message: string) => ({
  envelope: {
    sourceNumber: SENDER,
    timestamp,
    dataMessage: { timestamp, message, groupInfo: { groupId: "group-1", type: "DELIVER" } },
  },
});
const edit = (timestamp: number, target: number, message: string, groupId = "group-1") => ({
  envelope: {
    sourceNumber: SENDER,
    timestamp,
    editMessage: {
      targetSentTimestamp: target,
      dataMessage: { timestamp, message, groupInfo: { groupId, type: "DELIVER" } },
    },
  },
});

test("a group text message maps to group, sender, time and text, with no edit target", () => {
  expect(messageFromEvent(text(1_000, "synthetic"))).toEqual({
    conversation: { kind: "group", groupId: "group-1" },
    sender: SENDER,
    sentAt: 1_000,
    text: "synthetic",
  });
});

test("a received edit reads editMessage.dataMessage and carries the target time", () => {
  expect(messageFromEvent(edit(2_000, 1_000, "synthetic edited"))).toEqual({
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

test("an event that is not a message is dropped", () => {
  expect(messageFromEvent({ envelope: { sourceNumber: SENDER, timestamp: 1, receiptMessage: {} } })).toBeUndefined();
  expect(messageFromEvent("not json object")).toBeUndefined();
});

// Each type that the app does not show becomes a placeholder row with a fixed type
// code and no content. Shapes from the signal-cli 0.14.8 source, not yet confirmed live.
const data = (fields: Record<string, unknown>, timestamp = 3_000) => ({
  envelope: {
    sourceNumber: SENDER,
    timestamp,
    dataMessage: { timestamp, groupInfo: { groupId: "group-1", type: "DELIVER" }, ...fields },
  },
});
const placeholder = (type: PlaceholderType, timestamp = 3_000) => ({
  conversation: { kind: "group" as const, groupId: "group-1" },
  sender: SENDER,
  sentAt: timestamp,
  text: "",
  placeholder: type,
});

const CASES: [string, Record<string, unknown>, PlaceholderType][] = [
  [
    "poll create",
    { pollCreate: { question: "synthetic question", allowMultiple: false, options: ["a", "b"] } },
    "poll",
  ],
  ["poll vote", { pollVote: { authorUuid: "u-1", targetSentTimestamp: 1, optionIndexes: [0], voteCount: 1 } }, "poll"],
  ["poll end", { pollTerminate: { targetSentTimestamp: 1 } }, "poll"],
  ["contact", { contacts: [{ name: { given: "Synthetic" }, phone: [{ value: "+10000000002" }] }] }, "contact"],
  ["group call", { groupCallUpdate: { eraId: "era-1" } }, "call"],
  ["sticker", { sticker: { packId: "PACK7", stickerId: 1 } }, "sticker"],
  ["view-once", { viewOnce: true, attachments: [{ contentType: "image/jpeg", id: "ATT9", size: 10 }] }, "view-once"],
  ["payment", { payment: { note: "synthetic note", receipt: "cmVjZWlwdA==" } }, "payment"],
  ["unknown field", { someFutureType: { value: 1 } }, "other"],
];

for (const [name, fields, type] of CASES) {
  test(`a group ${name} becomes a "${type}" placeholder with no content`, () => {
    const message = messageFromEvent(data(fields));
    expect(message).toEqual(placeholder(type));
    // The type code is the only trace: no question, option, name, number, note or file ID.
    expect(JSON.stringify(message)).not.toMatch(/synthetic|\+10000000002|ATT9|ATT8|PACK7|cmVjZWlwdA/);
  });
}

test("text beside an unsupported part is not kept: a view-once caption or a poll stays a placeholder", () => {
  expect(messageFromEvent(data({ viewOnce: true, message: "synthetic caption" }))).toEqual(placeholder("view-once"));
  expect(messageFromEvent(data({ message: "synthetic", pollCreate: { question: "q" } }))).toEqual(placeholder("poll"));
});

test("empty markers do not make a placeholder: a text message with an empty contact list stays text", () => {
  expect(messageFromEvent(data({ message: "synthetic", contacts: [], viewOnce: false }))).toEqual({
    conversation: { kind: "group", groupId: "group-1" },
    sender: SENDER,
    sentAt: 3_000,
    text: "synthetic",
  });
});

test('a group story becomes an "other" placeholder', () => {
  const story = {
    envelope: { sourceNumber: SENDER, timestamp: 3_000, storyMessage: { groupId: "group-1", allowsReplies: true } },
  };
  expect(messageFromEvent(story)).toEqual(placeholder("other"));
});

test("control events make no row: reaction, timer change, group change, pin, profile key update", () => {
  for (const fields of [
    {},
    { expiresInSeconds: 0, mentions: [], previews: [] },
    { reaction: { emoji: "+", targetSentTimestamp: 1, isRemove: false } },
    { isExpirationUpdate: true, expiresInSeconds: 60 },
    { groupInfo: { groupId: "group-1", type: "UPDATE" } },
    { pinMessage: { targetSentTimestamp: 1 } },
    { unpinMessage: { targetSentTimestamp: 1 } },
  ]) {
    expect(messageFromEvent(data(fields))).toBeUndefined();
  }
});

test("a call or story that is not in a group, or has no sender, makes no row", () => {
  expect(
    messageFromEvent({ envelope: { sourceNumber: SENDER, timestamp: 1, callMessage: { offerMessage: { id: 1 } } } }),
  ).toBeUndefined();
  expect(messageFromEvent({ envelope: { sourceNumber: SENDER, timestamp: 1, storyMessage: {} } })).toBeUndefined();
  expect(
    messageFromEvent({ envelope: { timestamp: 1, dataMessage: { pollCreate: {}, groupInfo: { groupId: "g" } } } }),
  ).toBeUndefined();
});

test("a group message with files and no text is a message with its file entries, not a placeholder", () => {
  expect(
    messageFromEvent(
      data({ attachments: [{ contentType: "application/zip", id: "ATT8", size: 10, isVoiceNote: false }] }),
    ),
  ).toEqual({
    conversation: { kind: "group", groupId: "group-1" },
    sender: SENDER,
    sentAt: 3_000,
    text: "",
    viewOnce: false,
    attachments: [{ id: "ATT8", contentType: "application/zip", size: 10, voiceNote: false }],
  });
});

// A message that a person sends from the phone of the linked account: `syncMessage.sentMessage`. The sender of the
// envelope is the linked account itself.
const sent = (timestamp: number, sentMessage: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
  envelope: {
    sourceNumber: SENDER,
    sourceName: "Synthetic Staff Name",
    timestamp,
    syncMessage: { sentMessage: { timestamp, ...sentMessage }, ...extra },
  },
});
const toGroup = { groupInfo: { groupId: "group-1", type: "DELIVER" } };

test("a sentMessage to a group maps like a received text and is marked as sent from the own account", () => {
  expect(messageFromEvent(sent(3_000, { message: "synthetic", ...toGroup }))).toEqual({
    conversation: { kind: "group", groupId: "group-1" },
    sender: SENDER,
    sentAt: 3_000,
    text: "synthetic",
    fromOwnAccount: true,
  });
});

test("a sent copy never carries the profile name of the sender", () => {
  const message = messageFromEvent(sent(3_000, { message: "synthetic", ...toGroup }));
  expect(message).not.toHaveProperty("senderName");
  expect(JSON.stringify(message)).not.toContain("Synthetic Staff Name");
});

test("a sentMessage to a person with no peer ACI (no group, no `destinationUuid`) is dropped", () => {
  expect(messageFromEvent(sent(3_000, { message: "synthetic", destinationNumber: "+10000000002" }))).toBeUndefined();
  expect(messageFromEvent(sent(3_000, { message: "synthetic" }))).toBeUndefined();
});

test("a sent copy keeps its files like a received message", () => {
  const files = [{ id: "att-1", contentType: "image/png", size: 10 }];
  expect(messageFromEvent(sent(3_000, { attachments: files, ...toGroup }))).toMatchObject({
    text: "",
    fromOwnAccount: true,
    viewOnce: false,
    attachments: [{ id: "att-1", contentType: "image/png", size: 10, voiceNote: false }],
  });
  const voice = [{ id: "att-2", contentType: "audio/aac", size: 10, isVoiceNote: true }];
  expect(messageFromEvent(sent(3_000, { attachments: voice, ...toGroup }))?.attachments?.[0]?.voiceNote).toBe(true);
});

test("a sent copy of an unsupported type is a placeholder with no content, still marked from the own account", () => {
  expect(messageFromEvent(sent(3_000, { pollCreate: { question: "synthetic?" }, ...toGroup }))).toEqual({
    conversation: { kind: "group", groupId: "group-1" },
    sender: SENDER,
    sentAt: 3_000,
    text: "",
    placeholder: "poll",
    fromOwnAccount: true,
  });
  expect(messageFromEvent(sent(3_000, { viewOnce: true, message: "synthetic", ...toGroup }))).toMatchObject({
    placeholder: "view-once",
    text: "",
    fromOwnAccount: true,
  });
});

test("an edit made on the phone maps to an edit body marked from the own account, with no name", () => {
  const edit = { targetSentTimestamp: 1_000, dataMessage: { message: "synthetic edit", ...toGroup } };
  const message = messageFromEvent(sent(3_000, { editMessage: edit }));
  expect(message).toEqual({
    conversation: { kind: "group", groupId: "group-1" },
    sender: SENDER,
    sentAt: 3_000,
    text: "synthetic edit",
    editOf: 1_000,
    fromOwnAccount: true,
  });
  expect(JSON.stringify(message)).not.toContain("Synthetic Staff Name");
});

test("a phone edit with no text, no group or a bad target is dropped", () => {
  const edit = (target: unknown, dataMessage: unknown) =>
    sent(3_000, { editMessage: { targetSentTimestamp: target, dataMessage } });
  expect(messageFromEvent(edit(1_000, { ...toGroup }))).toBeUndefined();
  expect(messageFromEvent(edit(1_000, { message: "synthetic" }))).toBeUndefined();
  for (const bad of [undefined, "1000", -1, 1.5]) {
    expect(messageFromEvent(edit(bad, { message: "synthetic", ...toGroup }))).toBeUndefined();
  }
});

test("a delete made on the phone gives a delete body marked from the own account: target time only", () => {
  expect(messageFromEvent(sent(3_000, { remoteDelete: { timestamp: 1_000 }, ...toGroup }))).toEqual({
    conversation: { kind: "group", groupId: "group-1" },
    sender: SENDER,
    sentAt: 3_000,
    text: "",
    deleteOf: 1_000,
    fromOwnAccount: true,
  });
});

test("a phone delete wins over text and files in the same sent message, and keeps neither", () => {
  const message = messageFromEvent(
    sent(3_000, {
      remoteDelete: { timestamp: 1_000 },
      message: "synthetic text",
      attachments: [{ id: "a1", contentType: "image/png", size: 10 }],
      ...toGroup,
    }),
  );
  expect(message).toEqual({
    conversation: { kind: "group", groupId: "group-1" },
    sender: SENDER,
    sentAt: 3_000,
    text: "",
    deleteOf: 1_000,
    fromOwnAccount: true,
  });
});

test("a phone delete to a person, with a bad target, or for a group change is dropped", () => {
  expect(
    messageFromEvent(sent(3_000, { remoteDelete: { timestamp: 1_000 }, destinationNumber: "+10000000002" })),
  ).toBeUndefined();
  expect(messageFromEvent(sent(3_000, { remoteDelete: { timestamp: 1_000 } }))).toBeUndefined();
  expect(
    messageFromEvent(sent(3_000, { remoteDelete: { timestamp: 1_000 }, groupInfo: { groupId: "g", type: "UPDATE" } })),
  ).toBeUndefined();
  for (const bad of [undefined, null, "1000", -1, 1.5]) {
    expect(messageFromEvent(sent(3_000, { remoteDelete: { timestamp: bad }, ...toGroup }))).toBeUndefined();
  }
});

test("other sync content stays dropped: reaction, read state, contacts", () => {
  expect(
    messageFromEvent(sent(3_000, { reaction: { emoji: "x", targetSentTimestamp: 1 }, ...toGroup })),
  ).toBeUndefined();
  expect(
    messageFromEvent(sent(3_000, { message: "synthetic", groupInfo: { groupId: "g", type: "UPDATE" } })),
  ).toBeUndefined();
  for (const content of [{ readMessages: [{ timestamp: 1 }] }, { contacts: {} }, { type: "CONTACTS_SYNC" }]) {
    expect(
      messageFromEvent({ envelope: { sourceNumber: SENDER, timestamp: 3_000, syncMessage: content } }),
    ).toBeUndefined();
  }
});

test("a sent copy wrapped in JSON-RPC params is read the same way", () => {
  expect(messageFromEvent({ params: sent(3_000, { message: "synthetic", ...toGroup }) })?.fromOwnAccount).toBe(true);
});

test("a received message is never marked as sent from the own account", () => {
  expect(messageFromEvent(text(1_000, "synthetic"))).not.toHaveProperty("fromOwnAccount");
});

const remoteDelete = (
  timestamp: number,
  target: unknown,
  groupInfo: unknown = { groupId: "group-1", type: "DELIVER" },
) => ({
  envelope: {
    sourceNumber: SENDER,
    sourceName: "Synthetic Name",
    timestamp,
    dataMessage: { timestamp, groupInfo, remoteDelete: { timestamp: target } },
  },
});

test("a remote delete in a group gives a delete body: group, sender, own time, target time, no text and no name", () => {
  expect(messageFromEvent(remoteDelete(2_000, 1_000))).toEqual({
    conversation: { kind: "group", groupId: "group-1" },
    sender: SENDER,
    sentAt: 2_000,
    text: "",
    deleteOf: 1_000,
  });
});

test("a remote delete with no group, a group change, or a bad target time gives no event", () => {
  expect(messageFromEvent(remoteDelete(2_000, 1_000, null))).toBeUndefined();
  expect(messageFromEvent(remoteDelete(2_000, 1_000, { groupId: "group-1", type: "UPDATE" }))).toBeUndefined();
  for (const bad of [undefined, null, "1000", -1, 1.5]) {
    expect(messageFromEvent(remoteDelete(2_000, bad))).toBeUndefined();
  }
});

test("a remote delete wins over text in the same data message, and keeps no file or text", () => {
  const event = remoteDelete(2_000, 1_000);
  Object.assign(event.envelope.dataMessage, {
    message: "synthetic text",
    attachments: [{ id: "a1", voiceNote: false }],
  });
  expect(messageFromEvent(event)).toEqual({
    conversation: { kind: "group", groupId: "group-1" },
    sender: SENDER,
    sentAt: 2_000,
    text: "",
    deleteOf: 1_000,
  });
});

const adminData = (extra: Record<string, unknown> = {}) => ({
  envelope: {
    sourceNumber: SENDER,
    timestamp: 2_000,
    dataMessage: {
      timestamp: 2_000,
      groupInfo: { groupId: "group-1" },
      adminDelete: { targetSentTimestamp: 1_000 },
      ...extra,
    },
  },
});

test("an adminDelete gives a delete body marked as an admin delete, with no text and no name", () => {
  expect(messageFromEvent(adminData())).toEqual({
    conversation: { kind: "group", groupId: "group-1" },
    sender: SENDER,
    sentAt: 2_000,
    text: "",
    deleteOf: 1_000,
    adminDelete: true,
  });
  const named = adminData();
  Object.assign(named.envelope, { sourceName: "Synthetic Name" });
  expect(JSON.stringify(messageFromEvent(named))).not.toContain("Synthetic");
});

test("a plain message never carries the other ID of the sender", () => {
  const event = data({ message: "synthetic" });
  Object.assign(event.envelope, { sourceUuid: "synthetic-uuid-1" });
  expect(messageFromEvent(event)?.senderAlt).toBeUndefined();
});

test("an adminDelete keeps the other ID of the sender, for the admin check only", () => {
  const event = adminData();
  Object.assign(event.envelope, { sourceUuid: "synthetic-uuid-1" });
  expect(messageFromEvent(event)).toMatchObject({ sender: SENDER, senderAlt: "synthetic-uuid-1", adminDelete: true });
  const same = adminData();
  Object.assign(same.envelope, { sourceUuid: SENDER });
  expect(messageFromEvent(same)?.senderAlt).toBeUndefined();
});

test("an adminDelete with no group, a group change or no valid target time is dropped", () => {
  expect(messageFromEvent(adminData({ groupInfo: undefined }))).toBeUndefined();
  expect(messageFromEvent(adminData({ groupInfo: { groupId: "g", type: "UPDATE" } }))).toBeUndefined();
  for (const bad of [undefined, null, "1000", -1, 1.5]) {
    expect(messageFromEvent(adminData({ adminDelete: { targetSentTimestamp: bad } }))).toBeUndefined();
  }
  expect(messageFromEvent(adminData({ adminDelete: {} }))).toBeUndefined();
});

test("an adminDelete sent from the own phone gives a delete body from the own account", () => {
  const event = {
    envelope: {
      sourceNumber: SENDER,
      timestamp: 3_000,
      syncMessage: {
        sentMessage: {
          timestamp: 3_000,
          groupInfo: { groupId: "group-1" },
          adminDelete: { targetSentTimestamp: 1_000 },
        },
      },
    },
  };
  expect(messageFromEvent(event)).toMatchObject({
    conversation: { kind: "group", groupId: "group-1" },
    text: "",
    deleteOf: 1_000,
    adminDelete: true,
    fromOwnAccount: true,
  });
});

// The 1.0.0 contract: the conversation union and the sender ACI.
const ACI = "00000000-0000-4000-8000-000000000001";

test("a group message carries `conversation: { kind: 'group', groupId }` and no top-level `groupId`", () => {
  const message = messageFromEvent(text(1_000, "synthetic"));
  expect(message?.conversation).toEqual({ kind: "group", groupId: "group-1" });
  expect(message).not.toHaveProperty("groupId");
});

test("the sender ACI comes from `sourceUuid`, beside the sender ID, for a text, an edit and a delete", () => {
  const withAci = <T extends { envelope: object }>(event: T) => ({ envelope: { ...event.envelope, sourceUuid: ACI } });
  expect(messageFromEvent(withAci(text(1_000, "synthetic")))).toMatchObject({ sender: SENDER, senderAci: ACI });
  expect(messageFromEvent(withAci(edit(2_000, 1_000, "synthetic edited")))).toMatchObject({ senderAci: ACI });
  expect(messageFromEvent(withAci(remoteDelete(3_000, 1_000)))).toMatchObject({ senderAci: ACI });
});

test("with number privacy the sender ID is the ACI, and `senderAci` is the same value", () => {
  const event = {
    envelope: { source: ACI, sourceUuid: ACI, timestamp: 1_000, dataMessage: text(1_000, "s").envelope.dataMessage },
  };
  expect(messageFromEvent(event)).toMatchObject({ sender: ACI, senderAci: ACI });
});

test("no `sourceUuid` gives no `senderAci`", () => {
  expect(messageFromEvent(text(1_000, "synthetic"))).not.toHaveProperty("senderAci");
});

test("a sent copy from the own phone has `fromOwnAccount` and no `senderAci`, even when `sourceUuid` is set", () => {
  const event = sent(3_000, { message: "synthetic", ...toGroup }) as { envelope: Record<string, unknown> };
  event.envelope.sourceUuid = ACI;
  const message = messageFromEvent(event);
  expect(message?.fromOwnAccount).toBe(true);
  expect(message).not.toHaveProperty("senderAci");
});

test("the message schema takes a group or a direct conversation, and refuses the old `groupId` form", () => {
  const base = { sender: SENDER, sentAt: 1, text: "", receivedAt: 2 };
  expect(incomingMessageSchema.safeParse({ ...base, conversation: { kind: "group", groupId: "g" } }).success).toBe(
    true,
  );
  expect(incomingMessageSchema.safeParse({ ...base, conversation: { kind: "direct", peerAci: ACI } }).success).toBe(
    true,
  );
  expect(incomingMessageSchema.safeParse({ ...base, conversation: { kind: "direct", groupId: "g" } }).success).toBe(
    false,
  );
  expect(incomingMessageSchema.safeParse({ ...base, groupId: "g" }).success).toBe(false);
});
