# Guide for coding agents

Read this before you change code in this repository.

## What this is

A Bun + TypeScript monorepo for a Signal messenger gateway. Source only: nothing is published to a registry.

- `packages/signal-cli-client` (`@wamf/signal-cli-client`): client for a `signal-cli` daemon (JSON-RPC over HTTP, server-sent events).
- `packages/signal-gateway` (`@wamf/signal-gateway`): gateway core behind the `ConnectorAdapter` interface
  (`src/adapter.ts`). Contract suite and fake adapter in `src/testing.ts`.
- `packages/signal-gateway/src/runtime/`: the `signal-gateway` command (bridge proxy, one cell per process). `runtime/`: an
  example `Dockerfile`.

## Commands

```sh
bun install --frozen-lockfile
bun run typecheck          # tsc --noEmit in every workspace
bun run test               # bun test --conditions @wamf/source in every workspace
bun run build
bun test ./scripts && bun scripts/release-check.ts
./consumer/check.sh        # after build
```

## Rules

- Inside the repo, imports resolve to source through the `@wamf/source` condition. Do not import from `dist/`.
- `packages/signal-gateway` must not import a backend SDK. `src/boundary.test.ts` enforces it.
- Fail closed: when state is unknown, do not send, and never resend an `unknown` send.
- No message text, phone number, group ID or secret in any log, error message or test snapshot. Tests use synthetic
  values only.
- A change to an exported type, an env name, a hash label or a stored value is breaking. Update `CHANGELOG.md`.
- The two `package.json` files share one version. The licence is MIT. `scripts/release-check.ts` checks both.
- Do not add a publish step. A release is a git tag on `main`.
