// CI only (consumer job). Node loads every built entry point as plain ESM. It catches a missing file, a bad import path
// or a Bun-only API in the built JS.
const entries = [
  "@wamf/signal-cli-client",
  "@wamf/signal-cli-client/fake",
  "@wamf/signal-cli-client/testing",
  "@wamf/signal-cli-client/live-check",
  "@wamf/signal-cli-client/attachment-rules",
  "@wamf/signal-cli-client/sender-name",
  "@wamf/signal-gateway",
  "@wamf/signal-gateway/testing",
];
for (const entry of entries) {
  const mod = await import(entry);
  if (Object.keys(mod).length === 0) throw new Error(`${entry} has no exports`);
}
// One class reached through two entry points must be the same class, so `instanceof` works across them.
const main = await import("@wamf/signal-cli-client");
const rules = await import("@wamf/signal-cli-client/attachment-rules");
if (main.checkBytes !== rules.checkBytes) throw new Error("attachment-rules is a second copy of the main entry point");
console.log(`ok: ${entries.length} entry points load in Node ${process.version}`);
