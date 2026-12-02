import { z } from "zod";
import { SENDER_NAME_MAX_LENGTH } from "./senderName";

/** The send statuses that a send record can hold. */
export const sendStatusSchema = z.enum(["queued", "sending", "sent", "failed", "unknown"]);
/** One send status. */
export type SendStatus = z.infer<typeof sendStatusSchema>;

/** The connection states that the client reports. */
export const connectionStateSchema = z.enum(["connecting", "connected", "stale", "stopped"]);
/** One connection state. */
export type ConnectionState = z.infer<typeof connectionStateSchema>;

/** Why the client stopped. The client never restarts itself after a stop. */
export type StopReason = "unlinked" | "account-mismatch" | "refused" | "requested";

/**
 * Type codes of the group messages that the app does not show. A placeholder row
 * holds the code only, never the content. An app that stores the codes must keep the same list.
 */
export const PLACEHOLDER_TYPES = ["poll", "contact", "call", "sticker", "view-once", "payment", "other"] as const;
/** The placeholder types of a message that the app does not show. */
export const placeholderTypeSchema = z.enum(PLACEHOLDER_TYPES);
/** One placeholder type. */
export type PlaceholderType = z.infer<typeof placeholderTypeSchema>;

/**
 * One attachment entry of a received message, as the bridge reports it. Every field is a claim of the sender:
 * the gateway checks size, type and signature before it stores a file. The file name can hold personal data. It is never logged.
 */
export const incomingAttachmentSchema = z.object({
  /** The bridge attachment ID. Missing when the bridge gave none, so the file cannot be fetched. */
  id: z.string().min(1).optional(),
  /** The declared file type, when the bridge gives it. */
  contentType: z.string().optional(),
  /** The file size in bytes, when the bridge gives it. */
  size: z.number().int().nonnegative().optional(),
  /** The declared file name. It can hold personal data; it is never logged. */
  fileName: z.string().optional(),
  /** True when the file is a voice note. */
  voiceNote: z.boolean(),
  /** The image width in pixels, when the bridge gives it. */
  width: z.number().int().nonnegative().optional(),
  /** The image height in pixels, when the bridge gives it. */
  height: z.number().int().nonnegative().optional(),
});
/** One attachment entry of a received message, as the bridge reports it. */
export type IncomingAttachment = z.infer<typeof incomingAttachmentSchema>;

/**
 * Where a received message belongs: a Signal group, or a one-to-one chat with one peer. `peerAci` is the ACI (`sourceUuid`) of the
 * other person in the chat. It is stable when number privacy is on. Neither ID is ever logged or sent to the backend as it is.
 */
export const incomingConversationSchema = z.discriminatedUnion("kind", [
  z.object({
    /** The message is in a Signal group. */
    kind: z.literal("group"),
    /** The Signal group ID. */
    groupId: z.string().min(1),
  }),
  z.object({
    /** The message is in a one-to-one chat. */
    kind: z.literal("direct"),
    /** The ACI of the other person in the chat. */
    peerAci: z.string().min(1),
  }),
]);
/** Where a received message belongs: a Signal group or a one-to-one chat. */
export type IncomingConversation = z.infer<typeof incomingConversationSchema>;

/**
 * Where a send goes. A string is a Signal group ID. A direct target needs the `directMessages` option.
 * A transport refuses it otherwise.
 */
export type SendTarget = string | IncomingConversation;

/**
 * The message that a received message quotes. Only the Signal timestamp of the quoted message and
 * the ACI of its author are kept. The quoted text and files are dropped: the app finds the quoted post by its timestamp.
 */
export const incomingQuoteSchema = z.object({
  /** Signal timestamp of the quoted message. */
  targetSentAt: z.number().int().nonnegative(),
  /** ACI of the author of the quoted message, when Signal gives it. It is never logged. */
  authorAci: z.string().min(1).optional(),
});
/** The quote that a received message holds, when it quotes another message. */
export type IncomingQuote = z.infer<typeof incomingQuoteSchema>;

/** A received message, in a group or in a one-to-one chat. `text` is empty for a message with files only. */
export const incomingMessageSchema = z.object({
  /** The conversation that the message belongs to. */
  conversation: incomingConversationSchema,
  /** The sender name or number that the bridge gives. */
  sender: z.string().min(1),
  /**
   * The ACI (`sourceUuid`) of the sender, when Signal gives it. It is stable when number privacy is on, where `sender` can be a
   * number one time and a UUID another time. Absent for a message from the account's own phone. It is never logged.
   */
  senderAci: z.string().min(1).optional(),
  /**
   * The Signal profile name, cleaned by `cleanSenderName`. Absent when Signal gives none. It is never logged
   * and never put in an error.
   */
  senderName: z.string().min(1).max(SENDER_NAME_MAX_LENGTH).optional(),
  /** Signal timestamp in milliseconds since the epoch. */
  sentAt: z.number().int().nonnegative(),
  /** The message text. Empty for a message with files only. */
  text: z.string(),
  /**
   * Set for a received edit: the Signal timestamp of the message that the sender changed. `sentAt` is then the
   * time of the edit and `text` is the new text.
   */
  editOf: z.number().int().nonnegative().optional(),
  /**
   * Set for a "delete for everyone": the Signal timestamp of the message that the sender deletes.
   * `sentAt` is then the time of the delete, `text` is empty and there is no profile name, no file and no placeholder.
   */
  deleteOf: z.number().int().nonnegative().optional(),
  /**
   * True for a group admin's delete (`adminDelete`), with `deleteOf`. The message of any sender is the target, so
   * the gateway checks the sender against the group's admin list when it has one.
   */
  adminDelete: z.literal(true).optional(),
  /** The other ID of the sender of an `adminDelete`, for the admin check only. It is never sent on, stored or logged. */
  senderAlt: z.string().min(1).optional(),
  /** Set for a type that the app does not show. `text` is then empty and no content of the item is kept. */
  placeholder: placeholderTypeSchema.optional(),
  /** Attachment entries, in message order. Absent for a message with no file. */
  attachments: z.array(incomingAttachmentSchema).optional(),
  /** True for a view-once message. The gateway never fetches a file of such a message. */
  viewOnce: z.boolean().optional(),
  /**
   * True for a message that a person sent from the phone of the linked account itself (`syncMessage.sentMessage`).
   * The sender is the account, so the message has no `senderName` and no `senderAci`, and the gateway makes
   * no sender ref for it.
   */
  fromOwnAccount: z.boolean().optional(),
  /** Set when the message quotes another message. */
  quote: incomingQuoteSchema.optional(),
  /**
   * The ACI of each account that the message mentions natively, once each. Absent when there is no mention with an ACI.
   * The position, name and number of a mention are not kept. It is never logged.
   */
  mentionAcis: z.array(z.string().min(1)).min(1).optional(),
  /** Set by the client when the message arrives, in milliseconds since the epoch. */
  receivedAt: z.number().int().nonnegative(),
});
/** A received message, in a group or in a one-to-one chat. */
export type IncomingMessage = z.infer<typeof incomingMessageSchema>;

/** Send record. It never holds the message text. */
export interface SendRecord {
  /** The action ID that the app chose for the send. */
  actionId: string;
  /** The Signal group ID. Empty for a direct send: `peerAci` is then set. */
  groupId: string;
  /** The ACI of the peer of a direct send. Absent for a group send. In memory only, never logged. */
  peerAci?: string;
  /** The current status. */
  status: SendStatus;
  /** Signal timestamp of the sent message, when known. */
  sentAt?: number;
  /** When the record changed last, in milliseconds since the epoch. */
  updatedAt: number;
}

/** The result of a send. */
export interface SendResult {
  /** The Signal timestamp of the sent message. */
  sentAt: number;
}

/**
 * Thrown by a transport only when the send definitely did not happen (the bridge refused it before any send).
 * The client sets the status to `failed`. When in doubt, a transport throws `SendUnknownError`.
 */
export class SendRejectedError extends Error {
  /** The error name. */
  override readonly name = "SendRejectedError";
}

/**
 * Thrown by a transport when the request left but no answer came back (timeout, lost connection).
 * The message may or may not be sent. The client sets the status to `unknown` and never resends.
 */
export class SendUnknownError extends Error {
  /** The error name. */
  override readonly name = "SendUnknownError";
}

/** Thrown by a transport when the bridge refuses the service credential (401 or 403). The client stops. */
export class RefusedError extends Error {
  /** The error name. */
  override readonly name = "RefusedError";
}

/** Thrown by `SignalClient.send` when an action ID is reused with a different group or text. */
export class ActionIdConflictError extends Error {
  /** The error name. */
  override readonly name = "ActionIdConflictError";
}

/** Thrown by a transport when the bridge shows the account is unlinked. */
export class UnlinkedError extends Error {
  /** The error name. */
  override readonly name = "UnlinkedError";
}

/** The events that a transport reports to the client. */
export interface TransportEvents {
  /** A message arrived. */
  onMessage(message: Omit<IncomingMessage, "receivedAt">): void;
  /** The event stream broke. The client reconnects. */
  onDisconnect(): void;
  /** The bridge reports the account is no longer linked. The client stops. */
  onUnlinked(): void;
}

/** The options of one send. */
export interface TransportSendOptions {
  /** Make the send an edit of the message with this Signal timestamp. */
  editTimestamp?: number;
  /** The files to attach, as `data:` URIs. */
  attachments?: readonly string[];
  /** Quote a message in the same conversation: its Signal timestamp and the ACI of its author. */
  quote?: OutgoingQuote;
}

/** An outbound quote. Signal shows the quoted message above the reply. */
export interface OutgoingQuote {
  /** The Signal timestamp of the quoted message. */
  targetSentAt: number;
  /** The ACI of the author of the quoted message. */
  authorAci: string;
}

/** The one interface the bridge client and the fake transport both implement. */
export interface SignalTransport {
  /** Open the event stream. Resolves with the account number the bridge is linked to. */
  connect(events: TransportEvents): Promise<{
    /** The account number that the bridge is linked to. */
    account: string;
    /** The account ACI, when the bridge gives it. */
    accountAci?: string;
  }>;
  /**
   * `editTimestamp` makes the send an edit of the message with that Signal timestamp. `attachments` are `data:`
   * URIs only. A transport never takes a file path. A string target is a group ID. A direct target is refused unless the
   * transport has the `directMessages` option on.
   */
  send(target: SendTarget, text: string, options?: TransportSendOptions): Promise<SendResult>;
  /** Close the event stream. */
  close(): Promise<void>;
}

/** The clock that the client uses for time and timers. */
export interface Clock {
  /** The current time, in milliseconds since the epoch. */
  now(): number;
  /** Schedule `fn` after `ms`. Returns a function that cancels it. */
  setTimeout(fn: () => void, ms: number): () => void;
}

/** The clock that uses the process time and timers. */
export const systemClock: Clock = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => {
    const handle = setTimeout(fn, ms);
    handle.unref?.(); // A pending purge must not keep the process alive.
    return () => clearTimeout(handle);
  },
};
