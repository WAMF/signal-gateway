# @wamf/signal-gateway

The generic Signal gateway core. Any project can use it. It holds the send queue, the fail-closed rule, the heartbeat,
duplicate removal, content-free logs and the kill switch.

- The core imports nothing from `convex/*` and nothing from app code. `src/boundary.test.ts` proves it.
- A project writes one `ConnectorAdapter` (`src/adapter.ts`) for its own backend. This repository holds no backend adapter.
- `@wamf/signal-gateway/testing` has the contract suite (`runAdapterContract`) and a fake adapter. Run the suite against
  every adapter, and pass your runner: `runAdapterContract(name, makeHarness, { describe, test, expect })`. See
  `src/fakeAdapter.test.ts` for an example.
- The core has no inbound route: it opens no port and no server.
- Config: `loadConfig` reads the backend URL from the env name `BACKEND_URL` as `backendUrl`. Any backend can use it.

See the [repository README](../../README.md) and [`runtime/README.md`](../../runtime/README.md) for the design and the
environment.
