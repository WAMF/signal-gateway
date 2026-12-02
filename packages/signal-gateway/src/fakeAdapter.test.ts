import { describe, expect, test } from "bun:test";
import { createFakeAdapter, runAdapterContract } from "./testing";

/**
 * The contract suite runs in both `directMessages` modes. CI runs this file once with
 * `DIRECT_MESSAGES=false` and once with `DIRECT_MESSAGES=true`; with no value set, both modes run.
 */
const only = process.env.DIRECT_MESSAGES;
const modes = only === undefined || only === "" ? [false, true] : [only === "true"];

for (const directMessages of modes) {
  runAdapterContract("fake adapter", () => createFakeAdapter({ directMessages }), { describe, test, expect }, { directMessages });
}
