import { isAbsolute, join, normalize } from "node:path";
import { FETCH_WINDOW_MS } from "../index";

/**
 * The settings of ONE cell: one gateway and one signal-cli bridge for one Signal account.
 * Each value comes from the environment, so one image can start more than one cell. A cell needs its own data folder, its
 * own bridge port and its own proxy port. The defaults run one cell, as the image's default start does.
 */
export interface CellConfig {
  /** A short label for logs and the default health file name. Never a number or an account. */
  cellId: string;
  /** The cell folder on the volume. Keys and account data live here and nowhere else. */
  dataDir: string;
  /** The signal-cli data folder (`--config`), inside `dataDir`. */
  signalCliDir: string;
  /** The signal-cli HTTP port. It listens on loopback only and has no authentication of its own. */
  bridgePort: number;
  /** The proxy port, on loopback. The gateway calls the bridge through it, with the bridge token. */
  proxyPort: number;
  /** The app adapter module. */
  adapterModule: string;
  /** The touch file of the health probe, outside the volume. One per cell. */
  healthFile: string;
  /** The signal-cli binary. */
  signalCliBin: string;
  /** How old a message file on the gateway disk may get before the sweep deletes it. */
  messageMaxAgeMs: number;
  /** How often the sweep runs. */
  sweepIntervalMs: number;
}

export const DEFAULT_DATA_DIR = "/data/cells/default";
export const DEFAULT_BRIDGE_PORT = 8081;
export const DEFAULT_PROXY_PORT = 8080;
/** The known path of the app adapter module. An app image copies its built adapter here. */
export const DEFAULT_ADAPTER_MODULE = "/app/adapter/index.js";
const DEFAULT_SIGNAL_CLI_BIN = "/opt/signal-cli/bin/signal-cli";
const DEFAULT_MESSAGE_MAX_AGE_MS = 60 * 60 * 1000;
const DEFAULT_SWEEP_INTERVAL_MS = 10 * 60 * 1000;
/**
 * The sweep must not delete a file the gateway can still fetch: the attachment hand-off fetches a file up to
 * `FETCH_WINDOW_MS` after the message arrived.
 */
export const MIN_MESSAGE_MAX_AGE_MS = FETCH_WINDOW_MS;
const MIN_SWEEP_INTERVAL_MS = 60 * 1000;

/** Fixed message, no value: a config error must never echo a path or a secret. */
export class CellConfigError extends Error {
  override readonly name = "CellConfigError";
  constructor(readonly code: string) {
    super(`Cell configuration is invalid: ${code}`);
  }
}

type Env = Record<string, string | undefined>;

const CELL_ID = /^[a-z0-9][a-z0-9-]{0,62}$/;

/** A whole number from env, or `fallback` when unset. */
function wholeNumber(env: Env, name: string, fallback: number): number {
  const raw = env[name];
  if (raw === undefined || raw === "") return fallback;
  if (!/^[0-9]+$/.test(raw)) throw new CellConfigError(`${name}-invalid`);
  return Number(raw);
}

function port(env: Env, name: string, fallback: number): number {
  const value = wholeNumber(env, name, fallback);
  if (value < 1 || value > 65_535) throw new CellConfigError(`${name}-invalid`);
  return value;
}

function duration(env: Env, name: string, fallback: number, min: number): number {
  const value = wholeNumber(env, name, fallback);
  if (value < min) throw new CellConfigError(`${name}-too-short`);
  return value;
}

function absoluteDir(env: Env, name: string, fallback: string): string {
  const raw = env[name] || fallback;
  if (!isAbsolute(raw)) throw new CellConfigError(`${name}-not-absolute`);
  return normalize(raw).replace(/\/+$/, "") || "/";
}

export function loadCellConfig(env: Env = process.env): CellConfig {
  const cellId = env.CELL_ID || "default";
  if (!CELL_ID.test(cellId)) throw new CellConfigError("CELL_ID-invalid");
  const dataDir = absoluteDir(env, "CELL_DATA_DIR", DEFAULT_DATA_DIR);
  if (dataDir === "/") throw new CellConfigError("CELL_DATA_DIR-invalid");
  const bridgePort = port(env, "CELL_BRIDGE_PORT", DEFAULT_BRIDGE_PORT);
  const proxyPort = port(env, "CELL_PROXY_PORT", DEFAULT_PROXY_PORT);
  if (bridgePort === proxyPort) throw new CellConfigError("CELL_PORTS-equal");
  return {
    cellId,
    dataDir,
    signalCliDir: join(dataDir, "signal-cli"),
    bridgePort,
    proxyPort,
    adapterModule: env.ADAPTER_MODULE || DEFAULT_ADAPTER_MODULE,
    healthFile: env.GATEWAY_HEALTH_FILE || `/tmp/signal-cell-${cellId}.healthy`,
    signalCliBin: env.SIGNAL_CLI_BIN || DEFAULT_SIGNAL_CLI_BIN,
    messageMaxAgeMs: duration(env, "MESSAGE_MAX_AGE_MS", DEFAULT_MESSAGE_MAX_AGE_MS, MIN_MESSAGE_MAX_AGE_MS),
    sweepIntervalMs: duration(env, "SWEEP_INTERVAL_MS", DEFAULT_SWEEP_INTERVAL_MS, MIN_SWEEP_INTERVAL_MS),
  };
}

/**
 * The environment that `loadConfig` of `@wamf/signal-gateway` reads for this cell. The cell sets the values it owns, and they
 * win over the operator's: the bridge URL (this cell's proxy on loopback), the bridge token file, and the peer map file in the
 * cell folder, so the map of peer ACIs stays with the account data.
 */
export function gatewayEnv(cell: CellConfig, env: Env, bridgeTokenFile: string): Env {
  return {
    ...env,
    BRIDGE_URL: `http://127.0.0.1:${cell.proxyPort}`,
    BRIDGE_TOKEN_FILE: bridgeTokenFile,
    PEER_MAP_FILE: join(cell.dataDir, "peer-map.json"),
  };
}
