import { beforeEach, describe, expect, test } from "bun:test";
import { SignalClient } from "@wamf/signal-cli-client";
import { FakeTransport } from "@wamf/signal-cli-client/fake";
import { flush, ManualClock } from "@wamf/signal-cli-client/testing";
import { Gateway, GatewayBlockedError } from "./gateway";
import { createLogger } from "./logger";
import type { LinkResult, StateLink } from "./stateLink";
import { fixedGroups } from "./testGroups";

const ACCOUNT = "+10000000000";
const GROUP_ID = "synthetic-group-id";
const MARKER = "MARKER-text-must-not-appear";

class FakeLink implements StateLink {
  answer: LinkResult = "ok";
  groups: { groupAlias: string; name: string }[][] = [];
  beats: { state: string; stopReason?: string; linked?: boolean; accountGone?: boolean }[] = [];
  async publishGroups(groups: { groupAlias: string; name: string }[]) {
    this.groups.push(groups);
    return this.answer;
  }
  async heartbeat(state: string, stopReason?: string, linked?: boolean, accountGone?: boolean) {
    this.beats.push({
      state,
      ...(stopReason === undefined ? {} : { stopReason }),
      ...(linked === undefined ? {} : { linked }),
      ...(accountGone === undefined ? {} : { accountGone }),
    });
    return this.answer;
  }
}

let transport: FakeTransport;
let link: FakeLink;
let clock: ManualClock;
let client: SignalClient;
let gateway: Gateway;
let lines: string[];

beforeEach(() => {
  transport = new FakeTransport(ACCOUNT);
  link = new FakeLink();
  clock = new ManualClock();
  lines = [];
  client = new SignalClient({ transport, expectedAccount: ACCOUNT, clock });
  gateway = new Gateway({
    client,
    state: link,
    groups: fixedGroups("test-group"),
    logger: createLogger(
      (line) => lines.push(line),
      () => clock.now(),
    ),
    clock,
    heartbeatMs: 15_000,
  });
});

describe("gateway groups", () => {
  test("the group list is read again when the linked state changes, and every minute", async () => {
    let reads = 0;
    const source = {
      refresh: async () => {
        reads += 1;
        return [{ groupAlias: "g", name: "G" }];
      },
    };
    const g = new Gateway({
      client,
      state: link,
      groups: source,
      logger: createLogger(() => undefined),
      clock,
      heartbeatMs: 15_000,
      groupRefreshMs: 60_000,
    });
    await g.start();
    const afterStart = reads;
    clock.advance(15_000);
    await flush();
    expect(reads).toBe(afterStart);
    clock.advance(60_000);
    await flush();
    expect(reads).toBeGreaterThan(afterStart);
    await g.stop();
  });
});

describe("gateway", () => {
  test("holdClient: the rounds run but the client does not connect", async () => {
    await gateway.start({ holdClient: true });
    expect(client.getState()).not.toBe("connected");
    expect(client.isLinked()).toBe(false);
    expect(link.beats.length).toBeGreaterThan(0);
  });

  test("publishes the group alias and then the heartbeat, and opens", async () => {
    expect(gateway.isOpen()).toBe(false);
    await gateway.start();
    expect(link.groups.at(-1)).toEqual([{ groupAlias: "test-group", name: "Name test-group" }]);
    expect(link.beats.at(-1)?.state).toBe("connected");
    expect(gateway.isOpen()).toBe(true);
    expect(() => gateway.assertOpen()).not.toThrow();
  });

  test("never sends the Signal group ID to the backend", async () => {
    await gateway.start();
    expect(JSON.stringify([link.groups, link.beats])).not.toContain(GROUP_ID);
  });

  test("a heartbeat goes out every 15 seconds and on each state change", async () => {
    await gateway.start();
    const before = link.beats.length;
    clock.advance(15_000);
    await flush();
    expect(link.beats.length).toBe(before + 1);
    transport.dropConnection();
    await flush();
    expect(link.beats.some((b) => b.state === "connecting" || b.state === "stale")).toBe(true);
  });

  test("an unlink is reported with its reason", async () => {
    await gateway.start();
    transport.unlink();
    await flush();
    expect(link.beats.at(-1)).toMatchObject({ state: "stopped", stopReason: "unlinked", linked: false });
  });

  describe("accountGone", () => {
    const make = (accountGone: () => Promise<boolean>) =>
      new Gateway({
        client,
        state: link,
        groups: fixedGroups("test-group"),
        logger: createLogger(
          (line) => lines.push(line),
          () => clock.now(),
        ),
        clock,
        heartbeatMs: 15_000,
        accountGone,
      });

    test("an unlink with an empty bridge sends accountGone: true", async () => {
      gateway = make(async () => true);
      await gateway.start();
      transport.unlink();
      await flush();
      expect(link.beats.at(-1)).toMatchObject({ state: "stopped", linked: false, accountGone: true });
    });

    test("a client that is still connecting never sends accountGone, even if the bridge list is empty", async () => {
      gateway = make(async () => true);
      transport.dropConnection();
      await gateway.start();
      await flush();
      for (const beat of link.beats) if (beat.state === "connecting") expect(beat.accountGone).toBeUndefined();
    });

    test("an account on the bridge, or a failed list call, sends no accountGone", async () => {
      gateway = make(async () => false);
      await gateway.start();
      transport.unlink();
      await flush();
      expect(link.beats.some((b) => b.accountGone !== undefined)).toBe(false);
      gateway = make(async () => {
        throw new Error("down");
      });
      await gateway.start();
      clock.advance(15_000);
      await flush();
      expect(link.beats.some((b) => b.accountGone !== undefined)).toBe(false);
    });
  });

  test("a backend timeout blocks writes and sends, and the fake bridge sees none", async () => {
    await gateway.start();
    link.answer = "unreachable";
    clock.advance(15_000);
    await flush();
    expect(gateway.getBlocked()).toBe("unreachable");
    expect(() => gateway.assertOpen()).toThrow(GatewayBlockedError);
    const record = await client.send("a1", GROUP_ID, MARKER);
    expect(record.status).toBe("failed");
    expect(transport.sent).toEqual([]);
  });

  test("a refused credential blocks the same way", async () => {
    link.answer = "refused";
    await gateway.start();
    expect(gateway.getBlocked()).toBe("refused");
    expect(gateway.isOpen()).toBe(false);
    expect((await client.send("a1", GROUP_ID, MARKER)).status).toBe("failed");
    expect(transport.sent).toEqual([]);
  });

  test("when the backend answers again the gateway reopens and restarts the client it stopped", async () => {
    await gateway.start();
    link.answer = "unreachable";
    clock.advance(15_000);
    await flush();
    expect(client.getState()).toBe("stopped");
    link.answer = "ok";
    clock.advance(15_000);
    await flush();
    expect(gateway.isOpen()).toBe(true);
    expect(client.getState()).toBe("connected");
    expect((await client.send("a2", GROUP_ID, "synthetic")).status).toBe("sent");
  });

  test("a stop the gateway made itself is never sent to the backend as `stopped`", async () => {
    await gateway.start();
    link.answer = "unreachable";
    clock.advance(15_000);
    await flush();
    link.answer = "ok";
    clock.advance(15_000);
    await flush();
    expect(link.beats.map((beat) => beat.state)).not.toContain("stopped");
    expect(link.beats).toContainEqual(expect.objectContaining({ state: "connecting" }));
  });

  test("a client stopped by an unlink is not restarted when the backend comes back", async () => {
    await gateway.start();
    transport.unlink();
    await flush();
    link.answer = "unreachable";
    clock.advance(15_000);
    await flush();
    link.answer = "ok";
    clock.advance(15_000);
    await flush();
    expect(client.getState()).toBe("stopped");
    expect(client.getStopReason()).toBe("unlinked");
  });

  test("a first failure still stops the client", async () => {
    link.answer = "unreachable";
    await gateway.start();
    expect(client.getState()).toBe("stopped");
  });

  test("log capture: message text never reaches a log line", async () => {
    await gateway.start();
    transport.pushMessage({
      conversation: { kind: "group", groupId: GROUP_ID },
      sender: "+19999999999",
      sentAt: 5,
      text: MARKER,
    });
    link.answer = "unreachable";
    clock.advance(15_000);
    await flush();
    await client.send("a1", GROUP_ID, MARKER);
    const all = lines.join("\n");
    expect(all).not.toContain(MARKER);
    expect(all).not.toContain("+19999999999");
    expect(all).not.toContain(GROUP_ID);
    expect(lines.length).toBeGreaterThan(0);
  });
});

describe("group refresh after a link", () => {
  test("boostGroupRefresh reads the groups every 10 s for 2 minutes, then every 60 s", async () => {
    await gateway.start();
    const reads = () => link.groups.length;
    const before = reads();
    gateway.boostGroupRefresh();
    await gateway.tick();
    expect(reads()).toBe(before + 1);
    // Inside the window: a round 10 s later reads again.
    clock.advance(10_000);
    await gateway.tick();
    expect(reads()).toBe(before + 2);
    // Less than 10 s later: no read.
    clock.advance(5_000);
    await gateway.tick();
    expect(reads()).toBe(before + 2);
    // After 2 minutes the 60 s interval is back.
    clock.advance(2 * 60_000);
    await gateway.tick();
    const afterWindow = reads();
    clock.advance(10_000);
    await gateway.tick();
    expect(reads()).toBe(afterWindow);
  });

  test("refreshGroupsNow reads the groups at once", async () => {
    await gateway.start();
    const before = link.groups.length;
    await gateway.refreshGroupsNow();
    expect(link.groups.length).toBe(before + 1);
  });
});
