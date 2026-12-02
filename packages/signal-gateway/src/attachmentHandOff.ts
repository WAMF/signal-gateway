import {
  checkBytes,
  checkDeclared,
  type IncomingAttachment,
  MAX_ATTACHMENTS_PER_MESSAGE,
  sanitizeFileName,
} from "@wamf/signal-cli-client";
import type { AttachmentUploadLink } from "./attachmentLink";
import type { IngestAttachment } from "./ingestLink";
import type { Logger } from "./logger";

/** Reads one file from the bridge. `BridgeAdmin.getAttachment` is the real one. It throws a fixed code on any failure. */
export interface AttachmentSource {
  /** Read one file of one group by its bridge ID. */
  getAttachment(groupId: string, id: string): Promise<Uint8Array>;
}

/**
 * The bridge deletes a file 15 to 20 minutes after it arrived. A message that waited
 * longer than this for its turn is not fetched: the file may be gone, and the gateway does not retry after the sweep window.
 */
export const FETCH_WINDOW_MS = 15 * 60 * 1000;

/** The options of the attachment hand-off. */
export interface HandOffOptions {
  /** The source that reads files from the bridge. */
  source: AttachmentSource;
  /** The upload surface to the backend file store. */
  upload: AttachmentUploadLink;
  /** The logger. */
  logger: Logger;
  /** The time function. The default is the process time. */
  now?: () => number;
}

/** What the hand-off needs for one message. The Signal group ID stays here, in memory: it never goes to the backend. */
export interface PendingFiles {
  /** The Signal group ID. It stays in memory; it never goes to the backend. */
  groupId: string;
  /** The alias of the group, for log events. */
  groupAlias: string;
  /** The file entries, in message order. */
  entries: IncomingAttachment[];
  /** True when the message is a view-once message. */
  viewOnce: boolean;
  /** When the message arrived at the gateway, in milliseconds. */
  acceptedAt: number;
}

/**
 * The attachment hand-off: for each file entry of a message, in order and one at a time, the
 * gateway checks the declared size and type, calls `getAttachment`, checks the real size and the file signature, uploads the
 * bytes to backend file storage and returns an entry for the message row. Rules:
 * - A view-once message never gets a `getAttachment` call. Each of its files becomes `file-not-shown` (`view-once`).
 * - A file that is too large or of a type that is not allowed is not fetched: `file-not-shown` (`size` or `type`).
 * - A file whose signature does not match its type is not stored: `file-not-shown` (`signature`).
 * - A failed fetch or upload is `file-not-shown` (`attachment-failed`). The message text is still stored. No retry.
 * - A `file-not-shown` entry holds a fixed reason and nothing else: no file name, no type, no size.
 * - The bytes stay in memory for the call only. The gateway writes no file to disk.
 * - Log codes: `attachment.stored`, `attachment.skipped` (reason), `attachment.failed`. A count only: no file name, no type,
 *   no size, no ID.
 * The sweep on the bridge deletes the file in every case.
 */
export class AttachmentHandOff {
  private readonly source: AttachmentSource;
  private readonly upload: AttachmentUploadLink;
  private readonly logger: Logger;
  private readonly now: () => number;

  constructor(options: HandOffOptions) {
    this.source = options.source;
    this.upload = options.upload;
    this.logger = options.logger;
    this.now = options.now ?? Date.now;
  }

  /** Run the checks, fetch and upload for each file entry. Return the entries for the message row. */
  async run(pending: PendingFiles): Promise<IngestAttachment[]> {
    const out: IngestAttachment[] = [];
    for (const [position, entry] of pending.entries.entries()) {
      out.push(await this.one(pending, entry, position));
    }
    return out;
  }

  private skipped(pending: PendingFiles, reason: Extract<IngestAttachment, { kind: "file-not-shown" }>["reason"]) {
    this.logger.log({ event: "attachment.skipped", groupAlias: pending.groupAlias, errorCode: reason, count: 1 });
    return { kind: "file-not-shown", reason } as const;
  }

  private failed(pending: PendingFiles) {
    this.logger.log({ event: "attachment.failed", groupAlias: pending.groupAlias, count: 1 });
    return { kind: "file-not-shown", reason: "attachment-failed" } as const;
  }

  private async one(pending: PendingFiles, entry: IncomingAttachment, position: number): Promise<IngestAttachment> {
    if (pending.viewOnce) return this.skipped(pending, "view-once");
    if (position >= MAX_ATTACHMENTS_PER_MESSAGE) return this.skipped(pending, "limit");
    const declared = checkDeclared({ contentType: entry.contentType, size: entry.size });
    if (!declared.ok) return this.skipped(pending, declared.reason);
    if (entry.id === undefined || this.now() - pending.acceptedAt > FETCH_WINDOW_MS) return this.failed(pending);
    let bytes: Uint8Array;
    try {
      bytes = await this.source.getAttachment(pending.groupId, entry.id);
    } catch {
      return this.failed(pending);
    }
    const checked = checkBytes(declared.contentType, bytes);
    if (checked !== "ok") return this.skipped(pending, checked);
    const uploaded = await this.upload.upload(bytes, declared.contentType);
    if (uploaded === "failed") return this.failed(pending);
    this.logger.log({ event: "attachment.stored", groupAlias: pending.groupAlias, count: 1 });
    const fileName = sanitizeFileName(entry.fileName);
    return {
      kind: "stored",
      fileRef: uploaded.fileRef,
      media: declared.media,
      contentType: declared.contentType,
      size: bytes.length,
      ...(fileName === undefined ? {} : { fileName }),
      voiceNote: entry.voiceNote && declared.media === "audio",
    };
  }
}
