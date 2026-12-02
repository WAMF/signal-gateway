# @wamf/signal-cli-client

Signal core library. It sends and receives messages in a Signal group, and in one-to-one chats when the `directMessages` option is on, through a `signal-cli` bridge. It knows nothing about the users or permissions of an app. See the [repository README](../../README.md) for the whole design.

- `SignalClient` adds the send rules to any `SignalTransport`: one send per action ID, per-group order, send status, reconnect, and stop on unlink or account mismatch.
- `BridgeTransport` talks to the bridge over JSON-RPC (HTTP) and server-sent events.
- `BridgeTransport` needs the `groupId` of the group it serves. It drops events from other groups and refuses sends to them.
- The bridge URL carries the service credential and message text. Use a private network or a loopback address. Do not use plain `http:` over a public network.
- Message text stays in memory. The library stores and logs no message body.
- The main entry (`@wamf/signal-cli-client`) exports the client, `BridgeTransport` and the types. Test helpers have their own entry points: `@wamf/signal-cli-client/fake` (the fake transport) and `@wamf/signal-cli-client/live-check` (the live check logic, see [LIVE-CHECK.md](LIVE-CHECK.md)).
- `BridgeTransport` asks the bridge `listAccounts` every 60 s while connected. No account, or another account, is an unlink. The event stream carries no unlink signal, so this check is the unlink signal. A rejected service credential (401, 403) stops the client.
- A send fails (`failed`) only when the bridge refuses it before any send. Every other error is `unknown`, and the client never resends. A group send that no recipient received is `unknown`.
- An action ID stays known for 7 days after its send record expires (24 h). A repeat in that time returns `unknown` and sends nothing. A repeat with another group or text throws `ActionIdConflictError`.
- `stop` settles queued sends as `failed` and drops their text. A queued send also expires after 5 minutes.
