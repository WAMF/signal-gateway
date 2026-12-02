import { describe, expect, test } from "bun:test";
import { AccountPin, resolvePinAtStart } from "./accountPin";
import { createLogger } from "./logger";

const KEY = Buffer.from("synthetic-pin-key-synthetic-pin-key-0001");
const A = "+10000000001";
const B = "+10000000002";

function setup(accounts: string[]) {
  const unlinked: string[] = [];
  const removed: string[] = [];
  const lines: string[] = [];
  return {
    unlinked,
    removed,
    lines,
    deps: {
      bridge: {
        listAccounts: async () => accounts,
        unlink: async (a: string) => void unlinked.push(a),
      },
      link: {
        recordAccountRemoved: async (reason: "foreign" | "late") => {
          removed.push(reason);
          return "ok" as const;
        },
      },
      logger: createLogger((line) => lines.push(line)),
    },
  };
}

describe("AccountPin", () => {
  test("the ref is a stable keyed hash that does not hold the number", () => {
    const pin = new AccountPin({ key: KEY });
    expect(pin.ref(A)).toBe(new AccountPin({ key: KEY }).ref(A));
    expect(pin.ref(A)).not.toBe(pin.ref(B));
    expect(pin.ref(A)).toMatch(/^[0-9a-f]{64}$/);
    expect(pin.ref(A)).not.toBe(
      new AccountPin({ key: Buffer.from("another-key-another-key-another-key-0001") }).ref(A),
    );
    expect(() => new AccountPin().ref(A)).toThrow();
  });

  test("a fixed account never changes", () => {
    const pin = new AccountPin({ fixed: A });
    pin.set(B);
    pin.set(undefined);
    expect(pin.current()).toBe(A);
  });
});

describe("resolvePinAtStart", () => {
  test("keeps the account that matches the pin and removes every other account", async () => {
    const pin = new AccountPin({ key: KEY });
    const { deps, unlinked, removed } = setup([B, A]);
    await resolvePinAtStart({ pin, ref: pin.ref(A), ...deps });
    expect(pin.current()).toBe(A);
    expect(unlinked).toEqual([B]);
    expect(removed).toEqual(["foreign"]);
  });

  test("a pin that matches no account removes all accounts and pins nothing", async () => {
    const pin = new AccountPin({ key: KEY });
    const { deps, unlinked } = setup([B]);
    await resolvePinAtStart({ pin, ref: pin.ref(A), ...deps });
    expect(pin.current()).toBeUndefined();
    expect(unlinked).toEqual([B]);
  });

  test("with no pin in the backend, any account on the bridge is removed", async () => {
    const pin = new AccountPin({ key: KEY });
    const { deps, unlinked } = setup([A]);
    await resolvePinAtStart({ pin, ref: undefined, ...deps });
    expect(unlinked).toEqual([A]);
    expect(pin.current()).toBeUndefined();
  });

  test("a fixed account is left alone", async () => {
    const pin = new AccountPin({ fixed: A, key: KEY });
    const { deps, unlinked } = setup([B]);
    await resolvePinAtStart({ pin, ref: undefined, ...deps });
    expect(unlinked).toEqual([]);
  });

  test("no log line holds a number", async () => {
    const pin = new AccountPin({ key: KEY });
    const { deps, lines } = setup([A, B]);
    await resolvePinAtStart({ pin, ref: pin.ref(A), ...deps });
    expect(lines.join("\n")).not.toContain("+1000");
  });
});
