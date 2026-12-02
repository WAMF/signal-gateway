#!/usr/bin/env bash
# Consumer check (CI job "consumer"). Packs both packages, installs the tarballs in a clean TypeScript 5.8 project with the
# Convex tsconfig, then typechecks, loads the built JS in Node and runs the contract suite from the packed output.
# Run it from the repo root after `bun run build`.
set -euo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"
packs="$(mktemp -d)"
(cd "$root/packages/signal-cli-client" && bun pm pack --destination "$packs" --quiet)
(cd "$root/packages/signal-gateway" && bun pm pack --destination "$packs" --quiet)
cd "$root/consumer"
rm -rf node_modules package-lock.json
# One install: the tarballs and the devDependencies. The connector tarball needs `@wamf/signal-cli-client` at its exact version, and the
# signal tarball beside it gives that version, so npm never asks a registry for it.
npm install --no-audit --no-fund --no-save "$packs"/wamf-signal-cli-client-[0-9]*.tgz "$packs"/wamf-signal-gateway-[0-9]*.tgz
npx tsc --version
npx tsc --noEmit -p backend/convex/tsconfig.json
node smoke.mjs
bun test ./contract.test.ts
