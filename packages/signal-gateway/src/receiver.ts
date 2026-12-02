import { createHmac } from "node:crypto";
import type { IncomingMessage, SignalClient } from "@wamf/signal-cli-client";
import type { AttachmentHandOff, PendingFiles } from "./attachmentHandOff";
import type { GatewayConfig } from "./config";
import type { Gateway } from "./gateway";
import { type GroupMap, toGroupMap } from "./groupDirectory";
import type { IngestAttachment, IngestConversation, IngestLink, IngestRequest } from "./ingestLink";
import type { Logger } from "./logger";
import { aciRef, type PeerMap } from "./peerMap";

/** Tries for one ingest call when the backend does not answer. A retry is safe: the same event key is a duplicate. */
const INGEST_TRIES = 3;
/** Most received messages that wait for the backend. More than this are dropped, and the sequence gap marks them. */
export const MAX_WAITING = 200;

/** One message that waits for the backend. `files` holds what the hand-off needs. It is never sent to the backend as it is. */
type Waiting = { request: IngestRequest; files?: PendingFiles };

/** The options of the receive path. */
export interface ReceiverOptions {
  /** The client that gives the received messages. */
  client: Pick<SignalClient, "onMessage">;
  /** The ingest surface to the backend. */
  link: IngestLink;
  /** The gateway gate. A message goes out only when the gateway is open. */
  gateway: Pick<Gateway, "isOpen">;
  /** Signal group ID to local group alias, and back. A plain record of alias to ID also works. */
  groups: GroupMap | Record<string, string>;
  /** The logger. */
  logger: Logger;
  /** The ingest epoch of this process. Default: the start time in milliseconds, so a restart has a higher epoch. */
  epoch?: number;
  /**
   * The attachment hand-off. Without it, a message with files is written as text only, and every file entry is
   * `file-not-shown` (`attachment-failed`): no file is fetched.
   */
  handOff?: Pick<AttachmentHandOff, "run">;
  /** Time source for the hand-off window. Default `Date.now`. */
  now?: () => number;
  /** Key for the event key and the sender ref. It must be the same after a restart, so a message that the bridge sends again keeps its event key. */
  eventKeySecret: Buffer;
  /**
   * One-to-one chats. Default `false`: a one-to-one message is dropped with the fixed code
   * `direct-off`. With `true` it is written with `conversation: { kind: "direct", ref: <peer ACI ref> }`.
   */
  directMessages?: boolean;
  /**
   * The ref-to-recipient map. The receiver is its only writer: a one-to-one message from a peer marks the peer as one who
   * wrote first, and any message with a sender ACI records the author for an outbound quote.
   */
  peers?: PeerMap;
}

/** The log label of a one-to-one chat. A peer ref is never logged. */
const DIRECT_LOG_LABEL = "direct";

/**
 * The receive path: each received group message, and each one-to-one message when `directMessages` is on, goes
 * to `ConnectorAdapter.ingest` (its `IngestLink.ingest` method), in arrival order.
 * - Every message gets the next group sequence number at arrival, before any check. A message that is dropped for any
 *   reason leaves a sequence gap, so the backend marks the feed `incomplete`. It never claims a full history.
 * - It fails closed, like the send worker: when the gateway is not open, it calls nothing and drops the waiting text.
 * - The event key is a keyed digest of the group ID, the sender and the Signal timestamp. The key comes from the
 *   configuration and does not change at a restart. The same message delivered twice, also across a restart, gets the same
 *   event key, so the backend writes it once. The backend never sees the Signal group ID or the sender.
 * - The sender ref is a keyed digest of the sender with the same key: the same sender gives the same ref, and it is not a
 *   plain hash of the phone number. The ACI ref is a keyed digest of the sender's ACI with the same key and its own
 *   use name. It stays the same when number privacy changes the sender ID.
 * - The Signal profile name goes to the backend as given by the adapter, which cleans it. It is not part of the
 *   event key or the sender ref, so a sender who changes their name keeps the same ref.
 * - Files: a message with files goes through the attachment hand-off just before its ingest call, one message at
 *   a time, so the bridge file is fetched once and in order. The hand-off result goes in the same ingest call. A view-once
 *   message is never fetched. The Signal group ID stays in this memory for the `getAttachment` call and never goes to the backend.
 * - It never logs text, a sender, a profile name, a file name or a group ID.
 */
export class Receiver {
  private readonly client: Pick<SignalClient, "onMessage">;
  private readonly link: IngestLink;
  private readonly gateway: Pick<Gateway, "isOpen">;
  private readonly groups: GroupMap;
  private readonly logger: Logger;
  private readonly epoch: number;
  private readonly secret: Buffer;
  private readonly lastSeq = new Map<string, number>();
  private readonly handOff: Pick<AttachmentHandOff, "run"> | undefined;
  private readonly now: () => number;
  private readonly directMessages: boolean;
  private readonly peers: PeerMap | undefined;
  private waiting: Waiting[] = [];
  private running = false;
  private draining = false;
  private unsubscribe: (() => void) | undefined;

  constructor(options: ReceiverOptions) {
    this.client = options.client;
    this.link = options.link;
    this.gateway = options.gateway;
    this.groups = toGroupMap(options.groups);
    this.logger = options.logger;
    this.epoch = options.epoch ?? Date.now();
    this.secret = options.eventKeySecret;
    this.handOff = options.handOff;
    this.now = options.now ?? Date.now;
    this.directMessages = options.directMessages === true;
    this.peers = options.peers;
  }

  /** Start the receive path: listen for messages from the client. */
  start(): void {
    if (this.running) return;
    this.running = true;
    this.unsubscribe = this.client.onMessage((message) => this.accept(message));
  }

  /** Stop the receive path and drop the waiting text. */
  stop(): void {
    this.running = false;
    this.unsubscribe?.();
    this.waiting = [];
  }

  private accept(message: IncomingMessage): void {
    if (!this.running) return;
    if (message.conversation.kind === "direct") {
      this.acceptDirect(message, message.conversation.peerAci);
      return;
    }
    const { groupId } = message.conversation;
    const groupAlias = this.groups.aliasFor(groupId);
    if (groupAlias === undefined) {
      this.logger.log({ event: "receive.dropped", errorCode: "unknown-group", count: 1 });
      return;
    }
    // A group admin's delete. With a known admin list, a sender who is not an admin is dropped before it takes a
    // sequence number: it is no missing message. Without a list it is applied, as the Signal app does. The log line has a fixed code.
    const adminDelete = message.adminDelete === true ? this.adminValue(message, groupId) : undefined;
    if (adminDelete === null) {
      this.logger.log({ event: "receive.dropped", groupAlias, errorCode: "not-group-admin", count: 1 });
      return;
    }
    this.learnAuthor(message, false);
    const entries = message.deleteOf === undefined ? (message.attachments ?? []) : [];
    this.admit(
      message,
      { kind: "group", ref: groupAlias },
      this.eventKey(message, groupId),
      adminDelete,
      entries.length === 0
        ? undefined
        : { groupId, groupAlias, entries, viewOnce: message.viewOnce === true, acceptedAt: this.now() },
    );
  }

  /**
   * A one-to-one message. Dropped with `direct-off` unless the option is on. The peer ref is the peer's ACI ref, so the
   * thread key `dm:<peerRef>` is the same as the person's `senderAciRef`. A message from the peer marks the peer as one who
   * wrote first; a copy sent from the account's own phone does not.
   */
  private acceptDirect(message: IncomingMessage, peerAci: string): void {
    if (!this.directMessages) {
      // The log line has a fixed code and no ID.
      this.logger.log({ event: "receive.dropped", errorCode: "direct-off", count: 1 });
      return;
    }
    const peerRef = aciRef(this.secret, peerAci);
    this.learnAuthor(message, message.fromOwnAccount !== true && message.senderAci === peerAci);
    // Files of a one-to-one message are not fetched: the bridge read names a group (`getAttachment`). Each file is
    // `file-not-shown` (`attachment-failed`), so the person sees that a file was not shown.
    const files = message.deleteOf === undefined ? (message.attachments ?? []) : [];
    const attachments: IngestAttachment[] = files.map(() => ({ kind: "file-not-shown", reason: "attachment-failed" }));
    this.admit(message, { kind: "direct", ref: peerRef }, this.directEventKey(message, peerAci), undefined, undefined, attachments);
  }

  /** Records the sender ACI of an inbound message in the map. `direct`: the sender wrote first in a one-to-one chat. */
  private learnAuthor(message: IncomingMessage, direct: boolean): void {
    if (!this.peers || message.fromOwnAccount === true || message.senderAci === undefined) return;
    this.peers.learn(aciRef(this.secret, message.senderAci), message.senderAci, direct);
  }

  /** Takes the next sequence number of the conversation, builds the ingest request and queues it. */
  private admit(
    message: IncomingMessage,
    conversation: IngestConversation,
    eventKey: string,
    adminDelete: IngestRequest["adminDelete"],
    files: PendingFiles | undefined,
    attachments?: IngestAttachment[],
  ): void {
    const label = logLabel(conversation);
    // One sequence per conversation. A direct key cannot equal a group alias.
    const seqKey = conversation.kind === "group" ? conversation.ref : `dm:${conversation.ref}`;
    const groupSeq = (this.lastSeq.get(seqKey) ?? 0) + 1;
    this.lastSeq.set(seqKey, groupSeq);
    if (!this.gateway.isOpen()) {
      this.drop(label, "blocked", 1);
      return;
    }
    if (this.waiting.length >= MAX_WAITING) {
      this.drop(label, "overflow", 1);
      return;
    }
    const request: IngestRequest = {
      conversation,
      eventKey,
      epoch: this.epoch,
      groupSeq,
      signalTimestamp: message.sentAt,
      text: message.text,
      // A sent copy has no sender: the sender is the account itself, so no ref and no name leave the gateway for it.
      ...(message.fromOwnAccount === true ? { fromOwnAccount: true as const } : this.senderRefs(message)),
      ...(message.fromOwnAccount === true || message.senderName === undefined
        ? {}
        : { senderName: message.senderName }),
      ...(message.editOf === undefined ? {} : { editOf: message.editOf }),
      // A delete carries the target time only. It has no text, name or file.
      ...(message.deleteOf === undefined ? {} : { deleteOf: message.deleteOf }),
      ...(adminDelete === undefined ? {} : { adminDelete }),
      // A placeholder carries its type code only. The client already dropped its content.
      ...(message.placeholder === undefined ? {} : { placeholder: message.placeholder }),
      ...(attachments === undefined || attachments.length === 0 ? {} : { attachments }),
      // A quote: the quoted timestamp and the author's ACI ref. The quoted text never leaves the gateway.
      ...(message.quote === undefined
        ? {}
        : {
            quote: {
              signalTimestamp: message.quote.targetSentAt,
              ...(message.quote.authorAci === undefined
                ? {}
                : { authorAciRef: aciRef(this.secret, message.quote.authorAci) }),
            },
          }),
      // Mentions: the ACI ref of each mentioned account, once each. The position, name and number never leave the gateway.
      ...this.mentionRefs(message),
    };
    this.waiting.push({ request, ...(files === undefined ? {} : { files }) });
    void this.drain();
  }

  /** One call at a time, in arrival order. Never throws. */
  private async drain(): Promise<void> {
    if (this.draining) return;
    this.draining = true;
    try {
      while (this.running) {
        const next = this.waiting.shift();
        if (!next) return;
        await this.deliver(next);
      }
    } finally {
      this.draining = false;
    }
  }

  private async deliver({ request: base, files }: Waiting): Promise<void> {
    let request = base;
    if (files !== undefined) {
      // The gateway must be open before any file is fetched. The hand-off never throws: a failed file is an entry.
      if (!this.gateway.isOpen()) {
        this.dropWaiting(base);
        return;
      }
      const attachments = await this.fetchFiles(files);
      request = { ...base, attachments };
    }
    for (let attempt = 0; attempt < INGEST_TRIES; attempt++) {
      if (!this.running) return;
      if (!this.gateway.isOpen()) {
        this.dropWaiting(request);
        return;
      }
      const result = await this.link.ingest(request);
      if (result === "ok" || result === "duplicate") return;
      if (result !== "unreachable") {
        // A refused credential blocks the gateway at its next heartbeat. The other codes are final for this message.
        this.drop(logLabel(request.conversation), result, 1);
        return;
      }
    }
    this.drop(logLabel(request.conversation), "unreachable", 1);
  }

  private async fetchFiles(files: PendingFiles) {
    if (this.handOff) return await this.handOff.run(files);
    return files.entries.map((): { kind: "file-not-shown"; reason: "attachment-failed" } => ({
      kind: "file-not-shown",
      reason: "attachment-failed",
    }));
  }

  /** The gateway closed: drop this message and every waiting one, and their text. */
  private dropWaiting(current: IngestRequest): void {
    const all = [current, ...this.waiting.map((w) => w.request)];
    this.waiting = [];
    for (const label of new Set(all.map((request) => logLabel(request.conversation)))) {
      this.drop(label, "blocked", all.filter((request) => logLabel(request.conversation) === label).length);
    }
  }

  private drop(groupAlias: string, errorCode: string, count: number): void {
    this.logger.log({ event: "receive.dropped", groupAlias, errorCode, count });
  }

  /** The `adminDelete` value for ingest, or `null` for a sender who is not in a known admin list. */
  private adminValue(message: IncomingMessage, groupId: string): "admin" | "unknown" | "phone" | null {
    // A sent copy comes from the account's own device: no member can send it, so there is nothing to check.
    if (message.fromOwnAccount === true) return "phone";
    const state = this.groups.adminState?.(
      groupId,
      message.senderAlt === undefined ? [message.sender] : [message.sender, message.senderAlt],
    );
    if (state === "not-admin") return null;
    return state === "admin" ? "admin" : "unknown";
  }

  /** The parts of the event key of a message. They do not change, so a group message keeps its event key after an update. */
  private eventKey(message: IncomingMessage, groupId: string): string {
    // A sent copy has no sender in the key: the account is the same for every copy, and the use name keeps it apart.
    if (message.fromOwnAccount === true) return this.digest("event-sent", groupId, String(message.sentAt));
    return this.digest("event", groupId, message.sender, String(message.sentAt));
  }

  /** A one-to-one message: the peer ACI takes the place of the group ID. Its own use names keep it apart from a group key. */
  private directEventKey(message: IncomingMessage, peerAci: string): string {
    if (message.fromOwnAccount === true) return this.digest("event-sent-direct", peerAci, String(message.sentAt));
    return this.digest("event-direct", peerAci, message.sender, String(message.sentAt));
  }

  /** The ACI refs of the native mentions, keyed like `senderAciRef`, once each. No field when the list is empty. */
  private mentionRefs(message: IncomingMessage): { mentions?: string[] } {
    const refs = new Set((message.mentionAcis ?? []).map((aci) => aciRef(this.secret, aci)));
    return refs.size === 0 ? {} : { mentions: [...refs] };
  }

  /**
   * `senderRef` keeps its original form (a digest of `sender`), so stored refs stay valid. `senderAciRef` is a digest of the ACI
   * under its own use name, so it never equals a `senderRef`, even when `sender` is the ACI.
   */
  private senderRefs(message: IncomingMessage): { senderRef: string; senderAciRef?: string } {
    return {
      senderRef: this.digest("sender", message.sender),
      ...(message.senderAci === undefined ? {} : { senderAciRef: aciRef(this.secret, message.senderAci) }),
    };
  }

  /** HMAC-SHA256 over the parts. The first part names the use, so the two outputs never match. */
  private digest(...parts: string[]): string {
    return createHmac("sha256", this.secret).update(parts.join("\0")).digest("hex");
  }
}

/**
 * The receiver of one gateway process. The key comes from the configuration (`SENDER_REF_KEY_FILE`), so the event key
 * and the sender ref are the same after a restart. `main.ts` builds the receiver only here.
 */
export function receiverFromConfig(
  config: Pick<GatewayConfig, "senderRefKey" | "directMessages">,
  deps: Pick<ReceiverOptions, "client" | "link" | "gateway" | "logger" | "epoch" | "groups" | "handOff" | "now" | "peers">,
): Receiver {
  return new Receiver({
    ...deps,
    eventKeySecret: Buffer.from(config.senderRefKey),
    directMessages: config.directMessages,
  });
}

/** The log field of a conversation: the group alias, or a fixed label for a one-to-one chat. */
function logLabel(conversation: IngestConversation): string {
  return conversation.kind === "group" ? conversation.ref : DIRECT_LOG_LABEL;
}
