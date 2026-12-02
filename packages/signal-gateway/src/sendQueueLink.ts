import type { IngestConversation } from "./ingestLink";

/**
 * A queued send as the gateway reads it. `text` is the only place the gateway holds message text.
 * A group send names `groupAlias`. A direct send names `peerRef` instead: the ACI
 * ref of a peer who wrote first. The gateway fails a direct send to any other ref and never starts a direct chat.
 */
export type QueuedSend = QueuedGroupSend | QueuedDirectSend;
/** A queued group send: the group by its local alias. */
export type QueuedGroupSend = QueuedSendFields & {
  /** The local group alias of the send. */
  groupAlias: string;
  /** A group send has no peer. */
  peerRef?: never;
};
/** A queued direct send: the peer by its ACI ref. */
export type QueuedDirectSend = QueuedSendFields & {
  /** The ACI ref of the peer who wrote first. */
  peerRef: string;
  /** A direct send has no group. */
  groupAlias?: never;
};

/**
 * An outbound quote: the Signal timestamp of the quoted message and the ACI ref of its author (`senderAciRef` of an
 * ingested message, or the own-account ACI ref for a post of the account). The gateway sends the quote only when it knows the
 * author from an inbound message; otherwise it sends the text with no quote.
 */
export type OutboundQuote = {
  /** The Signal timestamp of the quoted message. */
  signalTimestamp: number;
  /** The ACI ref of the author of the quoted message. */
  authorAciRef: string;
};

/** The fields of a queued send, shared by group and direct sends. */
export interface QueuedSendFields {
  /** The action ID that the app chose for the send. */
  actionId: string;
  /** When the backend accepted the send, as ISO time. */
  acceptedAt: string;
  /** The message text. */
  text: string;
  /** Set for an edit: the Signal timestamp of the message to change. */
  editTimestamp?: number;
  /** A send with a file: the facts of the file. The bytes are read after the marker write (`fetchSendFile`). */
  attachment?: {
    /** The content type in its plain form. */
    contentType: string;
    /** The declared size in bytes. */
    size: number;
    /** The declared file name. */
    fileName?: string;
  };
  /** Reply to a message in the same conversation. Not sent with an edit: an edit keeps the quote of the first send. */
  quote?: OutboundQuote;
}

/** The conversation of a queued send, in the ingest form. */
export function queuedConversation(send: QueuedSend): IngestConversation {
  return send.peerRef === undefined
    ? { kind: "group", ref: send.groupAlias }
    : { kind: "direct", ref: send.peerRef };
}

/** The file of a send, in memory only. The worker checks the bytes again and drops them after the send. */
export interface SendFile {
  /** The content type in its plain form. */
  contentType: string;
  /** The file name, when the send carries one. */
  fileName?: string;
  /** The bytes of the file. */
  bytes: Uint8Array;
}

/**
 * `unreachable`: the file could not be read in time. `refused`: the credential was refused or the row is not in `sending`.
 * `invalid`: no file, or a file that is larger than the interim limit. None of them is a send.
 */
export type SendFileRead =
  | {
      /** The file was read. */
      state: "ok";
      /** The file, in memory only. */
      file: SendFile;
    }
  | {
      /** The file was not read. */
      state: "unreachable" | "refused" | "invalid";
    };

/** A state that a send row can move to. */
export type MoveTarget = "sending" | "sent" | "failed" | "unknown";

/**
 * `unreachable`: no answer in time, so a write may have committed. `refused`: the credential was refused.
 * The others are the fixed refusal codes of the backend state machine: the write did not commit.
 */
export type MoveResult =
  | "ok"
  | "unreachable"
  | "refused"
  | "conflict"
  | "held"
  | "forbidden"
  | "edit-expired"
  | "invalid";

/** One move of a send row in the backend queue. */
export type MoveRequest = {
  /** The action ID of the send. */
  actionId: string;
  /** The state that the row leaves. */
  from: "queued" | "sending";
  /** The state that the row enters. */
  to: MoveTarget;
  /** The fixed error code, when the move records a failure. */
  errorCode?: string;
  /** The proof that nothing left for the bridge. Needed for `failed`. */
  neverDispatched?: boolean;
  /** The Signal timestamp of the sent message. With `to: "sent"` only. An edit of this message targets it. */
  sentAt?: number;
};

/** `unreachable`: no usable answer. Every caller treats it as held (fail closed). */
export type HoldRead = "held" | "clear" | "unreachable";

/** What start recovery found: whether more rows wait, and the groups that are held now. */
export type RecoveryResult =
  | {
      /** The move ran. */
      state: "ok";
      /** The number of rows moved to `unknown`. */
      moved: number;
      /** True when more rows wait for the next round. */
      more: boolean;
      /** The local aliases of the groups that are held now. */
      held: string[];
    }
  | {
      /** The backend did not answer, or refused the credential. */
      state: "unreachable" | "refused";
    };

/** What the backend did with the late record. */
export type LateRecord = "recorded" | "unreachable" | "refused";

/** The gateway's send-queue surface. Every call is outbound. The backend never calls the gateway. */
export interface SendQueueLink {
  /** Calls `onSends` with the full queue, oldest first, each time it changes. Returns a function that stops it. */
  watchQueued(onSends: (sends: QueuedSend[]) => void): () => void;
  /** Move one send row to another state. */
  moveSendState(request: MoveRequest): Promise<MoveResult>;
  /** Start recovery: queued and sending rows become `unknown`. Writes rows only. */
  recoverOnStart(): Promise<RecoveryResult>;
  /**
   * The hold read before each dispatch. `ref` is the group alias, or the peer ref of a direct send. `conversation` names the
   * thread for an app that runs direct chats; the gateway always passes it.
   */
  readHold(ref: string, conversation?: IngestConversation): Promise<HoldRead>;
  /** The file of a send, read only after the marker moved the row to `sending`. Never throws. */
  fetchSendFile(actionId: string): Promise<SendFileRead>;
  /** A `sent` or `failed` result that could not move its row. Recorded in the backend, never acted on. */
  recordLateResult(actionId: string, outcome: "sent" | "failed"): Promise<LateRecord>;
}
