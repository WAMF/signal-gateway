# signal-gateway

TypeScript building blocks for a Signal messenger gateway. An app uses them to send and receive Signal messages through a
[`signal-cli`](https://github.com/AsamK/signal-cli) daemon, and to connect that traffic to its own backend.

- `packages/signal-cli-client` (`@wamf/signal-cli-client`): a client for a `signal-cli` daemon. It sends and receives messages in Signal groups
  and, when the app turns it on, in one-to-one chats.
- `packages/signal-gateway` (`@wamf/signal-gateway`): the gateway core. It holds the send queue, the fail-closed rules,
  the heartbeat, duplicate removal and content-free logs. It talks to your backend only through the `ConnectorAdapter`
  interface that you write. A contract test suite and a fake adapter ship with it.
  It also has the `signal-gateway` command (`bin`): one `signal-cli` bridge, a token-checking proxy and the gateway, per
  Signal account.
- `runtime/`: an example `Dockerfile` for the command. No image is published. See [`runtime/README.md`](runtime/README.md).

**Owner:** the WeAreAIFirst maintainers.
The owner answers issues, reviews pull requests and ships security fixes.

## Status and limits

- The repository ships **source only**. No package and no image is published to a registry. You pin a git tag `vX.Y.Z`
  and build what you need from the source.
- The packages are ESM and TypeScript. Built `.d.ts` files resolve under `moduleResolution: "Bundler"`. `NodeNext`
  resolution is not supported yet.
- Bun cannot install one package from a git monorepo. Fetch the repository at a tag and link `packages/*` as workspaces,
  or vendor the folders.
- Files in one-to-one chats are not fetched.
- You need a Signal account for the gateway, and a `signal-cli` daemon (GPL-3.0, a separate program; this repository does
  not include it). The packages talk to it over HTTP. They do not link it.
- This is not an official Signal project. It is not made or endorsed by the owners of the Signal trademark.

## Install

Requirements: [Bun](https://bun.sh) (the version is pinned in the root `package.json` `packageManager` field) and, for the
consumer check, Node.js 22.

```sh
git clone --branch vX.Y.Z https://github.com/WAMF/signal-gateway.git   # a release tag, see CHANGELOG.md
cd signal-gateway
bun install --frozen-lockfile
bun run build      # builds dist/ for both packages
```

To use the packages in another Bun workspace, add the cloned `packages/signal-cli-client` and `packages/signal-gateway` folders as
workspaces of that project, or copy the built `dist/` folders. Pin the tag, not a branch.

## Quick start

1. Run a `signal-cli` daemon with its HTTP server on loopback, and link a Signal account. `runtime/Dockerfile` shows one way.
2. Write one adapter that implements `ConnectorAdapter` (`packages/signal-gateway/src/adapter.ts`). It connects the
   gateway to your backend: ingest, send queue, file upload, link queue and state.
3. Run the contract suite against your adapter. It runs under Bun, Vitest or Jest, because you pass the test functions:

```ts
import { describe, expect, test } from "bun:test";
import { createFakeAdapter, runAdapterContract } from "@wamf/signal-gateway/testing";

// The fake adapter passes the suite. Start from it.
runAdapterContract("fake adapter", createFakeAdapter, { describe, test, expect });
// Your adapter, in the mode your gateway runs in:
runAdapterContract("my adapter", makeHarness, { describe, test, expect }, { directMessages: true });
```

4. Start the gateway. The `signal-gateway` command (`packages/signal-gateway/src/runtime/main.ts`) starts one gateway cell
   from the environment and loads your adapter module from `ADAPTER_MODULE`. `runtime/smoke/adapter.js` is a minimal adapter module that needs no backend.

A runnable example with no account and no secrets: the contract suite against the fake adapter.

```sh
bun test --conditions @wamf/source packages/signal-gateway/src/fakeAdapter.test.ts
```

## How the pieces fit

1. The `signal-cli` daemon talks to Signal.
2. `@wamf/signal-cli-client` is the client of that daemon.
3. `@wamf/signal-gateway` is the gateway core. It uses the client.
4. Your project writes one adapter that implements `ConnectorAdapter`.

## Public API entry points

These come from `package.json` `exports` and `src/index.ts`.

`@wamf/signal-cli-client`:

- `@wamf/signal-cli-client` (`src/index.ts`): `SignalClient`, `BridgeTransport`, `BridgeAdmin`, the envelope mapping, the attachment
  rules, the sender-name cleaning, `toDataUri` and the types.
- `@wamf/signal-cli-client/fake`: `FakeTransport`, a fake transport for tests.
- `@wamf/signal-cli-client/testing`: test helpers (`ManualClock`, `flush`).
- `@wamf/signal-cli-client/live-check`: the logic of the manual live check against a real bridge (`packages/signal-cli-client/LIVE-CHECK.md`).
- `@wamf/signal-cli-client/attachment-rules`: the attachment rules.
- `@wamf/signal-cli-client/sender-name`: the sender-name cleaning.

`@wamf/signal-gateway`:

- `@wamf/signal-gateway` (`src/index.ts`): `Gateway`, `Receiver`, `ConnectorAdapter` and the link interfaces,
  `loadConfig`, the send and link workers, restart recovery, health file helpers, logger, key rotation and account pin code.
- `@wamf/signal-gateway/testing`: `runAdapterContract` (the contract test suite) and `createFakeAdapter`.

## Build shape

- `bun run build` builds both packages into `dist/`: ESM JavaScript from `bun build` (target `node`, dependencies stay
  external) and `.d.ts` files from `tsc -p tsconfig.build.json`.
- Each `exports` entry has three conditions: `@wamf/source` (the `.ts` source, for work inside this repo only), `types` and
  `import` (the built files). A consumer does not set `@wamf/source`, so it gets the built files.
- Inside this repo, `tsconfig.json` sets `customConditions: ["@wamf/source"]`, so typecheck and tests read the source and
  need no build first.

## Commands

Run these in the repo root.

```sh
bun install --frozen-lockfile
bun run typecheck
bun run test
bun run build
./consumer/check.sh   # after build: pack both packages, then check the tarballs in a TypeScript 5.8 project
```

## CI

`.github/workflows/ci.yml` runs on every pull request and on pushes to `main`:

- `check`: install, typecheck, test, build, then the release check (`scripts/release-check.ts`): one version for the repo,
  the MIT licence, and a `CHANGELOG.md` entry for the version.
- `contract`: the `ConnectorAdapter` contract suite, once with `DIRECT_MESSAGES=false` and once with `DIRECT_MESSAGES=true`.
- `consumer`: packs both packages, installs the tarballs in a TypeScript 5.8 project with a Convex-style tsconfig, loads
  every built entry point in Node, and runs the contract suite from the packed output.
- `image`: builds the example image from `runtime/Dockerfile` (no push) and runs `runtime/smoke/run.sh`.

## Release

The repo has one version. `packages/signal-cli-client` and `packages/signal-gateway` always have the same `version`, and
`CHANGELOG.md` has a `## [X.Y.Z]` entry for it. CI fails otherwise.

1. Change the version in the two `package.json` files and add the `CHANGELOG.md` entry, in one pull request into `main`.
2. After it merges and CI on `main` is green, push the tag `vX.Y.Z` on that merge commit.

`.github/workflows/release.yml` runs only on a tag `vX.Y.Z`. It publishes nothing. Its `release-gate` job refuses when the
tag is not the repo version, the tagged commit is not on `main`, or CI for that commit on `main` is not green. Do not pin a
tag whose gate is red.

## Contributing and security

- How to contribute: [`CONTRIBUTING.md`](CONTRIBUTING.md).
- How to report a security problem: [`SECURITY.md`](SECURITY.md). Do not open a public issue for it.
- A short guide for coding agents: [`AGENTS.md`](AGENTS.md). A machine-readable summary: [`llms.txt`](llms.txt).

## Licence

[MIT](LICENSE). `signal-cli` and `libsignal` have their own licences (GPL-3.0 and AGPL-3.0). This repository does not
include them; `runtime/Dockerfile` downloads `signal-cli` at build time. If you distribute an image that contains it, you
must follow its licence.

## One-to-one chats: the `directMessages` option

One flag, default `false`. With `false` an app stays groups only: the bridge transport drops each one-to-one message, the
receiver drops one with the fixed code `direct-off`, and a direct send fails with `direct-off` before any call. With `true`:

- The gateway reads `DIRECT_MESSAGES=true` and needs `PEER_MAP_FILE`, a file in the cell folder. `BridgeTransport`,
  `Receiver` and `SendWorker` take the same value as their `directMessages` option. The proxy calls `proxyAllowsSend` with
  the same value, so it passes a direct send only for one peer ACI.
- A one-to-one message is ingested as `conversation: { kind: "direct", ref }`. `ref` is the peer's ACI ref: a keyed hash of
  the peer ACI with `SENDER_REF_KEY`, equal to that person's `senderAciRef`. The app's thread key is `dm:<ref>`.
- The ref-to-recipient map (`PeerMap`) keeps the ACI behind each ref. Only the receiver writes it, from inbound messages. A
  peer who wrote a one-to-one message to the account may get a direct send. Every other ref fails with `peer-unknown`
  before any call, so the gateway never starts a direct chat. A group sender is kept as a quote author only.
- The map belongs to the linked account. The cell binds it with `bindPeerMapToPin(peers, pin)` after the start check. An
  unlink, or the link of another account, clears the map and its file, so a peer who wrote to one account never gets a
  direct send or a quote from the next one. The file keeps the keyed pin ref of its account (never the number). At start, a
  file of another account, or a file with no owner, is cleared.
- A send never leaves from an account other than the one it started with. Give `SendWorker` the same `pin`. Just before
  `client.send` the worker reads the pinned account and the target again. When either changed during the hold read, the
  `sending` marker or the file read, the row moves `sending` to `failed` with `account-changed`, and nothing is sent.
- For a direct send, `SendRecord.groupId` is the empty string `""` and `SendRecord.peerAci` is set. A reader written for the
  earlier shape that reads only `groupId` sees `""` for a direct send.
- When the map is full (`PEER_MAP_MAX_ENTRIES`), the author-only entry seen longest ago goes first. A direct entry goes only
  when every entry is direct, so group authors cannot push out a peer who wrote first.
- Files of a one-to-one message are not fetched (the bridge file read names a group). Each one is
  `file-not-shown` (`attachment-failed`).

Quotes: the receiver keeps the quoted timestamp and the author's ACI ref. A queued send with `quote` goes out as a Signal
quote when the gateway knows the author: the account itself, or a sender seen inbound. Otherwise the text goes with no quote
and the log has `quote-author-unknown`. An edit sends no quote.

Own-account ACI ref: a `Gateway` built with `senderRefKey` sends `{ accountAciRef }` with each heartbeat of a linked
account. It is the same hash as `senderAciRef`, so an app can tell when a sender is another account it runs. The ACI comes from the bridge `listAccounts` `uuid` field. A bridge that does not give it reports no ref.
A rotation of `SENDER_REF_KEY` changes every ref: clear the map (`PeerMap.clear`) in the same restart.
