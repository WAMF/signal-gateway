import { readFileSync } from "node:fs";

/** The config of the gateway, as read from the environment. */
export interface GatewayConfig {
  /** The project backend URL, from `BACKEND_URL`. */
  backendUrl: string;
  /** The gateway's service credential. */
  credential: string;
  /** The URL of the bridge. */
  bridgeUrl: string;
  /** The service credential of the bridge. From a file, never from the command line. */
  bridgeToken: string;
  /** Key for the event key and the sender ref. It stays in the gateway and never changes between restarts. */
  senderRefKey: string;
  /**
   * The expected linked account (`BRIDGE_ACCOUNT`). Optional: without it the first link in the portal pins the account.
   * When set, it is used as before.
   */
  expectedAccount?: string;
  /** Optional single-label host that may use plain http (the bridge proxy service on the private container network). */
  bridgePrivateHttpHost?: string;
  /**
   * One-to-one chats (`DIRECT_MESSAGES`). Default `false`, so an app stays groups only. The gateway, the
   * bridge transport and the proxy filter read this one value.
   */
  directMessages: boolean;
  /**
   * The ref-to-recipient map file in the cell folder (`PEER_MAP_FILE`). Required when `directMessages` is on. Without it the
   * map of quote authors is kept in memory only.
   */
  peerMapFile?: string;
}

/** Fixed message, no value. A config error must never echo a secret or a group ID. */
export class ConfigError extends Error {
  /** The error name. */
  override readonly name = "ConfigError";
  constructor(
    /** The fixed code of the invalid value. */
    readonly code: string,
  ) {
    super(`Gateway configuration is invalid: ${code}`);
  }
}

type Env = Record<string, string | undefined>;

function required(env: Env, name: string): string {
  const value = env[name];
  if (!value) throw new ConfigError(`${name}-missing`);
  return value;
}

/** Secrets come from files, for example a Docker secret. The host secret store mounts them. Not from the command line. */
function secretFrom(env: Env, fileVar: string, read: (path: string) => string): string {
  let value: string;
  try {
    value = read(required(env, fileVar)).trim();
  } catch (error) {
    if (error instanceof ConfigError) throw error;
    throw new ConfigError(`${fileVar}-unreadable`);
  }
  if (!value) throw new ConfigError(`${fileVar}-empty`);
  return value;
}

/** A short key makes the sender ref easy to guess for a phone number, so the gateway refuses it. */
export const MIN_SENDER_REF_KEY_LENGTH = 32;

function senderRefKeyFrom(env: Env, read: (path: string) => string): string {
  const key = secretFrom(env, "SENDER_REF_KEY_FILE", read);
  if (key.length < MIN_SENDER_REF_KEY_LENGTH) throw new ConfigError("SENDER_REF_KEY_FILE-too-short");
  return key;
}

/** `true` or `false` only. A typo must not turn one-to-one chats on, or off without notice. */
function flag(env: Env, name: string): boolean {
  const value = env[name];
  if (value === undefined || value === "" || value === "false") return false;
  if (value === "true") return true;
  throw new ConfigError(`${name}-invalid`);
}

/** Read the gateway config from the environment. Throws a `ConfigError` with a fixed code when a value is not valid. */
export function loadConfig(
  env: Env = process.env,
  read: (path: string) => string = (p) => readFileSync(p, "utf8"),
): GatewayConfig {
  const directMessages = flag(env, "DIRECT_MESSAGES");
  if (directMessages && !env.PEER_MAP_FILE) throw new ConfigError("PEER_MAP_FILE-missing");
  return {
    backendUrl: required(env, "BACKEND_URL"),
    credential: secretFrom(env, "GATEWAY_CREDENTIAL_FILE", read),
    bridgeUrl: required(env, "BRIDGE_URL"),
    bridgeToken: secretFrom(env, "BRIDGE_TOKEN_FILE", read),
    senderRefKey: senderRefKeyFrom(env, read),
    ...(env.BRIDGE_ACCOUNT ? { expectedAccount: env.BRIDGE_ACCOUNT } : {}),
    ...(env.BRIDGE_PRIVATE_HTTP_HOST ? { bridgePrivateHttpHost: env.BRIDGE_PRIVATE_HTTP_HOST } : {}),
    directMessages,
    ...(env.PEER_MAP_FILE ? { peerMapFile: env.PEER_MAP_FILE } : {}),
  };
}
