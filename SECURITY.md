# Security policy

## Report a problem privately

Do not open a public issue, discussion or pull request for a security problem.

Use GitHub private vulnerability reporting: open the **Security** tab of this repository and click
**Report a vulnerability**. Only the maintainers see the report.

Put these in the report:

- the version or commit you tested,
- what an attacker can do, and the steps to show it,
- any log or output. Remove phone numbers, tokens, group IDs and message text first.

## What happens next

- The owner named in `README.md` (the WeAreAIFirst maintainers) reads the report and answers in the report thread.
- We fix the problem in a private fork when we can, then release a new tag and publish an advisory.
- We name you in the advisory if you want it.

## Supported versions

Only the latest release tag gets security fixes.

## Scope

In scope: the code in this repository (`packages/signal-cli-client`, `packages/signal-gateway`, `runtime/`).

Out of scope: `signal-cli`, `libsignal` and the Signal service. Report those to their own projects.

## Design notes for reporters

- The gateway opens no inbound port. The `signal-cli` HTTP server and the proxy listen on loopback only.
- The proxy refuses a call without the bridge token and forwards only the JSON-RPC methods that the gateway uses.
- Secrets come from files (`*_FILE` variables), never from the command line or the image.
- Logs hold no message text, phone number, group ID or secret.
