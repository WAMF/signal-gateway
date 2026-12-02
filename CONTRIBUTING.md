# Contributing

Thank you for your help. This file says how to propose a change.

## Before you start

- For a bug, open an issue with the steps to show it. Remove phone numbers, tokens, group IDs and message text.
- For a security problem, do not open an issue. Follow [`SECURITY.md`](SECURITY.md).
- For a large change, open an issue first, so that we can agree on the design.

## Set up

Install [Bun](https://bun.sh) at the version in the root `package.json` (`packageManager`). Then:

```sh
bun install --frozen-lockfile
bun run typecheck
bun run test
bun run build
./consumer/check.sh
```

All of these must pass before you open a pull request. CI runs them on every pull request.

## Rules for a change

- One topic for each pull request. Add or change tests for each change in behaviour.
- Keep the fail-closed rules: when the gateway is not sure, it does not send.
- Never log message text, phone numbers, group IDs or secrets. Tests use synthetic values only (for example numbers
  from `+1000000000x` or the reserved UK range `+447700900xxx`).
- A change to a public type or a stored value is a breaking change. Say so in the pull request and in `CHANGELOG.md`.
- A release changes the version in the two `package.json` files and adds a `CHANGELOG.md` entry (see `README.md`,
  "Release").

## Licence

By contributing, you agree that your contribution is licensed under the [MIT licence](LICENSE) of this repository.
