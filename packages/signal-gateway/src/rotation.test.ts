import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SignalClient } from "@wamf/signal-cli-client";
import { FakeTransport } from "@wamf/signal-cli-client/fake";
import { ManualClock } from "@wamf/signal-cli-client/testing";
import { loadConfig } from "./config";
import { Gateway } from "./gateway";
import { createLogger } from "./logger";
import { checkSecretFile, commitRotation, prepareRotation, RotationError, sha256Hex } from "./rotation";
import type { LinkResult, StateLink } from "./stateLink";
import { fixedGroups } from "./testGroups";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "gw-rotation-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const live = (name: string) => join(dir, name);

describe("secret rotation steps", () => {
  test("prepare writes <name>.next with mode 0400 and returns the digest, not the secret", () => {
    const digest = prepareRotation(dir, "gateway_credential", () => "new-secret-value");
    expect(digest).toBe(sha256Hex("new-secret-value"));
    expect(digest).not.toContain("new-secret-value");
    expect(readFileSync(`${live("gateway_credential")}.next`, "utf8")).toBe("new-secret-value");
    expect(statSync(`${live("gateway_credential")}.next`).mode & 0o777).toBe(0o400);
  });

  test("a second prepare is refused while one is open", () => {
    prepareRotation(dir, "bridge_token");
    expect(() => prepareRotation(dir, "bridge_token")).toThrow(RotationError);
  });

  test("an unknown name is refused", () => {
    expect(() => prepareRotation(dir, "../etc/passwd" as never)).toThrow("unknown-secret");
  });

  test("commit with nothing prepared is refused", () => {
    expect(() => commitRotation(dir, "gateway_credential")).toThrow("nothing-prepared");
  });

  test("checkSecretFile flags a missing, empty and group-readable file", () => {
    expect(checkSecretFile(live("none"))).toEqual(["missing"]);
    writeFileSync(live("a"), "", { mode: 0o400 });
    expect(checkSecretFile(live("a"))).toEqual(["empty"]);
    writeFileSync(live("b"), "x");
    chmodSync(live("b"), 0o644);
    expect(checkSecretFile(live("b"))).toEqual(["group-or-other-access"]);
    writeFileSync(live("c"), "x");
    chmodSync(live("c"), 0o400);
    expect(checkSecretFile(live("c"))).toEqual([]);
  });
});

describe("rotation drill (synthetic): rotate the backend credential and restart", () => {
  const OLD = "synthetic-old-credential";
  const MARKER_GROUP = "synthetic-group-id";

  /** A fake backend that holds one digest, like the real deployment. */
  function fakeBackend() {
    const state = { digest: sha256Hex(OLD), calls: 0 };
    const linkFor = (credential: string): StateLink => {
      const answer = (): LinkResult => {
        state.calls++;
        return sha256Hex(credential) === state.digest ? "ok" : "refused";
      };
      return { publishGroups: async () => answer(), heartbeat: async () => answer() };
    };
    return { state, linkFor };
  }

  function bootGateway(link: StateLink, lines: string[]) {
    const clock = new ManualClock();
    return new Gateway({
      client: new SignalClient({
        transport: new FakeTransport("+10000000000"),
        expectedAccount: "+10000000000",
        clock,
      }),
      state: link,
      groups: fixedGroups("test-group"),
      logger: createLogger((l) => lines.push(l)),
      clock,
    });
  }

  test("old credential works, rotation blocks the old one, the new file brings the gateway back, nothing leaks", async () => {
    writeFileSync(live("gateway_credential"), OLD, { mode: 0o400 });
    writeFileSync(live("bridge_token"), "synthetic-token", { mode: 0o400 });
    writeFileSync(live("sender_ref_key"), "synthetic-sender-ref-key-synthetic-sender-ref-key", { mode: 0o400 });
    const env = {
      BACKEND_URL: "https://backend.invalid",
      BRIDGE_URL: "http://proxy:8080",
      BRIDGE_ACCOUNT: "+10000000000",
      GATEWAY_CREDENTIAL_FILE: live("gateway_credential"),
      BRIDGE_TOKEN_FILE: live("bridge_token"),
      SENDER_REF_KEY_FILE: live("sender_ref_key"),
    };
    const lines: string[] = [];
    const backend = fakeBackend();

    // Before: the gateway opens with the old credential.
    const before = bootGateway(backend.linkFor(loadConfig(env).credential), lines);
    await before.start();
    expect(before.isOpen()).toBe(true);
    await before.stop();

    // Step 1: prepare. The live file is unchanged.
    const digest = prepareRotation(dir, "gateway_credential");
    expect(readFileSync(live("gateway_credential"), "utf8")).toBe(OLD);

    // Step 2: The backend takes the new digest. The still-running old file is refused: the gateway fails closed.
    backend.state.digest = digest;
    const stale = bootGateway(backend.linkFor(loadConfig(env).credential), lines);
    await stale.start();
    expect(stale.isOpen()).toBe(false);
    expect(stale.getBlocked()).toBe("refused");
    await stale.stop();

    // Step 3: commit and restart. The new file opens the gateway.
    commitRotation(dir, "gateway_credential");
    const after = bootGateway(backend.linkFor(loadConfig(env).credential), lines);
    await after.start();
    expect(after.isOpen()).toBe(true);
    await after.stop();

    // No secret, digest or group ID in any log line. No `.next` file is left.
    const credential = readFileSync(live("gateway_credential"), "utf8");
    const output = lines.join("\n");
    for (const value of [OLD, credential, digest, "synthetic-token", MARKER_GROUP]) expect(output).not.toContain(value);
    expect(checkSecretFile(live("gateway_credential"))).toEqual([]);
    expect(() => commitRotation(dir, "gateway_credential")).toThrow("nothing-prepared");
  });
});
