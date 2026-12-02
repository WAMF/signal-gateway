import { createHash, timingSafeEqual } from "node:crypto";
import { isLinkUri, LINK_DEVICE_NAME, proxyAllowsSend } from "@wamf/signal-cli-client";

/**
 * The bridge proxy of one cell. signal-cli's HTTP server has no authentication, so it listens on loopback only and every call
 * goes through this proxy. The proxy:
 * - refuses a call without the cell's bridge token (`Authorization: Bearer ...`), with 401;
 * - forwards only the JSON-RPC methods the gateway uses, and the event stream; another path is 404;
 * - checks the parameters of each method with its rule in `PARAM_RULES`. A method with no rule is refused;
 * - applies the send rule through `proxyAllowsSend`, with the same `directMessages` flag as the gateway;
 * - limits the request body, so a large body cannot fill memory.
 * It never logs a body, a token, a number or a group ID.
 */

/** A 20 MB file is about 27 MB as a `data:` URI, so a send with files fits under 32 MiB. */
const MAX_BODY_BYTES = 32 * 1024 * 1024;

/** Same rule as `BridgeAdmin.getAttachment`: a plain file name, with no path part. */
const ATTACHMENT_ID = /^[A-Za-z0-9_-][A-Za-z0-9._-]{0,127}$/;

export interface ProxyOptions {
  /** The signal-cli HTTP endpoint on loopback, for example `http://127.0.0.1:8081`. */
  upstream: string;
  /** The cell's bridge token. */
  token: string;
  /** `DIRECT_MESSAGES` of the cell. */
  directMessages: boolean;
  maxBodyBytes?: number;
  fetch?: typeof fetch;
}

const digest = (value: string) => createHash("sha256").update(value).digest();

function tokenMatches(header: string | null, expected: Buffer): boolean {
  if (header === null || !header.startsWith("Bearer ")) return false;
  return timingSafeEqual(digest(header.slice("Bearer ".length)), expected);
}

const refuse = (status: number, code: string) =>
  new Response(JSON.stringify({ error: code }), { status, headers: { "Content-Type": "application/json" } });

/** A JSON-RPC error answer with HTTP 200, as signal-cli gives one. The gateway reads it as a definite rejection. */
const rpcRefusal = (id: unknown) =>
  new Response(
    JSON.stringify({ jsonrpc: "2.0", id: id ?? null, error: { code: -32602, message: "Refused by the bridge proxy." } }),
    { status: 200, headers: { "Content-Type": "application/json" } },
  );

async function readLimited(request: Request, maxBytes: number): Promise<string | undefined> {
  const declared = request.headers.get("content-length");
  if (declared !== null && Number(declared) > maxBytes) return undefined;
  if (!request.body) return "";
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > maxBytes) {
      await reader.cancel().catch(() => {});
      return undefined;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** Only the content type goes back. signal-cli sends no header the gateway needs. */
function passBack(upstream: Response): Response {
  const headers = new Headers();
  const type = upstream.headers.get("content-type");
  if (type !== null) headers.set("Content-Type", type);
  return new Response(upstream.body, { status: upstream.status, headers });
}

type RpcCall = { id?: unknown; method?: unknown; params?: unknown };

/** Parses one JSON-RPC call. `undefined` when the body is not one JSON object. */
function parseCall(body: string): RpcCall | undefined {
  try {
    const call = JSON.parse(body) as unknown;
    return typeof call === "object" && call !== null && !Array.isArray(call) ? (call as RpcCall) : undefined;
  } catch {
    return undefined;
  }
}

type Params = Record<string, unknown>;

/** The params as a plain object. An absent `params` is an empty object. `undefined` for any other value. */
function paramsRecord(params: unknown): Params | undefined {
  if (params === undefined) return {};
  return typeof params === "object" && params !== null && !Array.isArray(params) ? (params as Params) : undefined;
}

/** True when `params` has only the given keys. */
const onlyKeys = (params: Params, ...keys: string[]) => Object.keys(params).every((key) => keys.includes(key));

const nonEmptyString = (value: unknown): value is string => typeof value === "string" && value !== "";

/** An account-only call: exactly `{ account }`, a non-empty string. So `deleteAccount` and `ignoreRegistered` are refused. */
const accountOnly = (params: Params) => onlyKeys(params, "account") && nonEmptyString(params.account);

/**
 * The parameter rule of each JSON-RPC method that `BridgeTransport` and `BridgeAdmin` call.
 * Each rule allows the params that the gateway sends and nothing more. A method with no rule
 * here is refused, so a new method needs a rule before the proxy forwards it.
 */
const PARAM_RULES: Readonly<Record<string, (params: Params, directMessages: boolean) => boolean>> = {
  listAccounts: (params) => onlyKeys(params),
  listGroups: accountOnly,
  send: (params, directMessages) => proxyAllowsSend(params, { directMessages }),
  startLink: (params) => onlyKeys(params),
  finishLink: (params) =>
    onlyKeys(params, "deviceLinkUri", "deviceName") &&
    params.deviceName === LINK_DEVICE_NAME &&
    typeof params.deviceLinkUri === "string" &&
    isLinkUri(params.deviceLinkUri),
  unregister: accountOnly,
  deleteLocalAccountData: accountOnly,
  getAttachment: (params) =>
    onlyKeys(params, "id", "groupId") &&
    nonEmptyString(params.groupId) &&
    typeof params.id === "string" &&
    ATTACHMENT_ID.test(params.id) &&
    !params.id.includes(".."),
};

/** True when the proxy may forward the call: a method with a rule, and params that the rule allows. */
function callAllowed(call: RpcCall, directMessages: boolean): boolean {
  if (typeof call.method !== "string" || !Object.hasOwn(PARAM_RULES, call.method)) return false;
  const rule = PARAM_RULES[call.method];
  const params = paramsRecord(call.params);
  return rule !== undefined && params !== undefined && rule(params, directMessages);
}

export function createProxyHandler(options: ProxyOptions): (request: Request) => Promise<Response> {
  if (options.token.length === 0) throw new Error("The bridge token is empty.");
  const expected = digest(options.token);
  const upstream = options.upstream.replace(/\/+$/, "");
  const maxBodyBytes = options.maxBodyBytes ?? MAX_BODY_BYTES;
  const fetchFn = options.fetch ?? fetch;

  const forward = async (path: string, init: RequestInit) => {
    try {
      return passBack(await fetchFn(`${upstream}${path}`, { ...init, redirect: "error" }));
    } catch {
      return refuse(502, "bridge-unreachable");
    }
  };

  const rpc = async (request: Request) => {
    if (request.method !== "POST") return refuse(405, "method-not-allowed");
    const body = await readLimited(request, maxBodyBytes);
    if (body === undefined) return refuse(413, "too-large");
    const call = parseCall(body);
    if (call === undefined) return refuse(400, "bad-request");
    if (!callAllowed(call, options.directMessages)) return rpcRefusal(call.id);
    return forward("/api/v1/rpc", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body,
      signal: request.signal,
    });
  };

  return async (request) => {
    if (!tokenMatches(request.headers.get("authorization"), expected)) return refuse(401, "unauthorized");
    const path = new URL(request.url).pathname;
    if (path === "/api/v1/events" && request.method === "GET") {
      return forward("/api/v1/events", { headers: { Accept: "text/event-stream" }, signal: request.signal });
    }
    if (path === "/api/v1/rpc") return rpc(request);
    return refuse(404, "not-found");
  };
}

export interface RunningProxy {
  port: number;
  stop(): Promise<void>;
}

/** Starts the proxy on loopback. A long event stream has no idle limit. */
export function startProxy(options: ProxyOptions & { port: number }): RunningProxy {
  const handler = createProxyHandler(options);
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: options.port,
    idleTimeout: 0,
    maxRequestBodySize: (options.maxBodyBytes ?? MAX_BODY_BYTES) + 1024,
    fetch: handler,
  });
  return {
    port: server.port ?? options.port,
    stop: () => server.stop(true),
  };
}
