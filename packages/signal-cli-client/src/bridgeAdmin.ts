import { z } from "zod";
import { MAX_ATTACHMENT_BYTES } from "./attachmentRules";
import { accountsSchema, type BridgeConnection, openBridgeConnection, postRpc, rpcResponseSchema } from "./bridgeRpc";
import { adaptAttachmentResult } from "./signalCliAdapter";

/** The options of the bridge admin. */
export interface BridgeAdminOptions {
  /** Private bridge endpoint. The same rules as the bridge transport apply. */
  baseUrl: string;
  /** Service credential. Server-side secret. */
  serviceToken: string;
  /** The one private host name that may use plain `http:`. The same rule as the bridge transport. */
  privateHttpHost?: string;
  /** The fetch implementation to use. The default is the process fetch. */
  fetch?: typeof fetch;
  /** Time limit for one short call. Default 15 s. `finishLink` has its own limit. */
  requestTimeoutMs?: number;
}

/** Fixed codes only. A bridge error text, a URL or a parameter never goes into an error. */
export type BridgeAdminErrorCode = "unreachable" | "timeout" | "refused" | "rejected" | "bad-answer" | "too-large";

/** The error of a bridge admin call. It carries one fixed code and no payload. */
export class BridgeAdminError extends Error {
  /** The error name. */
  override readonly name = "BridgeAdminError";
  constructor(
    /** The fixed code of the failure. */
    readonly code: BridgeAdminErrorCode,
  ) {
    super(`Bridge admin call failed: ${code}`);
  }
}

// Only the ID, the name and the admin IDs are kept. Zod drops every other field, so member numbers never leave this parse.
// A bad admin list is not an error: the group then has no list, and the admin check says "unknown".
const adminIdsSchema = z
  .array(z.object({ number: z.string().nullish(), uuid: z.string().nullish() }))
  .transform((admins) => admins.flatMap(({ number, uuid }) => [number, uuid]).filter((id): id is string => !!id))
  .catch([]);
const groupsSchema = z.array(
  z.object({ id: z.string().min(1), name: z.string().nullish(), admins: adminIdsSchema.optional() }),
);
const startLinkSchema = z.object({ deviceLinkUri: z.string().min(1) });

/** Same rule as the bridge proxy: a plain file name, with no path part. */
const ATTACHMENT_ID = /^[A-Za-z0-9_-][A-Za-z0-9._-]{0,127}$/;
/** A 20 MB file is about 27 MB of base64. The answer may carry a little JSON around it. */
const MAX_ANSWER_CHARS = Math.ceil((MAX_ATTACHMENT_BYTES * 4) / 3) + 4096;
/** A fetch of one file may take longer than a short call. */
const ATTACHMENT_TIMEOUT_MS = 60_000;

/** Reads an answer body as text. With a limit, an answer that is longer is cut off and refused as `too-large`. */
async function readLimited(response: Response, maxChars: number | undefined): Promise<string> {
  if (maxChars === undefined) return await response.text();
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxChars) {
    void response.body?.cancel().catch(() => {});
    throw new BridgeAdminError("too-large");
  }
  const reader = response.body?.getReader();
  if (!reader) return await response.text();
  const decoder = new TextDecoder();
  let text = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    text += decoder.decode(value, { stream: true });
    if (text.length > maxChars) {
      void reader.cancel().catch(() => {});
      throw new BridgeAdminError("too-large");
    }
  }
  return text + decoder.decode();
}

/**
 * The shape of a signal-cli link URI. Nothing else is accepted, so an error text, a number or a message cannot ride in
 * the secret field. The backend should check the same shape again.
 */
export function isLinkUri(value: string): boolean {
  return (
    /^sgnl:\/\/linkdevice\?[A-Za-z0-9%_+/=&.-]{16,512}$/.test(value) &&
    value.includes("uuid=") &&
    value.includes("pub_key=")
  );
}

/** The device name the phone shows for the bridge. */
export const LINK_DEVICE_NAME = "Gateway bridge";

/**
 * The account calls of the portal setup flow: link, unlink and read the accounts.
 * It never logs, and an error carries one fixed code. The link URI is passed in and out of its methods only.
 * `startLink` hands the URI to the caller, and `finishLink` takes it back. This class keeps neither.
 */
export class BridgeAdmin {
  private readonly connection: BridgeConnection;
  private readonly timeoutMs: number;

  constructor(options: BridgeAdminOptions) {
    this.connection = openBridgeConnection(options);
    this.timeoutMs = this.connection.timeoutMs;
  }

  /** The numbers of the linked accounts. The caller keeps them in memory only. */
  async listAccounts(): Promise<string[]> {
    const parsed = accountsSchema.safeParse(await this.rpc("listAccounts", {}, this.timeoutMs));
    if (!parsed.success) throw new BridgeAdminError("bad-answer");
    return parsed.data.map((a) => a.number);
  }

  /**
   * All groups of the account: ID, name and the admin IDs (numbers and UUIDs). The member list in the bridge answer is dropped at once.
   * `admins` is absent when the answer has no usable admin list. The caller keeps the IDs in memory only.
   */
  async listGroups(account: string): Promise<{
    /** The group ID. */
    id: string;
    /** The group name, empty when the bridge gives none. */
    name: string;
    /** The admin IDs (numbers and UUIDs), when the answer has a usable list. */
    admins?: string[];
  }[]> {
    const parsed = groupsSchema.safeParse(await this.rpc("listGroups", { account }, this.timeoutMs));
    if (!parsed.success) throw new BridgeAdminError("bad-answer");
    return parsed.data.map((g) => ({
      id: g.id,
      name: g.name ?? "",
      ...(g.admins === undefined || g.admins.length === 0 ? {} : { admins: g.admins }),
    }));
  }

  /** Starts a link. Returns the link URI. It is a secret for about 60 seconds: do not log it. */
  async startLink(): Promise<string> {
    const parsed = startLinkSchema.safeParse(await this.rpc("startLink", {}, this.timeoutMs));
    if (!parsed.success) throw new BridgeAdminError("bad-answer");
    return parsed.data.deviceLinkUri;
  }

  /** Waits until the phone has scanned the code, or until `waitMs` has passed. */
  async finishLink(deviceLinkUri: string, waitMs: number): Promise<void> {
    await this.rpc("finishLink", { deviceLinkUri, deviceName: LINK_DEVICE_NAME }, waitMs);
  }

  /** Removes this device from the account and deletes the local account data. Never deletes the account itself. */
  async unlink(account: string): Promise<void> {
    await this.rpc("unregister", { account }, this.timeoutMs);
    await this.rpc("deleteLocalAccountData", { account }, this.timeoutMs);
  }

  /**
   * Reads one received file with `getAttachment`. The bridge answers the bytes as base64 in JSON. The call names a group and the
   * bridge attachment ID. The ID is a file name in the attachments folder, so a value with a path part is refused here and again
   * by the proxy. The answer is read with a size limit, so an answer larger than a 20 MB file is cut off.
   * The caller must not call it for a view-once item. Errors carry one fixed code, never the ID, the group or the bytes.
   */
  async getAttachment(groupId: string, id: string): Promise<Uint8Array> {
    if (!ATTACHMENT_ID.test(id) || id.includes("..") || groupId === "") throw new BridgeAdminError("rejected");
    const body = await this.rpcRaw("getAttachment", { id, groupId }, ATTACHMENT_TIMEOUT_MS, MAX_ANSWER_CHARS);
    const bytes = adaptAttachmentResult(body);
    if (!bytes) throw new BridgeAdminError("bad-answer");
    return bytes;
  }

  private async rpc(method: string, params: Record<string, unknown>, timeoutMs: number): Promise<unknown> {
    return await this.rpcRaw(method, params, timeoutMs);
  }

  private async rpcRaw(
    method: string,
    params: Record<string, unknown>,
    timeoutMs: number,
    maxChars?: number,
  ): Promise<unknown> {
    let response: Response;
    try {
      response = await postRpc(this.connection, method, params, AbortSignal.timeout(timeoutMs));
    } catch (error) {
      throw new BridgeAdminError(error instanceof Error && error.name === "TimeoutError" ? "timeout" : "unreachable");
    }
    if (response.status === 401 || response.status === 403) throw new BridgeAdminError("refused");
    if (!response.ok) throw new BridgeAdminError("unreachable");
    let body: z.infer<typeof rpcResponseSchema>;
    try {
      body = rpcResponseSchema.parse(JSON.parse(await readLimited(response, maxChars)));
    } catch (error) {
      throw new BridgeAdminError(error instanceof BridgeAdminError ? error.code : "bad-answer");
    }
    if (body.error) throw new BridgeAdminError("rejected");
    return body.result;
  }
}
