import { describe, expect, test } from "bun:test";
import { ManualClock } from "@wamf/signal-cli-client/testing";
import type { LinkQueueLink } from "./linkQueueLink";
import { checkLinkAtStart, LINK_CHECK_RETRY_MS } from "./linkStartCheck";
import type { LinkBridge } from "./linkWorker";
import { createLogger } from "./logger";

const ACCOUNT = "+10000000001";

/**
 * The restart between `finishLink` and `completeLink`: the daemon holds the scanned account, and the gateway starts again.
 * `answers` is what the backend says about the newest link request: `accepted` for a completed link, `rejected` for a cancelled,
 * expired or open one.
 */
function setup(answers: ("accepted" | "rejected" | "unreachable")[]) {
  const removed: string[] = [];
  const unlinked: string[] = [];
  let accounts = [ACCOUNT];
  const link = {
    linkAccepted: async () => answers.shift() ?? "unreachable",
    recordAccountRemoved: async (reason: string) => {
      removed.push(reason);
      return "ok" as const;
    },
  } as unknown as LinkQueueLink;
  const bridge = {
    listAccounts: async () => accounts,
    unlink: async (a: string) => {
      unlinked.push(a);
      accounts = accounts.filter((x) => x !== a);
    },
  } as unknown as LinkBridge;
  const clock = new ManualClock();
  const lines: string[] = [];
  const logger = createLogger((l) => lines.push(l));
  return { link, bridge, clock, logger, removed, unlinked, lines, accounts: () => accounts };
}

describe("checkLinkAtStart", () => {
  test("a link that the backend accepted keeps the account", async () => {
    const t = setup(["accepted"]);
    expect(await checkLinkAtStart(t)).toBe("accepted");
    expect(t.unlinked).toEqual([]);
  });

  test("restart after a cancelled request: the scanned account is removed before the client connects", async () => {
    const t = setup(["rejected"]);
    expect(await checkLinkAtStart(t)).toBe("removed");
    expect(t.unlinked).toEqual([ACCOUNT]);
    expect(t.removed).toEqual(["late"]);
    expect(t.accounts()).toEqual([]);
  });

  test("restart after an expired request: the scanned account is removed", async () => {
    // The backend answers `rejected` for expired, failed and open link requests alike.
    const t = setup(["rejected"]);
    expect(await checkLinkAtStart(t)).toBe("removed");
    expect(t.accounts()).toEqual([]);
  });

  test("the backend does not answer: the check waits and then decides, the client never connects before", async () => {
    const t = setup(["unreachable", "rejected"]);
    const run = checkLinkAtStart(t);
    await Promise.resolve();
    await Promise.resolve();
    expect(t.unlinked).toEqual([]);
    t.clock.advance(LINK_CHECK_RETRY_MS);
    expect(await run).toBe("removed");
    expect(t.unlinked).toEqual([ACCOUNT]);
  });

  test("a failed removal is tried again, and the check does not finish before the account is gone", async () => {
    const t = setup(["rejected", "rejected"]);
    let fail = true;
    const unlink = t.bridge.unlink.bind(t.bridge);
    t.bridge.unlink = async (a: string) => {
      if (fail) {
        fail = false;
        throw new Error("down");
      }
      await unlink(a);
    };
    const run = checkLinkAtStart(t);
    await new Promise((r) => setTimeout(r, 5));
    t.clock.advance(LINK_CHECK_RETRY_MS);
    expect(await run).toBe("removed");
    expect(t.accounts()).toEqual([]);
  });

  test("cancelled before the first answer", async () => {
    const t = setup(["rejected"]);
    expect(await checkLinkAtStart({ ...t, cancelled: () => true })).toBeUndefined();
    expect(t.unlinked).toEqual([]);
  });
});
