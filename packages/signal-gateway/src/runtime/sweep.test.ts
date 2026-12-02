import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { messageFolders, sweepFolders } from "./sweep";

const HOUR = 60 * 60 * 1000;

function file(path: string, ageMs: number, now: number) {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, "synthetic");
  const time = new Date(now - ageMs);
  utimesSync(path, time, time);
}

describe("message sweep", () => {
  test("deletes old message files and old cached messages; keeps new ones, keys, the account database and the peer map", () => {
    const now = Date.now();
    const cell = mkdtempSync(join(tmpdir(), "cell-"));
    const sc = join(cell, "signal-cli");
    file(join(sc, "attachments", "old.jpg"), 2 * HOUR, now);
    file(join(sc, "attachments", "new.jpg"), 60_000, now);
    file(join(sc, "data", "123456.d", "msg-cache", "peer", "1700000000000"), 2 * HOUR, now);
    file(join(sc, "data", "123456.d", "account.db"), 48 * HOUR, now);
    file(join(sc, "data", "123456"), 48 * HOUR, now);
    file(join(sc, "data", "accounts.json"), 48 * HOUR, now);
    file(join(cell, "peer-map.json"), 48 * HOUR, now);

    const folders = messageFolders(sc);
    expect(folders).toEqual([join(sc, "attachments"), join(sc, "data", "123456.d", "msg-cache")]);
    expect(sweepFolders(folders, HOUR, now)).toEqual({ deleted: 2, failed: 0 });
    expect(existsSync(join(sc, "attachments", "old.jpg"))).toBe(false);
    expect(existsSync(join(sc, "data", "123456.d", "msg-cache", "peer", "1700000000000"))).toBe(false);
    for (const kept of [
      join(sc, "attachments", "new.jpg"),
      join(sc, "data", "123456.d", "account.db"),
      join(sc, "data", "123456"),
      join(sc, "data", "accounts.json"),
      join(cell, "peer-map.json"),
    ]) {
      expect(existsSync(kept)).toBe(true);
    }
  });

  test("a missing signal-cli folder is no error", () => {
    const missing = join(tmpdir(), "no-such-cell", "signal-cli");
    expect(sweepFolders(messageFolders(missing), HOUR)).toEqual({ deleted: 0, failed: 0 });
  });
});
