import { describe, expect, test } from "bun:test";
import {
  CellConfigError,
  DEFAULT_ADAPTER_MODULE,
  DEFAULT_BRIDGE_PORT,
  DEFAULT_DATA_DIR,
  DEFAULT_PROXY_PORT,
  gatewayEnv,
  loadCellConfig,
  MIN_MESSAGE_MAX_AGE_MS,
} from "./cellConfig";

const code = (env: Record<string, string>) => {
  try {
    loadCellConfig(env);
  } catch (error) {
    return error instanceof CellConfigError ? error.code : "other";
  }
  return "none";
};

describe("cell config", () => {
  test("the defaults run one cell: one data folder, fixed ports, the known adapter path", () => {
    const cell = loadCellConfig({});
    expect(cell.cellId).toBe("default");
    expect(cell.dataDir).toBe(DEFAULT_DATA_DIR);
    expect(cell.signalCliDir).toBe(`${DEFAULT_DATA_DIR}/signal-cli`);
    expect(cell.bridgePort).toBe(DEFAULT_BRIDGE_PORT);
    expect(cell.proxyPort).toBe(DEFAULT_PROXY_PORT);
    expect(cell.adapterModule).toBe(DEFAULT_ADAPTER_MODULE);
    expect(cell.healthFile).toBe("/tmp/signal-cell-default.healthy");
  });

  test("two cells in one container get their own folder, ports and health file from env", () => {
    const a = loadCellConfig({ CELL_ID: "a", CELL_DATA_DIR: "/data/cells/a", CELL_BRIDGE_PORT: "9001", CELL_PROXY_PORT: "9101" });
    const b = loadCellConfig({ CELL_ID: "b", CELL_DATA_DIR: "/data/cells/b/", CELL_BRIDGE_PORT: "9002", CELL_PROXY_PORT: "9102" });
    expect([a.dataDir, b.dataDir]).toEqual(["/data/cells/a", "/data/cells/b"]);
    expect([a.signalCliDir, b.signalCliDir]).toEqual(["/data/cells/a/signal-cli", "/data/cells/b/signal-cli"]);
    expect([a.bridgePort, a.proxyPort, b.bridgePort, b.proxyPort]).toEqual([9001, 9101, 9002, 9102]);
    expect(a.healthFile).not.toBe(b.healthFile);
  });

  test("bad values fail with a fixed code", () => {
    expect(code({ CELL_DATA_DIR: "data/cell" })).toBe("CELL_DATA_DIR-not-absolute");
    expect(code({ CELL_DATA_DIR: "/" })).toBe("CELL_DATA_DIR-invalid");
    expect(code({ CELL_BRIDGE_PORT: "80a" })).toBe("CELL_BRIDGE_PORT-invalid");
    expect(code({ CELL_PROXY_PORT: "70000" })).toBe("CELL_PROXY_PORT-invalid");
    expect(code({ CELL_BRIDGE_PORT: "9000", CELL_PROXY_PORT: "9000" })).toBe("CELL_PORTS-equal");
    expect(code({ CELL_ID: "../x" })).toBe("CELL_ID-invalid");
    expect(code({ MESSAGE_MAX_AGE_MS: String(MIN_MESSAGE_MAX_AGE_MS - 1) })).toBe("MESSAGE_MAX_AGE_MS-too-short");
    expect(code({ SWEEP_INTERVAL_MS: "10" })).toBe("SWEEP_INTERVAL_MS-too-short");
  });

  test("the gateway env points at this cell's proxy and keeps the peer map in the cell folder", () => {
    const cell = loadCellConfig({ CELL_DATA_DIR: "/data/cells/a", CELL_PROXY_PORT: "9101", CELL_BRIDGE_PORT: "9001" });
    const env = gatewayEnv(cell, { BRIDGE_URL: "https://elsewhere", PEER_MAP_FILE: "/tmp/x", BACKEND_URL: "u" }, "/run/t");
    expect(env.BRIDGE_URL).toBe("http://127.0.0.1:9101");
    expect(env.PEER_MAP_FILE).toBe("/data/cells/a/peer-map.json");
    expect(env.BRIDGE_TOKEN_FILE).toBe("/run/t");
    expect(env.BACKEND_URL).toBe("u");
  });
});
