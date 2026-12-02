import type { PlaceholderType } from "@wamf/signal-cli-client";

/**
 * One file of a received message, as the backend ingest takes it. A stored file is already in the
 * backend's file store, and `fileRef` is the backend's own ref to it (what `AttachmentUploadLink.upload` returned). A file that is
 * not stored has a fixed reason, and no file name, type or size.
 */
export type IngestAttachment =
  | {
      /** The file is stored in the backend file store. */
      kind: "stored";
      /** The backend ref of the stored file. */
      fileRef: string;
      /** The media group of the file. */
      media: "image" | "audio" | "document";
      /** The content type in its plain form. */
      contentType: string;
      /** The size of the stored file in bytes. */
      size: number;
      /** The stored file name, when the bridge gives one. */
      fileName?: string;
      /** True when the file is a voice note. */
      voiceNote: boolean;
    }
  | {
      /** The file is not stored. The entry holds the fixed reason only. */
      kind: "file-not-shown";
      /** The fixed reason that the file is not shown. */
      reason: "size" | "type" | "signature" | "attachment-failed" | "view-once" | "limit";
    };

/**
 * Where a received message belongs, as the backend sees it. `group`: `ref` is the local group alias. `direct`: `ref` is a keyed
 * hash of the peer's ACI, never a phone number. Neither form holds a Signal ID.
 */
export type IngestConversation = {
  /** `group`: the `ref` is the local group alias. `direct`: the `ref` is a keyed hash of the peer ACI. */
  kind: "group" | "direct";
  /** The local ref of the conversation. Never a Signal ID. */
  ref: string;
};

/** A quote as the backend sees it. `authorAciRef` uses the same key and use name as `senderAciRef`. */
export type IngestQuote = {
  /** The Signal timestamp of the quoted message. */
  signalTimestamp: number;
  /** The ACI ref of the author, when Signal gives one. */
  authorAciRef?: string;
};

/**
 * One received message as the gateway writes it. `text` and the file name of an attachment are the message content. `text` is
 * empty for a message with files only. No Signal group ID, no sender ID. `senderName` is the cleaned Signal profile name, when
 * Signal gives one. It is never logged.
 */
export type IngestRequest = {
  /** The conversation that the message belongs to. */
  conversation: IngestConversation;
  /** The key of the write. The same for every try of one message, so the backend writes it once. */
  eventKey: string;
  /** The ingest epoch of the gateway process. A restart has a higher epoch. */
  epoch: number;
  /** The order of the message in its conversation, from the gateway. */
  groupSeq: number;
  /** The Signal timestamp of the message, in milliseconds since the epoch. */
  signalTimestamp: number;
  /** The message text. Empty for a message with files only. */
  text: string;
  /** A keyed hash of the sender ID (`sourceNumber ?? source`). The same input always gives the same ref, so stored refs stay valid. */
  senderRef?: string;
  /**
   * A keyed hash of the sender's ACI (`sourceUuid`), with the same key as `senderRef` and a different use name. It is stable when
   * number privacy is on, so an app links a person on this ref. Absent when Signal gives no ACI and
   * for a message from the account's own phone.
   */
  senderAciRef?: string;
  /** The cleaned Signal profile name, when Signal gives one. */
  senderName?: string;
  /** A received edit: the Signal timestamp of the message it changes. `text` is then the new text. */
  editOf?: number;
  /** A "delete for everyone": the Signal timestamp of the message it deletes. `text` is then empty. */
  deleteOf?: number;
  /**
   * A group admin's delete, with `deleteOf`. `admin`: the sender is in the group's admin list. `unknown`: the
   * bridge gave no list. `phone`: a sent copy from the phone of the linked account. A sender who is not in a known list never reaches this call.
   */
  adminDelete?: "admin" | "unknown" | "phone";
  /** A type that the app does not show: the type code only. `text` is then empty. */
  placeholder?: PlaceholderType;
  /** The file entries, in message order. Absent for a message with no file. */
  attachments?: IngestAttachment[];
  /**
   * The message this one quotes: its Signal timestamp, and the ACI ref of its author when Signal
   * gives one. An app matches it against its own posts in the same conversation. The quoted text is never sent.
   */
  quote?: IngestQuote;
  /**
   * The accounts that the message mentions natively: the ACI ref of each, with the same key and use
   * name as `senderAciRef`, once each. A mention with no ACI is left out, and the field is absent when no mention is left. The
   * position, name and number of a mention are never sent. An app matches a ref against its own account ACI ref.
   */
  mentions?: string[];
  /**
   * A message that a person sent from the phone of the linked account. It has no `senderRef`, no `senderAciRef` and
   * no `senderName`. The backend drops it when one of its own send rows has the same conversation and Signal timestamp.
   */
  fromOwnAccount?: true;
};

/** The fixed refusal codes of the backend ingest. The backend wrote nothing for each of them. */
export const INGEST_REFUSALS = [
  "invalid",
  "unknown-group",
  "hidden",
  "stopped",
  "stale-epoch",
  "conflict",
  "overflow",
] as const;
/** One fixed refusal code of the backend ingest. */
export type IngestRefusal = (typeof INGEST_REFUSALS)[number];

/**
 * `ok`: written now. `duplicate`: written before, nothing new. `unreachable`: no answer in time, so the write may have
 * committed (a retry with the same event key is safe). `refused`: the credential was refused.
 */
export type IngestResult = "ok" | "duplicate" | "unreachable" | "refused" | IngestRefusal;

/** The gateway's receive surface. The call is outbound. The backend never calls the gateway. */
export interface IngestLink {
  /** Write one received message. */
  ingest(request: IngestRequest): Promise<IngestResult>;
}
