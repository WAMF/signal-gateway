import { describe, expect, test } from "bun:test";
import { AccountRemovedAudit } from "./accountRemovedAudit";
import type { LinkWriteResult } from "./linkQueueLink";

function setup(answers: LinkWriteResult[]) {
  const calls: { reason: string; key: string }[] = [];
  const waits: number[] = [];
  let n = 0;
  const audit = new AccountRemovedAudit(
    async (reason, key) => {
      calls.push({ reason, key });
      return answers.shift() ?? "ok";
    },
    async (ms) => {
      waits.push(ms);
    },
    () => `key-${++n}`,
  );
  return { audit, calls, waits };
}

describe("AccountRemovedAudit", () => {
  test("one event is written once", async () => {
    const t = setup([]);
    await t.audit.record("late");
    expect(t.calls).toEqual([{ reason: "late", key: "key-1" }]);
    expect(t.waits).toEqual([]);
  });

  test("a failed write is tried again with the same key and a growing wait", async () => {
    const t = setup(["unreachable", "unreachable", "ok"]);
    await t.audit.record("foreign");
    expect(t.calls.map((c) => c.key)).toEqual(["key-1", "key-1", "key-1"]);
    expect(t.waits).toEqual([1_000, 2_000]);
    expect(t.audit.waiting).toBe(0);
  });

  test("an event that fails every try waits, and the next flush sends it with the same key", async () => {
    const t = setup(["unreachable", "unreachable", "unreachable", "unreachable"]);
    await t.audit.record("late");
    expect(t.calls).toHaveLength(4);
    expect(t.audit.waiting).toBe(1);
    await t.audit.flush();
    expect(t.calls).toHaveLength(5);
    expect(t.calls[4]?.key).toBe("key-1");
    expect(t.audit.waiting).toBe(0);
  });

  test("events keep their order, and a waiting event goes out before a new one", async () => {
    const t = setup(["unreachable", "unreachable", "unreachable", "unreachable"]);
    await t.audit.record("late");
    await t.audit.record("foreign");
    expect(t.calls.slice(4).map((c) => c.key)).toEqual(["key-1", "key-2"]);
    expect(t.audit.waiting).toBe(0);
  });

  test("a final answer (conflict or refused) is not tried again", async () => {
    const t = setup(["refused"]);
    await t.audit.record("late");
    expect(t.calls).toHaveLength(1);
    expect(t.audit.waiting).toBe(0);
  });

  test("the queue is bounded", async () => {
    const t = setup(Array.from({ length: 4 * 60 }, () => "unreachable" as const));
    for (let i = 0; i < 60; i++) await t.audit.record("late");
    expect(t.audit.waiting).toBeLessThanOrEqual(50);
  });

  test("a full queue drops the oldest event, not one that was never sent, when the oldest is being sent", async () => {
    const sent: string[] = [];
    let release: (value: LinkWriteResult) => void = () => undefined;
    let n = 0;
    const audit = new AccountRemovedAudit(
      (_reason, key) => {
        if (sent.length === 0) {
          sent.push(key);
          return new Promise<LinkWriteResult>((resolve) => {
            release = resolve;
          });
        }
        sent.push(key);
        return Promise.resolve("ok");
      },
      async () => undefined,
      () => `key-${++n}`,
    );
    const first = audit.record("late");
    for (let i = 0; i < 50; i++) void audit.record("late");
    release("ok");
    await first;
    await audit.flush();
    // Event 1 is sent while the queue drops it as the oldest. Event 2 was never sent, so it must still go out.
    expect(sent).toHaveLength(51);
    expect(sent.slice(0, 2)).toEqual(["key-1", "key-2"]);
  });
});
