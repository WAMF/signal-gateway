import { describe, expect, test } from "bun:test";
import { SignalClient } from "@wamf/signal-cli-client";
import { FakeTransport } from "@wamf/signal-cli-client/fake";
import { flush, ManualClock } from "@wamf/signal-cli-client/testing";
import { createLogger } from "./logger";
import { RECOVERY_RETRY_MS, recoverAtStart } from "./restartRecovery";
import type { MoveRequest, MoveResult, QueuedSend, RecoveryResult, SendQueueLink } from "./sendQueueLink";
import { SendWorker } from "./sendWorker";

const ACCOUNT = "+10000000000";
const ALIAS = "test-group";
const MARKER = "MARKER-text-must-not-appear";

/** A backend stand-in with rows in every state. Recovery moves queued and sending to unknown. */
class FakeBackend implements SendQueueLink {
  rows = new Map<string, { status: string; text: string }>();
  recoverAnswers: RecoveryResult[] = [];
  recoverCalls = 0;
  push: ((sends: QueuedSend[]) => void) | undefined;
  watchQueued(onSends: (sends: QueuedSend[]) => void) {
    this.push = onSends;
    return () => {
      this.push = undefined;
    };
  }
  async moveSendState(request: MoveRequest): Promise<MoveResult> {
    const row = this.rows.get(request.actionId);
    if (!row || row.status !== request.from) return "conflict";
    if (request.to === "sending" && this.held()) return "held";
    row.status = request.to;
    return "ok";
  }
  held() {
    return [...this.rows.values()].some((row) => row.status === "unknown");
  }
  async readHold() {
    return this.held() ? ("held" as const) : ("clear" as const);
  }
  async fetchSendFile() {
    return { state: "refused" } as const;
  }
  async recordLateResult() {
    return "recorded" as const;
  }
  async recoverOnStart(): Promise<RecoveryResult> {
    this.recoverCalls++;
    const scripted = this.recoverAnswers.shift();
    if (scripted) return scripted;
    let moved = 0;
    for (const row of this.rows.values()) {
      if (row.status === "queued" || row.status === "sending") {
        row.status = "unknown";
        moved++;
      }
    }
    return { state: "ok", moved, more: false, held: this.held() ? [ALIAS] : [] };
  }
}

const setup = async () => {
  const transport = new FakeTransport(ACCOUNT);
  const clock = new ManualClock();
  const client = new SignalClient({ transport, expectedAccount: ACCOUNT, clock });
  await client.start();
  const backend = new FakeBackend();
  const lines: string[] = [];
  const logger = createLogger(
    (line) => lines.push(line),
    () => clock.now(),
  );
  const worker = new SendWorker({
    client,
    link: backend,
    gateway: { isOpen: () => true },
    groups: { [ALIAS]: "synthetic-group-id" },
    logger,
    clock,
  });
  return { transport, clock, backend, lines, logger, worker };
};

const sendRow = (actionId: string, clockNow: number): QueuedSend => ({
  actionId,
  groupAlias: ALIAS,
  acceptedAt: new Date(clockNow - 1000).toISOString(),
  text: MARKER,
});

describe("restart recovery", () => {
  test("a restart with queued, sending and unknown rows: all unknown, the group is held, zero sends", async () => {
    const { transport, clock, backend, logger, worker } = await setup();
    backend.rows.set("q1", { status: "queued", text: MARKER });
    backend.rows.set("s1", { status: "sending", text: MARKER });
    backend.rows.set("u1", { status: "unknown", text: MARKER });
    const held = await recoverAtStart({ link: backend, logger, clock });
    expect(held).toEqual([ALIAS]);
    expect([...backend.rows.values()].map((row) => row.status)).toEqual(["unknown", "unknown", "unknown"]);
    worker.start();
    // The old queued row is still listed by the subscription. The worker finds the group held and sends nothing.
    backend.push?.([sendRow("q1", clock.now())]);
    await flush();
    expect(transport.sent).toEqual([]);
  });

  test("a restart with an open hold and no moved rows keeps the hold", async () => {
    const { clock, backend, logger } = await setup();
    backend.rows.set("u1", { status: "unknown", text: MARKER });
    expect(await recoverAtStart({ link: backend, logger, clock })).toEqual([ALIAS]);
    expect(backend.rows.get("u1")?.status).toBe("unknown");
  });

  test("a clean start with no rows: no hold", async () => {
    const { clock, backend, logger } = await setup();
    expect(await recoverAtStart({ link: backend, logger, clock })).toEqual([]);
  });

  test("the backend unreachable at start: recovery waits and the worker is never started", async () => {
    const { clock, backend, logger, lines } = await setup();
    backend.recoverAnswers.push({ state: "unreachable" }, { state: "refused" });
    let done = false;
    const pending = recoverAtStart({ link: backend, logger, clock }).then((held) => {
      done = true;
      return held;
    });
    await flush();
    expect(done).toBe(false);
    expect(backend.recoverCalls).toBe(1);
    clock.advance(RECOVERY_RETRY_MS);
    await flush();
    expect(done).toBe(false);
    expect(backend.recoverCalls).toBe(2);
    clock.advance(RECOVERY_RETRY_MS);
    await flush();
    expect(await pending).toEqual([]);
    expect(lines.filter((line) => line.includes("recovery.blocked")).length).toBe(2);
  });

  test("a stop during the wait ends recovery without a result", async () => {
    const { clock, backend, logger } = await setup();
    backend.recoverAnswers.push({ state: "unreachable" });
    let stopping = false;
    const pending = recoverAtStart({ link: backend, logger, clock, cancelled: () => stopping });
    await flush();
    stopping = true;
    clock.advance(RECOVERY_RETRY_MS);
    expect(await pending).toBeUndefined();
  });

  test("more rows than one call moves: the call repeats until `more` is false", async () => {
    const { clock, backend, logger } = await setup();
    backend.recoverAnswers.push(
      { state: "ok", moved: 100, more: true, held: [ALIAS] },
      { state: "ok", moved: 3, more: false, held: [ALIAS] },
    );
    expect(await recoverAtStart({ link: backend, logger, clock })).toEqual([ALIAS]);
    expect(backend.recoverCalls).toBe(2);
  });

  test("logs hold no message text", async () => {
    const { clock, backend, logger, lines } = await setup();
    backend.rows.set("q1", { status: "queued", text: MARKER });
    await recoverAtStart({ link: backend, logger, clock });
    expect(lines.join("\n")).not.toContain(MARKER);
  });
});
