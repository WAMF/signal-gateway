import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { createLogger, type GatewayConfig } from "../index";
import { AdapterModuleError, loadAdapter } from "./adapterModule";

const context = {
  config: { directMessages: false } as GatewayConfig,
  cellId: "a",
  dataDir: "/data/cells/a",
  env: {},
  logger: createLogger(() => {}),
};

const codeOf = async (path: string) => {
  try {
    await loadAdapter(path, context);
    return "none";
  } catch (error) {
    return error instanceof AdapterModuleError ? error.code : "other";
  }
};

describe("app adapter module", () => {
  test("loads `createAdapter` from the path and returns the adapter", async () => {
    const adapter = await loadAdapter(join(import.meta.dir, "fixtures", "adapter.ts"), context);
    expect(typeof adapter.watchRefresh).toBe("function");
    expect(await adapter.state.heartbeat("connected")).toBe("ok");
  });

  test("fails closed with a fixed code when the module is missing, or is not an adapter module", async () => {
    expect(await codeOf(join(import.meta.dir, "fixtures", "missing.js"))).toBe("adapter-module-missing");
    expect(await codeOf(join(import.meta.dir, "sweep.ts"))).toBe("adapter-module-invalid");
    expect(await codeOf(join(import.meta.dir, "fixtures", "notAnAdapter.ts"))).toBe("adapter-invalid");
  });
});
