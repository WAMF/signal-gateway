import { z } from "zod";

/** The parts of the bridge client that `BridgeTransport` and `BridgeAdmin` share: the URL rule, the schemas and the JSON-RPC call. */

/** A single DNS label, so a public name (which has a dot) and an IP address cannot be named by mistake. */
const PRIVATE_HOST = /^[a-z][a-z0-9-]{0,61}[a-z0-9]$|^[a-z]$/;

/**
 * Refuses a bridge URL that would send the service token in the clear over a public path. The URL must use https, or
 * http on loopback or on the one named private host. Throws a fixed message with no URL in it.
 */
export function checkBridgeUrl(baseUrl: string, privateHttpHost?: string): void {
  const url = new URL(baseUrl);
  const loopback = ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
  if (privateHttpHost !== undefined && !PRIVATE_HOST.test(privateHttpHost)) {
    throw new Error("The private http host must be one host name label.");
  }
  const privateHost = privateHttpHost !== undefined && url.hostname === privateHttpHost;
  if (url.protocol !== "https:" && !(url.protocol === "http:" && (loopback || privateHost))) {
    throw new Error("The bridge URL must use https, or http on loopback or on the named private host.");
  }
}

export const rpcResponseSchema = z.object({
  result: z.unknown().optional(),
  error: z.object({ code: z.number(), message: z.string() }).optional(),
});

/**
 * `listAccounts`. `uuid` is the ACI of the account; signal-cli versions that do not give it leave it out. It is not yet confirmed
 * on a live daemon.
 */
export const accountsSchema = z.array(z.object({ number: z.string(), uuid: z.string().nullish() }));

export interface BridgeConnectionOptions {
  baseUrl: string;
  serviceToken: string;
  privateHttpHost?: string;
  fetch?: typeof fetch;
  requestTimeoutMs?: number;
}

export interface BridgeConnection {
  readonly baseUrl: string;
  readonly headers: Record<string, string>;
  readonly fetchFn: typeof fetch;
  readonly timeoutMs: number;
}

/** Checks the URL, then builds the base URL, the `Authorization` header, the fetch function and the default time limit. */
export function openBridgeConnection(options: BridgeConnectionOptions): BridgeConnection {
  checkBridgeUrl(options.baseUrl, options.privateHttpHost);
  return {
    baseUrl: options.baseUrl.replace(/\/+$/, ""),
    headers: { Authorization: `Bearer ${options.serviceToken}` },
    fetchFn: options.fetch ?? fetch,
    timeoutMs: options.requestTimeoutMs ?? 15_000,
  };
}

/** Sends one JSON-RPC call to the bridge. A redirect is an error. A failed fetch throws as `fetch` does. */
export function postRpc(
  connection: BridgeConnection,
  method: string,
  params: Record<string, unknown>,
  signal: AbortSignal,
): Promise<Response> {
  return connection.fetchFn(`${connection.baseUrl}/api/v1/rpc`, {
    method: "POST",
    headers: { ...connection.headers, "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: crypto.randomUUID(), method, params }),
    signal,
    redirect: "error",
  });
}
