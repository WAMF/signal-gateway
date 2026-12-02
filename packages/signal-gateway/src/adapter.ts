import type { AttachmentUploadLink } from "./attachmentLink";
import type { IngestLink } from "./ingestLink";
import type { LinkQueueLink } from "./linkQueueLink";
import type { SendQueueLink } from "./sendQueueLink";
import type { StateLink } from "./stateLink";

/**
 * The one interface between the generic gateway core and a project backend. A project
 * implements it once. The core imports nothing from the backend. Every call is outbound, and every result is a fixed code.
 * "May this user send?" is answered in the backend before a send enters the queue, so no part of this interface asks it.
 */
export interface ConnectorAdapter {
  /** `publishGroups` and `heartbeat`. */
  state: StateLink;
  /** `ingest`. */
  ingest: IngestLink;
  /** `watchQueued`, `moveSendState`, `recoverOnStart`, `readHold`, `fetchSendFile`, `recordLateResult`. */
  sendQueue: SendQueueLink;
  /** `upload`. */
  upload: AttachmentUploadLink;
  /** `watchWork`, `writeUri`, `completeLink`, `completeUnlink`, `linkAccepted`, `recordAccountRemoved`, `fail`, optional `accountRef` and `flushAudit`. */
  linkQueue: LinkQueueLink;
  /** `watchRefresh`: calls `onRequest` each time an admin asks to refresh the groups. Returns a function that stops it. */
  watchRefresh(onRequest: () => void): () => void;
}
