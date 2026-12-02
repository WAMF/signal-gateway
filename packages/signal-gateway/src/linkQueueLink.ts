/** One open request for the gateway. It carries no URI: the gateway makes the URI and writes it. */
export interface LinkWork {
  /** The ID of the request. */
  requestId: string;
  /** The kind of the request. */
  kind: "link" | "unlink";
  /** ISO time. After it the request is dead. */
  expiresAt: string;
}

/** `refused`: the credential was refused. `conflict`: the request is gone or finished. `unreachable`: no usable answer. */
export type LinkWriteResult = "ok" | "refused" | "conflict" | "unreachable";

/** The fixed codes that `fail` may carry. The backend must accept the same list. */
export type LinkFailCode =
  | "start-failed"
  | "finish-failed"
  | "timeout"
  | "bridge-unreachable"
  | "bad-uri"
  | "unlink-failed"
  | "wrong-account";

/** The gateway's link surface. Every call is outbound. */
export interface LinkQueueLink {
  /** Calls `onWork` with the oldest open request, or `null`, each time it changes. Returns a function that stops it. */
  watchWork(onWork: (work: LinkWork | null) => void): () => void;
  /** Hands the link URI to the backend. The only place the gateway sends the URI. */
  writeUri(requestId: string, uri: string): Promise<LinkWriteResult>;
  /** `accountRef` is the keyed hash of the linked account, sent only when the gateway pins it. Never the number. */
  completeLink(requestId: string, accountRef?: string): Promise<LinkWriteResult>;
  /** Mark an unlink request as complete. */
  completeUnlink(requestId: string): Promise<LinkWriteResult>;
  /** At start: may the account on the bridge go into service? `unreachable` means no usable answer. */
  linkAccepted(): Promise<"accepted" | "rejected" | "unreachable">;
  /** The pin ref that the last `linkAccepted` answer carried. `undefined` when no account is pinned. */
  accountRef?(): string | undefined;
  /** The account check removed an account. A fixed reason only: no number, no name. */
  recordAccountRemoved(reason: "foreign" | "late"): Promise<unknown>;
  /** Sends the audit events that did not get through. Optional: a test link has none. */
  flushAudit?(): Promise<void>;
  /** A fixed code only: `LinkFailCode` is the whole list, so free text does not compile. */
  fail(requestId: string, errorCode: LinkFailCode): Promise<LinkWriteResult>;
}
