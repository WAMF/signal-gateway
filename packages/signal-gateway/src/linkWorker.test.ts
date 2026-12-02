import { beforeEach, describe, expect, test } from "bun:test";
import { BridgeAdminError, SignalClient } from "@wamf/signal-cli-client";
import { FakeTransport } from "@wamf/signal-cli-client/fake";
import { flush, ManualClock } from "@wamf/signal-cli-client/testing";
import { AccountPin, bindPeerMapToPin } from "./accountPin";
import { Gateway } from "./gateway";
import type { LinkFailCode, LinkQueueLink, LinkWork, LinkWriteResult } from "./linkQueueLink";
import { type LinkBridge, LinkWorker } from "./linkWorker";
import { createLogger } from "./logger";
import { memoryPeerMapStore, PeerMap } from "./peerMap";
import type { StateLink } from "./stateLink";
import { fixedGroups } from "./testGroups";

// The marker sits in the link URI. It must not reach a log line, an error or any call except writeUri and finishLink.
const MARKER = "Zyxel-Marker-URI";
const URI = `sgnl://linkdevice?uuid=${MARKER}&pub_key=BQabc%2Fdef123`;
const ACCOUNT = "+10000000001";

class FakeBackend implements StateLink {
  beats: { state: string; linked?: boolean }[] = [];
  async publishGroups() {
    return "ok" as const;
  }
  async heartbeat(state: string, _reason?: string, linked?: boolean) {
    this.beats.push({ state, ...(linked === undefined ? {} : { linked }) });
    return "ok" as const;
  }
}

class FakeQueue implements LinkQueueLink {
  push: ((work: LinkWork | null) => void) | undefined;
  calls: string[] = [];
  uriWrites: string[] = [];
  writeResult: LinkWriteResult = "ok";
  failCodes: LinkFailCode[] = [];
  watchWork(onWork: (work: LinkWork | null) => void) {
    this.push = onWork;
    return () => {
      this.push = undefined;
    };
  }
  async writeUri(_id: string, uri: string) {
    this.calls.push("writeUri");
    this.uriWrites.push(uri);
    return this.writeResult;
  }
  completeResult: LinkWriteResult = "ok";
  refs: (string | undefined)[] = [];
  async completeLink(_id?: string, accountRef?: string) {
    this.calls.push("completeLink");
    this.refs.push(accountRef);
    return this.completeResult;
  }
  /** One answer for each `completeUnlink` call. When the list is empty the answer is `ok`. */
  unlinkResults: LinkWriteResult[] = [];
  async completeUnlink() {
    this.calls.push("completeUnlink");
    return this.unlinkResults.shift() ?? ("ok" as const);
  }
  removed: string[] = [];
  async recordAccountRemoved(reason: "foreign" | "late") {
    this.removed.push(reason);
    return "ok" as const;
  }
  async linkAccepted() {
    return "accepted" as const;
  }
  async fail(_id: string, code: LinkFailCode) {
    this.calls.push("fail");
    this.failCodes.push(code);
    return "ok" as const;
  }
}

class FakeBridge implements LinkBridge {
  accounts: string[] = [];
  calls: string[] = [];
  startError: Error | undefined;
  finishError: Error | undefined;
  unlinkError: Error | undefined;
  onFinish: (() => void) | undefined;
  /** What the bridge holds after a successful `finishLink`. */
  afterLink: string[] = [ACCOUNT];
  waits: number[] = [];
  unlinked: string[] = [];
  uri = URI;
  constructor(private readonly transport: FakeTransport) {}
  async listAccounts() {
    this.calls.push("listAccounts");
    return this.accounts;
  }
  async startLink() {
    this.calls.push("startLink");
    if (this.startError) throw this.startError;
    return this.uri;
  }
  async finishLink(_uri: string, waitMs: number) {
    this.calls.push("finishLink");
    this.waits.push(waitMs);
    this.onFinish?.();
    if (this.finishError) throw this.finishError;
    this.accounts = [...this.afterLink];
    this.transport.account = ACCOUNT;
  }
  async unlink(account: string) {
    this.calls.push("unlink");
    if (this.unlinkError) throw this.unlinkError;
    this.unlinked.push(account);
    this.accounts = this.accounts.filter((a) => a !== account);
  }
}

let transport: FakeTransport;
let client: SignalClient;
let queue: FakeQueue;
let bridge: FakeBridge;
let backend: FakeBackend;
let worker: LinkWorker;
let lines: string[];
const NOW = Date.parse("2026-10-12T10:00:00.000Z");
let clockNow = NOW;
const work = (kind: "link" | "unlink" = "link", id = "req1"): LinkWork => ({
  requestId: id,
  kind,
  expiresAt: new Date(NOW + 60_000).toISOString(),
});

beforeEach(async () => {
  clockNow = NOW;
  transport = new FakeTransport(ACCOUNT);
  const clock = new ManualClock();
  client = new SignalClient({ transport, expectedAccount: ACCOUNT, clock });
  queue = new FakeQueue();
  bridge = new FakeBridge(transport);
  backend = new FakeBackend();
  lines = [];
  const logger = createLogger((line) => lines.push(line));
  const gateway = new Gateway({ client, state: backend, groups: fixedGroups("g"), logger, clock });
  // The bridge has no account yet: the client starts and stops as unlinked.
  transport.connectError = new (await import("@wamf/signal-cli-client")).UnlinkedError("none");
  await gateway.start();
  worker = new LinkWorker({
    client,
    expectedAccount: ACCOUNT,
    bridge,
    link: queue,
    gateway,
    logger,
    now: () => clockNow,
    sleep: async () => undefined,
    // Long on purpose: a background check must not add bridge calls to a test. Tests call reconcile() themselves.
    reconcileMs: 600_000,
  });
  worker.start();
});

const send = async (w: LinkWork) => {
  queue.push?.(w);
  await worker.idle();
  await flush();
};

describe("link", () => {
  test("starts the client unlinked", () => {
    expect(client.getStopReason()).toBe("unlinked");
    expect(client.isLinked()).toBe(false);
  });

  test("a link request: startLink, writeUri, finishLink, listAccounts, completeLink, then the client connects", async () => {
    await send(work());
    expect(bridge.calls).toEqual(["startLink", "finishLink", "listAccounts"]);
    expect(queue.uriWrites).toEqual([URI]);
    expect(queue.calls).toEqual(["writeUri", "completeLink"]);
    expect(client.getState()).toBe("connected");
    expect(backend.beats.at(-1)).toEqual({ state: "connected", linked: true });
  });

  test("the client starts only after the backend accepted completeLink", async () => {
    queue.completeResult = "conflict";
    await send(work());
    expect(client.isLinked()).toBe(false);
    expect(client.getState()).toBe("stopped");
  });

  test("the same request is handled once", async () => {
    await send(work());
    await send(work());
    expect(bridge.calls.filter((c) => c === "startLink")).toHaveLength(1);
  });

  test("the wait on finishLink ends at the request deadline, and never exceeds 60 seconds", async () => {
    await send({ ...work(), expiresAt: new Date(NOW + 30_000).toISOString() });
    expect(bridge.waits).toEqual([30_000]);
    await send({ ...work("link", "req9"), expiresAt: new Date(NOW + 120_000).toISOString() });
    expect(bridge.waits.at(-1)).toBe(60_000);
  });

  test("the URI goes to writeUri and finishLink only, and never to a log line or a failure code", async () => {
    bridge.finishError = new Error(`boom ${URI}`);
    await send(work());
    expect(lines.join("\n")).not.toContain(MARKER);
    expect(queue.failCodes.join(" ")).not.toContain(MARKER);
    expect(queue.failCodes).toEqual(["finish-failed"]);
    expect(lines.length).toBeGreaterThan(0);
  });

  test("a full flow leaves no marker in any log line", async () => {
    await send(work());
    expect(lines.join("\n")).not.toContain(MARKER);
    expect(lines.map((l) => JSON.parse(l).event)).toEqual(
      expect.arrayContaining(["link.requested", "link.uri-ready", "link.done"]),
    );
  });

  test("a bad URI is not written and fails the request with a fixed code", async () => {
    bridge.uri = "not a link";
    await send(work());
    expect(queue.uriWrites).toEqual([]);
    expect(queue.failCodes).toEqual(["bad-uri"]);
    expect(bridge.calls).toEqual(["startLink", "listAccounts"]);
  });

  test("startLink fails: the request fails with a code that carries no bridge text", async () => {
    bridge.startError = new BridgeAdminError("unreachable");
    await send(work());
    expect(queue.failCodes).toEqual(["bridge-unreachable"]);
  });

  test("a timeout on finishLink fails with `timeout`, and any account is removed", async () => {
    bridge.finishError = new BridgeAdminError("timeout");
    bridge.accounts = [ACCOUNT];
    await send(work());
    expect(queue.failCodes).toEqual(["timeout"]);
    expect(client.isLinked()).toBe(false);
    expect(bridge.unlinked).toEqual([ACCOUNT]);
  });

  test("a late scan is never accepted: the scan completes after the gateway stopped waiting, and one refresh removes it", async () => {
    bridge.finishError = new BridgeAdminError("timeout");
    await send(work());
    // The phone scans after the deadline. The daemon links the account. No gateway step was waiting.
    bridge.accounts = [ACCOUNT];
    await worker.reconcile();
    expect(bridge.unlinked).toEqual([ACCOUNT]);
    expect(queue.removed).toEqual(["late"]);
    expect(client.isLinked()).toBe(false);
    expect(queue.calls).not.toContain("completeLink");
  });

  test("the refresh check only runs on its own: a foreign account is removed even with no link request", async () => {
    bridge.accounts = ["+19999999999"];
    await worker.reconcile();
    expect(bridge.unlinked).toEqual(["+19999999999"]);
    expect(queue.removed).toEqual(["foreign"]);
  });

  test("the expected account that an operator linked on the host is kept: no failed link, no window", async () => {
    bridge.accounts = [ACCOUNT];
    await worker.reconcile();
    expect(bridge.unlinked).toEqual([]);
  });

  test("the late-scan window ends: after 5 minutes the expected account is left alone", async () => {
    bridge.finishError = new BridgeAdminError("timeout");
    await send(work());
    clockNow = NOW + 5 * 60_000 + 1;
    bridge.accounts = [ACCOUNT];
    await worker.reconcile();
    expect(bridge.unlinked).toEqual([]);
  });

  test("the check does not run while a link request is in progress", async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    bridge.onFinish = () => {
      bridge.accounts = [ACCOUNT, "+19999999999"];
    };
    const original = bridge.finishLink.bind(bridge);
    bridge.finishLink = async (uri: string, waitMs: number) => {
      await gate;
      await original(uri, waitMs);
    };
    queue.push?.(work());
    await flush();
    await worker.reconcile();
    expect(bridge.unlinked).toEqual([]);
    release();
    await worker.idle();
  });

  test("when the backend refuses completeLink (late or cancelled), the account is unlinked and the client stays stopped", async () => {
    queue.completeResult = "conflict";
    await send(work());
    expect(bridge.unlinked).toEqual([ACCOUNT]);
    expect(client.isLinked()).toBe(false);
  });

  test("a foreign account: the client does not start, the account is unlinked, the request fails as wrong-account", async () => {
    bridge.afterLink = ["+19999999999"];
    await send(work());
    expect(queue.failCodes).toEqual(["wrong-account"]);
    expect(queue.calls).not.toContain("completeLink");
    expect(bridge.unlinked).toEqual(["+19999999999"]);
    expect(client.isLinked()).toBe(false);
  });

  test("an extra account next to the expected one: only the extra account is unlinked", async () => {
    bridge.afterLink = [ACCOUNT, "+19999999999"];
    await send(work());
    expect(queue.failCodes).toEqual(["wrong-account"]);
    expect(bridge.unlinked).toEqual(["+19999999999"]);
    expect(client.isLinked()).toBe(false);
  });

  test("no account after finishLink: the request fails as wrong-account", async () => {
    bridge.afterLink = [];
    await send(work());
    expect(queue.failCodes).toEqual(["wrong-account"]);
    expect(client.isLinked()).toBe(false);
  });

  test("when the backend refuses the URI, the link does not go on", async () => {
    queue.writeResult = "conflict";
    await send(work());
    expect(bridge.calls).toEqual(["startLink", "listAccounts"]);
    expect(queue.calls).toEqual(["writeUri"]);
  });
});

describe("unlink", () => {
  beforeEach(async () => {
    await send(work("link", "req0"));
    queue.calls = [];
  });

  test("stops the client, unlinks each account, marks the client unlinked and tells the backend", async () => {
    await send(work("unlink", "req2"));
    const at = bridge.calls.indexOf("unlink");
    expect(at).toBeGreaterThan(0);
    expect(bridge.calls[at - 1]).toBe("listAccounts");
    expect(queue.calls).toEqual(["completeUnlink"]);
    expect(client.getState()).toBe("stopped");
    expect(client.getStopReason()).toBe("unlinked");
    expect(client.isLinked()).toBe(false);
    expect(backend.beats.at(-1)).toEqual({ state: "stopped", linked: false });
  });

  test("a lost completeUnlink is tried again until the backend accepts it", async () => {
    queue.unlinkResults = ["unreachable", "unreachable", "ok"];
    await send(work("unlink", "req2"));
    expect(queue.calls).toEqual(["completeUnlink", "completeUnlink", "completeUnlink"]);
    expect(lines.some((l) => l.includes("unlink.done"))).toBe(true);
  });

  test("the retry stops when the backend says the request is gone, or when it ran out of time", async () => {
    queue.unlinkResults = ["conflict"];
    await send(work("unlink", "req2"));
    expect(queue.calls).toEqual(["completeUnlink"]);
    queue.calls = [];
    queue.unlinkResults = ["unreachable", "unreachable", "unreachable"];
    const late = work("unlink", "req3");
    let tries = 0;
    queue.completeUnlink = async () => {
      queue.calls.push("completeUnlink");
      tries++;
      if (tries === 2) clockNow = NOW + 61_000;
      return "unreachable";
    };
    await send(late);
    expect(queue.calls).toEqual(["completeUnlink", "completeUnlink"]);
  });

  test("a failed unlink keeps the account linked, restarts the client and fails the request", async () => {
    bridge.unlinkError = new BridgeAdminError("rejected");
    await send(work("unlink", "req2"));
    expect(queue.calls).toEqual(["fail"]);
    expect(queue.failCodes).toEqual(["unlink-failed"]);
    expect(client.getState()).toBe("connected");
    expect(client.isLinked()).toBe(true);
  });
});

describe("account pin (one-command setup)", () => {
  const KEY = Buffer.from("synthetic-pin-key-synthetic-pin-key-0001");
  let pin: AccountPin;
  let pinWorker: LinkWorker;
  let pinClient: SignalClient;

  beforeEach(async () => {
    // A gateway with no `BRIDGE_ACCOUNT`: the first link pins the account.
    pin = new AccountPin({ key: KEY });
    pinClient = new SignalClient({ transport, clock: new ManualClock() });
    const logger = createLogger((line) => lines.push(line));
    const gateway = new Gateway({
      client: pinClient,
      state: backend,
      groups: fixedGroups("g"),
      logger,
      clock: new ManualClock(),
    });
    transport.connectError = new (await import("@wamf/signal-cli-client")).UnlinkedError("none");
    await gateway.start();
    pinWorker = new LinkWorker({
      client: pinClient,
      pin,
      bridge,
      link: queue,
      gateway,
      logger,
      now: () => clockNow,
      sleep: async () => undefined,
      reconcileMs: 600_000,
    });
  });
  const sendPin = async (w: LinkWork) => {
    await (pinWorker as unknown as { handle(w: LinkWork): Promise<void> }).handle(w);
    await flush();
  };

  test("the first link pins the account: The backend gets the keyed hash and never the number", async () => {
    transport.connectError = undefined;
    await sendPin(work());
    expect(pin.current()).toBe(ACCOUNT);
    expect(queue.refs).toEqual([pin.ref(ACCOUNT)]);
    expect(queue.refs[0]).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify([queue.calls, queue.refs, lines])).not.toContain(ACCOUNT);
    expect(pinClient.getState()).toBe("connected");
  });

  test("two accounts on the bridge after the link fail the request and remove both", async () => {
    bridge.afterLink = [ACCOUNT, "+19999999999"];
    await sendPin(work());
    expect(queue.failCodes).toEqual(["wrong-account"]);
    expect(queue.calls).not.toContain("completeLink");
    expect(bridge.unlinked.sort()).toEqual([ACCOUNT, "+19999999999"]);
    expect(pin.current()).toBeUndefined();
  });

  test("when the backend refuses completeLink, nothing is pinned and the account is unlinked", async () => {
    queue.completeResult = "conflict";
    await sendPin(work());
    expect(pin.current()).toBeUndefined();
    expect(bridge.unlinked).toEqual([ACCOUNT]);
  });

  test("an unlink clears the pin, so the next link may use another phone", async () => {
    transport.connectError = undefined;
    await sendPin(work());
    await sendPin(work("unlink", "req2"));
    expect(pin.current()).toBeUndefined();
    bridge.afterLink = ["+10000000002"];
    transport.account = "+10000000002";
    await sendPin(work("link", "req3"));
    expect(pin.current()).toBe("+10000000002");
  });

  test("the link worker's unlink and next link clear the bound peer map", async () => {
    const peers = new PeerMap(memoryPeerMapStore());
    bindPeerMapToPin(peers, pin);
    transport.connectError = undefined;
    await sendPin(work());
    peers.learn("peer-ref", "peer-aci", true);
    await sendPin(work("unlink", "req2"));
    expect(peers.directPeer("peer-ref")).toBeUndefined();
    peers.learn("peer-ref", "peer-aci", true); // A stale write must not survive the next link either.
    bridge.afterLink = ["+10000000002"];
    transport.account = "+10000000002";
    await sendPin(work("link", "req3"));
    expect(peers.size).toBe(0);
  });

  test("the 60 second check keeps the pinned account and removes any other", async () => {
    pin.set(ACCOUNT);
    bridge.accounts = [ACCOUNT, "+19999999999"];
    await pinWorker.reconcile();
    expect(bridge.unlinked).toEqual(["+19999999999"]);
  });
});

describe("a rejected link stays in force until a new link is accepted", () => {
  test("a scan that finishes after the start check is removed, also with the client connected and long after 5 minutes", async () => {
    worker.holdRejected();
    // The daemon finishes a scan after the start check read no account. The client connects with the expected account.
    bridge.accounts = [ACCOUNT];
    transport.account = ACCOUNT;
    transport.connectError = undefined;
    await client.start();
    expect(client.isLinked()).toBe(true);
    clockNow += 60 * 60_000;
    await worker.reconcile();
    expect(bridge.unlinked).toEqual([ACCOUNT]);
    expect(client.isLinked()).toBe(false);
    expect(queue.removed).toEqual(["late"]);
  });

  test("a new accepted link ends the rejection: the expected account then stays", async () => {
    worker.holdRejected();
    await send(work());
    expect(client.isLinked()).toBe(true);
    await worker.reconcile();
    expect(bridge.unlinked).toEqual([]);
    expect(client.isLinked()).toBe(true);
  });

  test("a failed new link keeps the rejection", async () => {
    worker.holdRejected();
    queue.completeResult = "conflict";
    await send(work());
    bridge.accounts = [ACCOUNT];
    clockNow += 60 * 60_000;
    await worker.reconcile();
    expect(bridge.unlinked.at(-1)).toBe(ACCOUNT);
  });

  test("without a rejection the linked account stays", async () => {
    await send(work());
    bridge.accounts = [ACCOUNT];
    clockNow += 60 * 60_000;
    await worker.reconcile();
    expect(bridge.unlinked).toEqual([]);
  });

  test("the 60 second check sends the audit events that did not get through", async () => {
    let flushed = 0;
    (queue as unknown as { flushAudit: () => Promise<void> }).flushAudit = async () => {
      flushed++;
    };
    await worker.reconcile();
    expect(flushed).toBe(1);
  });

  test("a link that starts while the audit flush waits: the refresh check leaves the bridge alone", async () => {
    let release: () => void = () => undefined;
    (queue as unknown as { flushAudit: () => Promise<void> }).flushAudit = () =>
      new Promise<void>((resolve) => {
        release = resolve;
      });
    bridge.accounts = ["+19999999999"];
    const check = worker.reconcile();
    const linking = send(work());
    release();
    await Promise.all([check, linking]);
    expect(bridge.calls.slice(0, 2)).toEqual(["startLink", "finishLink"]);
    expect(bridge.unlinked).not.toContain("+19999999999");
  });

  test("a link that starts while the refresh check removes accounts waits for it (no valid link is removed)", async () => {
    let release: () => void = () => undefined;
    const realUnlink = bridge.unlink.bind(bridge);
    let first = true;
    bridge.unlink = async (account: string) => {
      if (first) {
        first = false;
        await new Promise<void>((resolve) => {
          release = resolve;
        });
      }
      await realUnlink(account);
    };
    bridge.accounts = ["+19999999999", "+10000000008"];
    const check = worker.reconcile();
    await flush();
    const linking = send(work());
    await flush();
    // The check is still running: the link has not touched the bridge.
    expect(bridge.calls).not.toContain("startLink");
    release();
    await Promise.all([check, linking]);
    expect(bridge.calls.indexOf("startLink")).toBeGreaterThan(bridge.calls.lastIndexOf("unlink"));
    // The new account is not removed by the check that ran before it.
    expect(bridge.unlinked).toEqual(["+19999999999", "+10000000008"]);
    expect(client.isLinked()).toBe(true);
  });
});
