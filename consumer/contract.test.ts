// CI only (consumer job). Runs the contract suite from the PACKED `@wamf/signal-gateway/testing` under `bun test`.
// It proves that the suite takes its runner from the caller and that the built JS works.
import { describe, expect, test } from "bun:test";
import { createFakeAdapter, runAdapterContract } from "@wamf/signal-gateway/testing";

for (const directMessages of [false, true]) {
  runAdapterContract(
    "fake adapter (packed)",
    () => createFakeAdapter({ directMessages }),
    { describe, test, expect },
    { directMessages },
  );
}
