# Changelog

All notable changes to `@wamf/signal-cli-client` and `@wamf/signal-gateway` are in this file. The repo has one version.
A release is a git tag `vX.Y.Z` on `main`; it publishes nothing to a registry (`.github/workflows/release.yml`).

Rules:

- Every version has a `## [X.Y.Z]` entry before its tag. CI (`scripts/release-check.ts`, `check` job) fails without it.
- A major bump (a change that breaks the contract of a package) lists each break and what an app must change.
- Versions follow [Semantic Versioning](https://semver.org/).

## [1.0.0]

The first public release.

- `@wamf/signal-cli-client`: a client for a `signal-cli` daemon. It sends and receives messages in Signal groups and, when
  the app turns it on, in one-to-one chats. It supports quotes, edits, deletes, native mentions and one attachment per send.
- `@wamf/signal-gateway`: the gateway core. It holds the send queue, the fail-closed rules, the heartbeat, duplicate removal
  and content-free logs. It talks to your backend only through the `ConnectorAdapter` interface that you write. A contract
  test suite and a fake adapter ship with it.
- `signal-gateway` command (`bin` of `@wamf/signal-gateway`): one `signal-cli` bridge, a token-checking proxy and the
  gateway, per Signal account. `signal-gateway-healthcheck` is its health probe.
- `runtime/Dockerfile`: an example image for the command. No image is published.
- Source only, under the MIT licence. Nothing is published to a registry. Pin a git tag `vX.Y.Z`.
