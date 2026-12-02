import { existsSync } from "node:fs";
import { pathToFileURL } from "node:url";
import type { ConnectorAdapter, GatewayConfig, Logger } from "../index";

/**
 * What the cell hands to the app adapter module. The app reads its own settings from `env` (for example its backend URL
 * and the connector it serves). Secrets stay in files, as in `loadConfig`.
 */
export interface AdapterContext {
  /** The gateway configuration of this cell, from `loadConfig`. */
  config: GatewayConfig;
  /** The cell label (`CELL_ID`). */
  cellId: string;
  /** The cell folder on the volume. */
  dataDir: string;
  /** The process environment. */
  env: Record<string, string | undefined>;
  logger: Logger;
}

/**
 * The shape of an app adapter module. The image holds no app code: an app image copies its built module to the known path
 * (`/app/adapter/index.js`, or `ADAPTER_MODULE`). The module exports `createAdapter`, which returns the `ConnectorAdapter`.
 */
export interface AdapterModule {
  createAdapter(context: AdapterContext): ConnectorAdapter | Promise<ConnectorAdapter>;
}

/** Fixed message, no path: the module path can name an app. */
export class AdapterModuleError extends Error {
  override readonly name = "AdapterModuleError";
  constructor(
    readonly code: "adapter-module-missing" | "adapter-module-invalid" | "adapter-invalid",
    options?: { cause?: unknown },
  ) {
    super(`App adapter module: ${code}`, options);
  }
}

const ADAPTER_PARTS = ["state", "ingest", "sendQueue", "upload", "linkQueue"] as const;

function isAdapter(value: unknown): value is ConnectorAdapter {
  if (typeof value !== "object" || value === null) return false;
  const record = value as Record<string, unknown>;
  return (
    ADAPTER_PARTS.every((part) => typeof record[part] === "object" && record[part] !== null) &&
    typeof record.watchRefresh === "function"
  );
}

/** Imports the module at `path` and builds the adapter. Fails closed: the cell does not start without a whole adapter. */
export async function loadAdapter(path: string, context: AdapterContext): Promise<ConnectorAdapter> {
  if (!existsSync(path)) throw new AdapterModuleError("adapter-module-missing");
  let module: Partial<AdapterModule> & { default?: Partial<AdapterModule> };
  try {
    module = (await import(pathToFileURL(path).href)) as typeof module;
  } catch (cause) {
    throw new AdapterModuleError("adapter-module-invalid", { cause });
  }
  const create = module.createAdapter ?? module.default?.createAdapter;
  if (typeof create !== "function") throw new AdapterModuleError("adapter-module-invalid");
  const adapter = await create(context);
  if (!isAdapter(adapter)) throw new AdapterModuleError("adapter-invalid");
  return adapter;
}
