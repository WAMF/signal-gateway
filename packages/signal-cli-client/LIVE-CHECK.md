# Live check (maintainer only)

One synthetic text goes out to a test group. One synthetic text comes back in. Both pass through a local bridge. This checks the bridge, the token gate and `BridgeTransport` with a real linked account. It does not use `SignalClient`, so it does not check the send rules (action ID, order, status). The fake tests cover those.

**Run this only when a maintainer is present.** It sends a real Signal message. The script refuses to run unless two gates are set. The check is manual. It is not part of CI.

## Rules

- The bridge must run on this machine: a `signal-cli` daemon with the bridge proxy on loopback, for example one cell of the runtime image (see [`runtime/README.md`](../../runtime/README.md)) with the proxy port published to `127.0.0.1` only. The script refuses any `BRIDGE_URL` that is not `http` on `127.0.0.1`, `localhost` or `[::1]`.
- Synthetic text only. No real message, contact or number.
- Use a TEST account and a TEST group only. The test group has two members: the linked test account and the maintainer's test device.
- The script prints the marker and the result only. It prints no token, group id, number or group message. Do not paste the group id or the token in chat, issues or pull requests.
- Keep the bridge log level at its default. Do not turn on debug logs for this run.
- Do not type the token in the shell as plain text (see "Set the token"). The token controls the linked account.

## Before you start

1. Start the bridge and its proxy on loopback.
2. Link the test account to the bridge. Use the device name that the bridge shows, so you can find the link on the test device later.
3. Make a test group with the linked account and the test device. Name it so nobody mistakes it for a real group.

## Set the token

Read the proxy token without it going into shell history. Run this in the shell you use for the whole check:

```sh
read -rs BRIDGE_SERVICE_TOKEN   # paste the proxy token, then press Enter
export BRIDGE_SERVICE_TOKEN
```

## Get the group id

The group id is not a secret from the bridge, but keep it out of shared places. Run:

```sh
curl -s -H "Authorization: Bearer $BRIDGE_SERVICE_TOKEN" -H 'Content-Type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"listGroups","params":{}}' \
  http://127.0.0.1:8080/api/v1/rpc \
  | jq -r '.result[] | select(.name=="<test group name>") | .id'
```

The filter prints the `id` of the test group only. Do not run `listGroups` without the filter: the raw answer lists the member numbers of every group. Copy the `id` value only. If nothing prints, check the group name.

## Run

From `packages/signal-cli-client`:

```sh
export LIVE_CHECK_GROUP_ID=<test group id>
export LIVE_CHECK_CONFIRM=maintainer-is-present
bun run live-check --maintainer-is-present
```

Optional: `BRIDGE_URL` (default `http://127.0.0.1:8080`) and `LIVE_CHECK_REPLY_TIMEOUT_SECONDS` (default 180, range 10 to 600).

## What happens

1. The script prints a marker, for example `SYNTH-1791400000-4821`.
2. It sends `Gateway live check <marker> send` to the test group.
3. **The maintainer types this exact text on the test device, in the test group**: `Gateway live check <marker> reply`. Use the marker the script printed. The script waits for it.
4. The script prints `sent`, `received` and `outcome`, then exits.

| Outcome | Exit code | Meaning |
|---|---|---|
| `pass` | 0 | Sent and received. |
| `no-reply` | 1 | Sent, but the reply did not come in time. Check the group and run again with a new marker. |
| `send-unknown` | 1 | The bridge did not answer the send. The text may be in the group. The script never resends. Look at the group before you run again. |
| `refused` | 1 | The bridge refused the token (401 or 403), at connect or at send. Check `BRIDGE_SERVICE_TOKEN`. If it was at send, the text did not go out. |
| `send-failed` | 1 | The send did not happen. Check the group id. |
| `stream-lost` | 1 | The event stream broke after the send. The send text may be in the group. Look at the group and at the bridge logs before you run again with a new marker. |
| `unlinked` | 1 | The account is not linked. Link it again. |
| `connect-failed` | 1 | The bridge is not reachable, or the stream broke before the send. Nothing was sent. |

Exit code 2 means a gate or setting is wrong. Nothing was sent.

## After the run

1. Check that the bridge stored no message text: list the files in the bridge data folder and search them for the marker. Record the marker and the file names only, never a number or a message.
2. On the test device, open the Signal app, go to Linked devices and remove the bridge device. Do this before you delete the bridge data.
3. Delete the test state of the bridge when you finish.
4. Unset the variables: `unset BRIDGE_SERVICE_TOKEN LIVE_CHECK_GROUP_ID LIVE_CHECK_CONFIRM`.

## Notes

- The token gives full control of the linked account. Treat it as the account password.
- If a run shows a difference in the event format, fix `src/bridge.ts` with a fake test first.
