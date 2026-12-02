import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createLogger } from "../index";
import { type RunningCell, startCell } from "./cell";
import type { FixtureCalls } from "./fixtures/adapter";
import type { RunningBridge } from "./signalCli";

/**
 * Two cells in one process, each with a fake signal-cli bridge on its own port. Proves the entry point starts one cell from
 * env, that cells do not share a folder, a port or a health file, and that the gateway reaches the bridge only through the
 * cell's proxy. Every value is synthetic.
 */

const calls = () => ((globalThis as { __cellCalls?: FixtureCalls }).__cellCalls ??= {});

function freePort(): number {
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  const port = server.port as number;
  server.stop(true);
  return port;
}

type FakeBridge = RunningBridge & { methods: string[]; end(): void };

function fakeBridge(port: number): FakeBridge {
  const methods: string[] = [];
  let end: () => void = () => {};
  const exited = new Promise<number>((resolve) => {
    end = () => resolve(0);
  });
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port,
    idleTimeout: 0,
    fetch: async (request) => {
      const path = new URL(request.url).pathname;
      if (path === "/api/v1/check") return new Response("");
      if (path === "/api/v1/events") {
        return new Response(new ReadableStream({ start() {} }), { headers: { "content-type": "text/event-stream" } });
      }
      const body = (await request.json()) as { id: string; method: string };
      methods.push(body.method);
      return Response.json({ jsonrpc: "2.0", id: body.id, result: [] });
    },
  });
  return {
    methods,
    exited,
    end,
    stop: async () => {
      server.stop(true);
      end();
    },
  };
}

const running: RunningCell[] = [];
afterEach(async () => {
  for (const cell of running.splice(0)) await cell.stop();
});

function cellEnv(id: string, root: string) {
  const secrets = mkdtempSync(join(tmpdir(), "cell-secrets-"));
  writeFileSync(join(secrets, "credential"), "synthetic-credential");
  writeFileSync(join(secrets, "key"), "synthetic-sender-ref-key-0123456789abcdef");
  return {
    CELL_ID: id,
    CELL_DATA_DIR: join(root, "cells", id),
    CELL_BRIDGE_PORT: String(freePort()),
    CELL_PROXY_PORT: String(freePort()),
    GATEWAY_HEALTH_FILE: join(root, `${id}.healthy`),
    ADAPTER_MODULE: join(import.meta.dir, "fixtures", "adapter.ts"),
    BACKEND_URL: "https://backend.invalid",
    GATEWAY_CREDENTIAL_FILE: join(secrets, "credential"),
    SENDER_REF_KEY_FILE: join(secrets, "key"),
  };
}

async function until(check: () => boolean, ms = 3_000) {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error("timeout");
    await Bun.sleep(20);
  }
}

describe("cell entry point", () => {
  test("two cells run side by side, each with its own folder, ports, bridge and health file", async () => {
    const root = mkdtempSync(join(tmpdir(), "cells-"));
    const bridges: Record<string, FakeBridge> = {};
    const lines: string[] = [];
    for (const id of ["a", "b"]) {
      const cell = await startCell(cellEnv(id, root), {
        startBridge: (c) => (bridges[c.cellId] = fakeBridge(c.bridgePort)),
        logger: createLogger((line) => lines.push(line)),
      });
      running.push(cell);
    }
    await until(() => (calls().a?.length ?? 0) > 0 && (calls().b?.length ?? 0) > 0);
    await until(() => existsSync(join(root, "a.healthy")) && existsSync(join(root, "b.healthy")));

    for (const id of ["a", "b"]) {
      const dir = join(root, "cells", id, "signal-cli");
      expect(statSync(dir).mode & 0o777).toBe(0o700);
      // The gateway reached its own bridge, through its own proxy.
      expect(bridges[id]?.methods).toContain("listAccounts");
    }
    expect(lines.filter((line) => line.includes('"cell.started"')).length).toBe(2);
  });

  test("the proxy port refuses a caller without the cell's bridge token", async () => {
    const root = mkdtempSync(join(tmpdir(), "cells-"));
    const env = cellEnv("solo", root);
    let bridge: FakeBridge | undefined;
    running.push(await startCell(env, { startBridge: (c) => (bridge = fakeBridge(c.bridgePort)), logger: createLogger(() => {}) }));
    const answer = await fetch(`http://127.0.0.1:${env.CELL_PROXY_PORT}/api/v1/rpc`, {
      method: "POST",
      body: JSON.stringify({ jsonrpc: "2.0", id: "1", method: "listAccounts" }),
    });
    expect(answer.status).toBe(401);
    expect(bridge?.methods.length).toBeGreaterThan(0);
  });

  test("the cell ends with code 1 when signal-cli exits, and stop() stops the bridge", async () => {
    const root = mkdtempSync(join(tmpdir(), "cells-"));
    let bridge: FakeBridge | undefined;
    const cell = await startCell(cellEnv("ends", root), {
      startBridge: (c) => (bridge = fakeBridge(c.bridgePort)),
      logger: createLogger(() => {}),
    });
    bridge?.end();
    expect(await cell.ended).toBe(1);
    await cell.stop();
    await until(() => (calls().ends ?? []).includes("heartbeat:stopped"));
  });

  test("signal-cli exiting during the start ends the start, so the process can end", async () => {
    const root = mkdtempSync(join(tmpdir(), "cells-"));
    let stopped = false;
    const env = { ...cellEnv("exitsatstart", root), FIXTURE_LINK_UNREACHABLE: "true" };
    const start = startCell(env, {
      startBridge: (c) => {
        const bridge = fakeBridge(c.bridgePort);
        return { ...bridge, stop: async () => ((stopped = true), await bridge.stop()) };
      },
      // The bridge answers its check, then exits while the link check retries (the backend is unreachable).
      waitForBridge: async (_c, bridge) => {
        setTimeout(() => (bridge as FakeBridge).end(), 50);
      },
      logger: createLogger(() => {}),
    });
    // The link check sleeps LINK_CHECK_RETRY_MS (5 s) between tries, so the start ends after one retry.
    await expect(start).rejects.toThrow("bridge-exited");
    expect(stopped).toBe(true);
  }, 15_000);

  test("an abort during the start ends the start and stops the bridge", async () => {
    const root = mkdtempSync(join(tmpdir(), "cells-"));
    let stopped = false;
    const abort = new AbortController();
    const env = { ...cellEnv("abortatstart", root), FIXTURE_LINK_UNREACHABLE: "true" };
    const start = startCell(env, {
      startBridge: (c) => {
        const bridge = fakeBridge(c.bridgePort);
        return { ...bridge, stop: async () => ((stopped = true), await bridge.stop()) };
      },
      logger: createLogger(() => {}),
      signal: abort.signal,
    });
    setTimeout(() => abort.abort(), 100);
    await expect(start).rejects.toThrow("cell-start-cancelled");
    expect(stopped).toBe(true);
  }, 15_000);

  test("a missing adapter module stops the start and the bridge", async () => {
    const root = mkdtempSync(join(tmpdir(), "cells-"));
    let stopped = false;
    const env = { ...cellEnv("noadapter", root), ADAPTER_MODULE: join(root, "missing.js") };
    const start = startCell(env, {
      startBridge: (c) => {
        const bridge = fakeBridge(c.bridgePort);
        return { ...bridge, stop: async () => ((stopped = true), await bridge.stop()) };
      },
      logger: createLogger(() => {}),
    });
    await expect(start).rejects.toThrow("adapter-module-missing");
    expect(stopped).toBe(true);
  });
});
