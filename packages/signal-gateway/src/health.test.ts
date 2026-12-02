import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SignalClient } from "@wamf/signal-cli-client";
import { FakeTransport } from "@wamf/signal-cli-client/fake";
import { ManualClock } from "@wamf/signal-cli-client/testing";
import { Gateway } from "./gateway";
import { HEALTH_MAX_AGE_MS, healthFile, isHealthy, markHealthy } from "./health";
import { createLogger } from "./logger";
import type { LinkResult, StateLink } from "./stateLink";
import { fixedGroups } from "./testGroups";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "gw-health-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("health file probe", () => {
  test("no file is unhealthy", () => {
    expect(isHealthy(join(dir, "none"))).toBe(false);
  });

  test("a fresh file is healthy and an old file is not", () => {
    const path = join(dir, "h");
    markHealthy(path);
    expect(isHealthy(path)).toBe(true);
    const old = new Date(Date.now() - HEALTH_MAX_AGE_MS - 5000);
    utimesSync(path, old, old);
    expect(isHealthy(path)).toBe(false);
  });

  test("an unwritable path does not throw", () => {
    expect(() => markHealthy(join(dir, "missing", "h"))).not.toThrow();
  });

  test("the path comes from the environment", () => {
    expect(healthFile({ GATEWAY_HEALTH_FILE: "/x" })).toBe("/x");
    expect(healthFile({})).toBe("/tmp/gateway-healthy");
  });

  test("the file holds no data", async () => {
    const path = join(dir, "h");
    markHealthy(path);
    expect((await Bun.file(path).text()).length).toBe(0);
  });
});

describe("gateway onRound", () => {
  test("is called with true when the backend takes the heartbeat and false when it does not", async () => {
    let answer: LinkResult = "ok";
    const link: StateLink = { publishGroups: async () => answer, heartbeat: async () => answer };
    const clock = new ManualClock();
    const rounds: boolean[] = [];
    const gateway = new Gateway({
      client: new SignalClient({
        transport: new FakeTransport("+10000000000"),
        expectedAccount: "+10000000000",
        clock,
      }),
      state: link,
      groups: fixedGroups("test-group"),
      logger: createLogger(() => {}),
      clock,
      onRound: (ok) => rounds.push(ok),
    });
    await gateway.start();
    answer = "unreachable";
    await gateway.tick();
    await gateway.stop();
    expect(rounds[0]).toBe(true);
    expect(rounds.at(-1)).toBe(false);
  });
});
