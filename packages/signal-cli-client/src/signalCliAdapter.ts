import { z } from "zod";
import type { IncomingAttachment, IncomingConversation, OutgoingQuote } from "./types";

/**
 * The one place that knows the field names of signal-cli 0.14.8 JSON. The names come from the source at tag
 * v0.14.8 and are not yet confirmed on a live daemon. If a live capture shows other names, only this file changes.
 */

export const attachmentSchema = z.object({
  id: z.string().nullish(),
  contentType: z.string().nullish(),
  filename: z.string().nullish(),
  size: z.number().int().nonnegative().nullish(),
  isVoiceNote: z.boolean().nullish(),
  width: z.number().int().nonnegative().nullish(),
  height: z.number().int().nonnegative().nullish(),
});

/** Fields of one attachment entry that the library keeps. Zod drops every other field, so nothing else leaves this parse. */
export function toAttachment(entry: z.infer<typeof attachmentSchema>): IncomingAttachment {
  return {
    ...(entry.id ? { id: entry.id } : {}),
    ...(entry.contentType ? { contentType: entry.contentType } : {}),
    ...(entry.size === null || entry.size === undefined ? {} : { size: entry.size }),
    ...(entry.filename ? { fileName: entry.filename } : {}),
    voiceNote: entry.isVoiceNote === true,
    ...(entry.width ? { width: entry.width } : {}),
    ...(entry.height ? { height: entry.height } : {}),
  };
}

/** The answer of `getAttachment`: the file as base64 in `data`. */
const getAttachmentResultSchema = z.object({ data: z.string().min(1) });

const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;

/** The bytes of a `getAttachment` answer, or `undefined` for any other shape. The base64 is checked before it is decoded. */
export function adaptAttachmentResult(result: unknown): Uint8Array | undefined {
  const parsed = getAttachmentResultSchema.safeParse(result);
  if (!parsed.success || parsed.data.data.length % 4 !== 0 || !BASE64.test(parsed.data.data)) return undefined;
  return new Uint8Array(Buffer.from(parsed.data.data, "base64"));
}

/** True for a `data:` URI. The only form of attachment that a send may carry. */
export function isDataUri(value: string): boolean {
  return value.startsWith("data:");
}

/**
 * One file as the `data:` URI that `signal-cli` takes in `send` `attachments`. The file name is cut to the characters
 * `A-Z a-z 0-9 . _ -`, so it cannot end the URI part or add one. The name is never logged.
 */
export function toDataUri(contentType: string, bytes: Uint8Array, fileName: string | undefined): string {
  const safe = (fileName ?? "").replace(/[^A-Za-z0-9._-]/g, "_");
  const name = safe === "" ? "" : `;filename=${safe}`;
  return `data:${contentType}${name};base64,${Buffer.from(bytes).toString("base64")}`;
}

/**
 * The params of the JSON-RPC `send` call. The one place that knows the field names `groupId`, `recipient`, `attachments` and the
 * quote fields. A group target sends to the group. A direct target sends to one peer by ACI, never by phone number.
 */
export function toSendParams(
  target: IncomingConversation,
  text: string,
  account: string | undefined,
  attachments: readonly string[] | undefined,
  editTimestamp?: number,
  quote?: OutgoingQuote,
): Record<string, unknown> {
  return {
    ...(target.kind === "group" ? { groupId: target.groupId } : { recipient: [target.peerAci] }),
    message: text,
    account,
    // The one place that names the signal-cli edit parameter.
    ...(editTimestamp === undefined ? {} : { editTimestamp }),
    ...(attachments !== undefined && attachments.length > 0 ? { attachments: [...attachments] } : {}),
    // signal-cli `send --quote-timestamp --quote-author`. The quoted text is not sent: Signal shows it from the timestamp.
    ...(quote === undefined ? {} : { quoteTimestamp: quote.targetSentAt, quoteAuthor: quote.authorAci }),
  };
}

/** A canonical ACI (a UUID). A direct send names a peer only by ACI, never by phone number or user name. */
const ACI = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** True when the value is an ACI, the UUID of a Signal account. */
export function isAci(value: string): boolean {
  return ACI.test(value);
}

/**
 * The only `send` param keys the proxy forwards: the keys that `toSendParams` writes. signal-cli reads more keys than these: plural
 * forms (`recipients`, `usernames`), dashed forms (`group-id`), `username` and `noteToSelf`, and it sends to every target it reads.
 * So the rule is an allow-list, not a deny-list: a key that is not here, now or in a later signal-cli, is refused.
 */
const SEND_PARAM_KEYS: ReadonlySet<string> = new Set([
  "groupId",
  "recipient",
  "message",
  "account",
  "editTimestamp",
  "attachments",
  "quoteTimestamp",
  "quoteAuthor",
]);

/** At most one attachment per send. The bridge proxy allows no more. */
const MAX_PROXY_ATTACHMENTS = 1;

const isFiniteNumber = (value: unknown): boolean => typeof value === "number" && Number.isFinite(value);

/**
 * The values of the optional `send` keys, as `toSendParams` writes them. signal-cli 0.14.8 also takes a local file path or a URI
 * as an attachment, so an attachment that is not a `data:` URI could send a file from the cell disk. It is refused.
 */
function proxySendValuesAllowed(record: Record<string, unknown>): boolean {
  const { account, attachments, editTimestamp, quoteTimestamp, quoteAuthor } = record;
  if (account !== undefined && typeof account !== "string") return false;
  if (attachments !== undefined) {
    if (!Array.isArray(attachments) || attachments.length > MAX_PROXY_ATTACHMENTS) return false;
    if (!attachments.every((item) => typeof item === "string" && isDataUri(item))) return false;
  }
  if (editTimestamp !== undefined && !isFiniteNumber(editTimestamp)) return false;
  if (quoteTimestamp !== undefined && !isFiniteNumber(quoteTimestamp)) return false;
  if (quoteAuthor !== undefined && !(typeof quoteAuthor === "string" && isAci(quoteAuthor))) return false;
  return true;
}

/**
 * The send rule of the bridge proxy: the proxy reads the same `directMessages` flag as the gateway.
 * A `send` passes only when each key is one that `toSendParams` writes (see `SEND_PARAM_KEYS`) and each value has the form that
 * `toSendParams` writes (see `proxySendValuesAllowed`): `account` a string, `attachments` at most one `data:` URI, `editTimestamp`
 * and `quoteTimestamp` finite numbers, and `quoteAuthor` an ACI. Then a `send` with `groupId` and no `recipient` passes. A `send` with `recipient` passes only with `directMessages` on, and only
 * for exactly one ACI and no group. Every other `send` shape is refused. The proxy calls this for each `send` before it forwards it.
 */
export function proxyAllowsSend(params: unknown, options: { directMessages: boolean }): boolean {
  if (typeof params !== "object" || params === null || Array.isArray(params)) return false;
  const record = params as Record<string, unknown>;
  if (!Object.keys(record).every((key) => SEND_PARAM_KEYS.has(key))) return false;
  if (!proxySendValuesAllowed(record)) return false;
  const { groupId, recipient } = record;
  if (recipient === undefined) return typeof groupId === "string" && groupId !== "";
  if (!options.directMessages || groupId !== undefined) return false;
  return Array.isArray(recipient) && recipient.length === 1 && typeof recipient[0] === "string" && isAci(recipient[0]);
}
