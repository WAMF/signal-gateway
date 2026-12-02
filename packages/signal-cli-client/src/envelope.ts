import { z } from "zod";
import { cleanSenderName } from "./senderName";
import { attachmentSchema, isAci, toAttachment } from "./signalCliAdapter";
import type { IncomingConversation, IncomingMessage, PlaceholderType } from "./types";

/**
 * The one place that maps signal-cli JSON fields. A live capture can still change a field name, so no other
 * file reads the envelope. Field names come from signal-cli 0.14.8 source (`JsonMessageEnvelope`, `JsonDataMessage`,
 * `JsonEditMessage`, `JsonStoryMessage`) and are not yet confirmed live.
 */
const dataMessageSchema = z
  .object({
    message: z.string().nullish(),
    groupInfo: z.object({ groupId: z.string(), type: z.string().nullish() }).nullish(),
    attachments: z.array(attachmentSchema).nullish(),
    /** A "delete for everyone" (`JsonRemoteDelete`): the Signal timestamp of the message that the sender deletes. */
    remoteDelete: z.unknown().optional(),
    /** A group admin's delete (`adminDelete`): the Signal timestamp of the message that the admin deletes. */
    adminDelete: z.unknown().optional(),
    /** The quoted message (`JsonQuote`): its timestamp and author. The quoted text and files are not read. */
    quote: z.unknown().optional(),
    /** Native mentions (`JsonMention`): only the ACI (`uuid`) of each mentioned account is read. Still a metadata field. */
    mentions: z.unknown().optional(),
    /** The peer of a message sent from the account's own phone to a person (`JsonSyncDataMessage`). */
    destinationUuid: z.string().nullish(),
  })
  .passthrough();

/** An edit: the Signal timestamp of the edited message and the new content. */
const editSchema = z.object({
  targetSentTimestamp: z.number().int().nonnegative(),
  dataMessage: dataMessageSchema,
});

const envelopeSchema = z.object({
  envelope: z.object({
    sourceNumber: z.string().nullish(),
    source: z.string().nullish(),
    /** The ACI of the sender. It becomes `senderAci`, and the other ID of an `adminDelete` sender for the group's admin list. */
    sourceUuid: z.string().nullish(),
    /** The Signal profile name. Any value: `cleanSenderName` reads only a string, and a bad name never drops the message. */
    sourceName: z.unknown().optional(),
    timestamp: z.number().int().nonnegative(),
    dataMessage: dataMessageSchema.nullish(),
    /** A received edit: the Signal timestamp of the edited message and the new content. */
    editMessage: editSchema.nullish(),
    /**
     * A message sent from the phone of the linked account. Only `sentMessage` is read. An edit
     * or a delete made on the phone is read from inside it. Every other sync content (read state, contacts) stays "not messages".
     */
    syncMessage: z.object({ sentMessage: dataMessageSchema.nullish() }).passthrough().nullish(),
    /** A story. Only a group story makes a row, and only as a placeholder. */
    storyMessage: z.object({ groupId: z.string().nullish() }).passthrough().nullish(),
  }),
});

// The envelope can arrive bare or wrapped in `params` (JSON-RPC notification). Both are accepted.
const eventSchema = z.union([envelopeSchema, z.object({ params: envelopeSchema }).transform((v) => v.params)]);

type DataMessage = z.infer<typeof dataMessageSchema>;

/** A field that is set to something: not null, not `false`, not an empty list. */
const present = (value: unknown) => value !== undefined && value !== null && value !== false && !isEmptyList(value);
const isEmptyList = (value: unknown) => Array.isArray(value) && value.length === 0;

/**
 * Data message fields that mark a type the app does not show, in order. View-once comes
 * first: its content must never show, also when it has a caption.
 */
const PLACEHOLDER_FIELDS: [PlaceholderType, string[]][] = [
  ["view-once", ["viewOnce"]],
  ["poll", ["pollCreate", "pollVote", "pollTerminate"]],
  ["contact", ["contacts"]],
  ["call", ["groupCallUpdate"]],
  ["sticker", ["sticker"]],
  ["payment", ["payment"]],
];

/** Fields that only describe a message. A data message with nothing else is not a message (for example a profile key update). */
const METADATA_FIELDS = new Set([
  "timestamp",
  "message",
  "groupInfo",
  "expiresInSeconds",
  "mentions",
  "textStyles",
  "previews",
  "quote",
  "destinationUuid",
  "destination",
  "destinationNumber",
  "storyContext",
  "attachments",
]);

/**
 * Control events change state in Signal and are not messages: they make no row. A remote delete is not here: it gives a
 * `delete` body, and so is an `adminDelete`.
 */
const CONTROL_FIELDS = ["reaction", "isExpirationUpdate", "pinMessage", "unpinMessage"];

const remoteDeleteSchema = z.object({ timestamp: z.number().int().nonnegative() });
const quoteSchema = z.object({ id: z.number().int().nonnegative(), authorUuid: z.string().nullish() });

/** The quote of a data message: the quoted timestamp and the author ACI only. A quote with no valid timestamp is not kept. */
function quoteOf(data: DataMessage): Pick<IncomingMessage, "quote"> {
  if (!present(data.quote)) return {};
  const parsed = quoteSchema.safeParse(data.quote);
  if (!parsed.success) return {};
  const { id, authorUuid } = parsed.data;
  return { quote: { targetSentAt: id, ...(authorUuid ? { authorAci: authorUuid } : {}) } };
}
const mentionSchema = z.object({ uuid: z.string().nullish() });

/**
 * The native mentions of a data message: the ACI of each mentioned account, once each, in order. A mention with no ACI is
 * left out. The position, the name and the number of a mention are never kept. No mention with an ACI gives no field.
 */
function mentionsOf(data: DataMessage): Pick<IncomingMessage, "mentionAcis"> {
  if (!Array.isArray(data.mentions)) return {};
  const acis = new Set<string>();
  for (const mention of data.mentions) {
    const parsed = mentionSchema.safeParse(mention);
    const uuid = parsed.success ? parsed.data.uuid : undefined;
    if (uuid && isAci(uuid)) acis.add(uuid);
  }
  return acis.size > 0 ? { mentionAcis: [...acis] } : {};
}
const adminDeleteSchema = z.object({ targetSentTimestamp: z.number().int().nonnegative() });

/**
 * What a group data message is: a placeholder type, `text`, or `undefined` when it is not a message. Every other field that
 * is set makes `other`, so no message is dropped without a trace.
 */
function kindOf(data: DataMessage): PlaceholderType | "text" | undefined {
  for (const [type, fields] of PLACEHOLDER_FIELDS) if (fields.some((field) => present(data[field]))) return type;
  if (CONTROL_FIELDS.some((field) => present(data[field]))) return undefined;
  if (data.message || present(data.attachments)) return "text"; // Text, or files: the gateway checks each file.
  const other = Object.entries(data).some(([field, value]) => !METADATA_FIELDS.has(field) && present(value));
  return other ? "other" : undefined;
}

const group = (groupId: string): IncomingConversation => ({ kind: "group", groupId });
const direct = (peerAci: string): IncomingConversation => ({ kind: "direct", peerAci });

/**
 * The conversation of a data message: its group, or a one-to-one chat with `peerAci`. `undefined` for a group change, and for a
 * one-to-one message with no peer ACI (no ACI gives no peer ref, so it cannot be answered).
 */
function conversationOf(data: DataMessage, peerAci: string | undefined): IncomingConversation | undefined {
  if (data.groupInfo) {
    const groupId = data.groupInfo.groupId;
    if (!groupId || data.groupInfo.type === "UPDATE") return undefined;
    return group(groupId);
  }
  return peerAci ? direct(peerAci) : undefined;
}
/** The sender IDs of a delete: no profile name, as the target time is the only content. */
const idOf = (base: { sender: string; senderAci?: string }) => ({
  sender: base.sender,
  ...(base.senderAci === undefined ? {} : { senderAci: base.senderAci }),
});

/**
 * The message of one data message: text, files or a placeholder, in a group or a one-to-one chat. `peerAci` is the other person
 * of a one-to-one chat. `undefined` for a group change, a non-message, or a one-to-one message with no peer ACI.
 */
function conversationMessage(
  data: DataMessage,
  base: { sender: string; sentAt: number; senderName?: string; senderAci?: string },
  peerAci: string | undefined,
  senderAlt?: string,
): Omit<IncomingMessage, "receivedAt"> | undefined {
  const conversation = conversationOf(data, peerAci);
  if (!conversation) return undefined;
  if (present(data.remoteDelete)) {
    // The target time is the only content: no name, no text, no file. A delete with no valid target is dropped.
    const target = remoteDeleteSchema.safeParse(data.remoteDelete);
    return target.success
      ? { conversation, ...idOf(base), sentAt: base.sentAt, text: "", deleteOf: target.data.timestamp }
      : undefined;
  }
  if (present(data.adminDelete)) {
    // A group admin's delete has no meaning in a one-to-one chat.
    if (conversation.kind !== "group") return undefined;
    // The same body as a delete for everyone, marked. The gateway checks the sender against the group's admin list when it has one.
    // The other ID of the sender only helps that check. The target time is the only content: no name, no text, no file.
    const target = adminDeleteSchema.safeParse(data.adminDelete);
    return target.success
      ? {
          conversation,
          ...idOf(base),
          sentAt: base.sentAt,
          text: "",
          deleteOf: target.data.targetSentTimestamp,
          adminDelete: true,
          ...(senderAlt === undefined ? {} : { senderAlt }),
        }
      : undefined;
  }
  const kind = kindOf(data);
  if (kind === undefined) return undefined;
  if (kind === "text") {
    const attachments = (data.attachments ?? []).map(toAttachment);
    return {
      conversation,
      ...base,
      text: data.message ?? "",
      ...(attachments.length > 0 ? { attachments, viewOnce: false } : {}),
      ...quoteOf(data),
      ...mentionsOf(data),
    };
  }
  return { conversation, ...base, text: "", placeholder: kind };
}

/**
 * One text or file message, one received edit, one remote delete or one placeholder from a parsed event, in a group or a
 * one-to-one chat, or `undefined` for anything else. A one-to-one message is returned always; the transport drops it unless the
 * `directMessages` option is on. An
 * edit carries `editOf`, the Signal timestamp of the message it changes, and its own timestamp as `sentAt`. A placeholder
 * carries its type code and an empty text. A delete carries `deleteOf`, the Signal timestamp of the message that
 * the sender deletes, and an empty text; it keeps no profile name: no poll question, contact, note or file ID is kept. Never throws,
 * and keeps no part of an event it drops.
 */
export function messageFromEvent(json: unknown): Omit<IncomingMessage, "receivedAt"> | undefined {
  const parsed = eventSchema.safeParse(json);
  if (!parsed.success) return undefined;
  const { envelope } = parsed.data;
  const sender = envelope.sourceNumber ?? envelope.source;
  if (!sender) return undefined;
  const senderName = cleanSenderName(envelope.sourceName);
  const senderAlt = envelope.sourceUuid && envelope.sourceUuid !== sender ? envelope.sourceUuid : undefined;
  const base = {
    sender,
    ...(envelope.sourceUuid ? { senderAci: envelope.sourceUuid } : {}),
    sentAt: envelope.timestamp,
    ...(senderName === undefined ? {} : { senderName }),
  };
  const edit = envelope.editMessage;
  if (edit) {
    // Signal allows an edit of text only, so an edit with no text is dropped.
    const conversation = conversationOf(edit.dataMessage, envelope.sourceUuid ?? undefined);
    const text = edit.dataMessage.message;
    if (!text || !conversation) return undefined;
    return { conversation, ...base, text, editOf: edit.targetSentTimestamp };
  }
  const data = envelope.dataMessage;
  // In a one-to-one chat the peer is the sender.
  if (data) return conversationMessage(data, base, envelope.sourceUuid ?? undefined, senderAlt);
  // A message sent from the account's own phone. The sender is the account: it has no profile name and no ACI. A copy to a
  // person is a one-to-one message with that person (`destinationUuid`); with no peer ACI it is dropped.
  const sentCopy = envelope.syncMessage?.sentMessage;
  if (sentCopy) {
    if (present(sentCopy.editMessage)) {
      // An edit made on the phone: text only, in a group, with a valid target. It has no name.
      const phoneEdit = editSchema.safeParse(sentCopy.editMessage);
      const data = phoneEdit.data?.dataMessage;
      const conversation = data && conversationOf(data, sentCopy.destinationUuid ?? undefined);
      const text = data?.message;
      if (!phoneEdit.success || !conversation || !text) return undefined;
      return {
        conversation,
        sender,
        sentAt: envelope.timestamp,
        text,
        editOf: phoneEdit.data.targetSentTimestamp,
        fromOwnAccount: true,
      };
    }
    const mapped = conversationMessage(sentCopy, { sender, sentAt: envelope.timestamp }, sentCopy.destinationUuid ?? undefined);
    return mapped && { ...mapped, fromOwnAccount: true };
  }
  const storyGroup = envelope.storyMessage?.groupId;
  if (storyGroup) return { conversation: group(storyGroup), ...base, text: "", placeholder: "other" };
  // A call offer, answer or hang-up (`callMessage`) is between two people, never a group: no row.
  return undefined;
}
