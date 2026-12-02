# runtime: the `signal-gateway` command and an example image

A client uses the gateway in one of three ways:

1. Import the libraries `@wamf/signal-cli-client` and `@wamf/signal-gateway`, and start the parts in its own process.
2. Run the `signal-gateway` command (the `bin` entry of `@wamf/signal-gateway`) on a host that has `signal-cli`. It starts
   ONE cell from the environment and loads the adapter module from `ADAPTER_MODULE`.
3. Build its own container image. `runtime/Dockerfile` in this folder is an example. No image is published.

The adapter is set only by `ADAPTER_MODULE`. A client that builds an image takes `signal-cli` at the version and the
checksum that `runtime/Dockerfile` pins.

## What is here

The command lives in `packages/signal-gateway/src/runtime/`. This folder holds the example image only.

| Path | What it is |
|---|---|
| `packages/signal-gateway/src/runtime/main.ts` | The `signal-gateway` command. It starts ONE cell from the environment. |
| `packages/signal-gateway/src/runtime/cell.ts` | Starts one cell: the signal-cli bridge, the proxy, the app adapter and the gateway, in the fail-closed order. |
| `packages/signal-gateway/src/runtime/proxy.ts` | The bridge proxy. It checks the bridge token, forwards only the methods the gateway uses, and applies the send rule. |
| `packages/signal-gateway/src/runtime/sweep.ts` | The sweep of old message text on the gateway disk. |
| `packages/signal-gateway/src/runtime/adapterModule.ts` | Loads the app adapter module from `ADAPTER_MODULE`. |
| `packages/signal-gateway/src/runtime/cellConfig.ts` | Reads the per-cell environment variables. |
| `packages/signal-gateway/src/runtime/healthcheck.ts` | The `signal-gateway-healthcheck` command: the health probe of one cell. Exit 0 when healthy. |
| `runtime/start.sh` | The entry point of the example image. It prepares the cell folder on the volume, drops to the `bun` user and runs `main.js`. |
| `runtime/Dockerfile` | The example image. Build context: the repo root. |
| `runtime/smoke/` | The image smoke test (CI job `image`): a test adapter module and `run.sh`. |

## Run the command

```sh
bun install --frozen-lockfile && bun run build
export ADAPTER_MODULE=/path/to/your/adapter.js SIGNAL_CLI_BIN=/path/to/signal-cli
export CELL_DATA_DIR=/var/lib/signal-gateway/cells/default
packages/signal-gateway/dist/bin/main.js
```

In a project that depends on `@wamf/signal-gateway` (for example by linking `packages/*` of this repository as workspaces),
the package manager links the built command as `node_modules/.bin/signal-gateway`.

## Cells

A cell is one gateway and one signal-cli bridge for one Signal account, with its own data folder. One process
runs one cell. The example image's default start runs one cell. An app image can start more than one cell in one container: its
supervisor runs `/app/runtime/start.sh` once per cell, each with its own `CELL_ID`, `CELL_DATA_DIR`, `CELL_BRIDGE_PORT` and
`CELL_PROXY_PORT`. When signal-cli ends, the cell process ends with code 1, so the supervisor (or the platform) starts the
whole cell again.

Inside one cell:

1. signal-cli runs in daemon mode with its HTTP server on `127.0.0.1:$CELL_BRIDGE_PORT`. It has no authentication of its own.
2. The proxy listens on `127.0.0.1:$CELL_PROXY_PORT`. It refuses a call without the cell's bridge token, forwards only the
   JSON-RPC methods that `BridgeTransport` and `BridgeAdmin` call and the event stream, refuses a `send` that
   `proxyAllowsSend` refuses (the same `DIRECT_MESSAGES` value as the gateway), checks the `getAttachment` file id, and limits
   the body to 32 MiB.
3. The gateway calls the bridge only through the proxy (`BRIDGE_URL` is set to the cell's proxy).
4. The start order keeps the fail-closed rules of the core: send recovery, then the link check and the account pin, then the
   receiver, the gateway, the send worker and the link worker.

All cells in one container share loopback. A cell's proxy token is per cell, but all cells run in one container, so this gives
no isolation between cells.

## The app adapter module

The example image holds no app code. An app image copies its built adapter module to `/app/adapter/index.js`, or sets
`ADAPTER_MODULE`. The module exports `createAdapter`:

```ts
export function createAdapter(context: {
  config: GatewayConfig; // from loadConfig of @wamf/signal-gateway
  cellId: string;
  dataDir: string;
  env: Record<string, string | undefined>;
  logger: Logger;
}): ConnectorAdapter | Promise<ConnectorAdapter>;
```

The module brings its own dependencies (for example in `/app/adapter/node_modules`). The command bundle in `/app/runtime`
holds `@wamf/signal-cli-client`, `@wamf/signal-gateway` and `zod`. A missing module, a module without `createAdapter`, or an object that
is not a whole `ConnectorAdapter` stops the cell with a fixed code.

## Environment

Per cell (set by the supervisor for each cell; the defaults run one cell):

| Variable | Default | Meaning |
|---|---|---|
| `CELL_ID` | `default` | A label for logs and the health file. Lower-case letters, digits and `-`. Never a number or an account. |
| `CELL_DATA_DIR` | `/data/cells/default` | The cell folder on the volume. Absolute path. |
| `CELL_BRIDGE_PORT` | `8081` | The signal-cli HTTP port, on loopback. |
| `CELL_PROXY_PORT` | `8080` | The proxy port, on loopback. Must differ from the bridge port. |
| `GATEWAY_HEALTH_FILE` | `/tmp/signal-cell-<CELL_ID>.healthy` | The touch file of the health probe. Keep it outside the volume. |

For the gateway (read by `loadConfig` of `@wamf/signal-gateway`; the same for every cell of one app, except where the app
gives a cell its own value):

| Variable | Required | Meaning |
|---|---|---|
| `BACKEND_URL` | yes | The app backend URL. |
| `GATEWAY_CREDENTIAL_FILE` | yes | A file with the gateway credential. |
| `SENDER_REF_KEY_FILE` | yes | A file with the key for the event key, the sender ref and the ACI refs. At least 32 characters. |
| `BRIDGE_TOKEN_FILE` | no | A file with the proxy token. Without it, each start makes a new random token in memory only. |
| `BRIDGE_ACCOUNT` | no | A fixed account. Without it, the first accepted link pins the account. |
| `DIRECT_MESSAGES` | no | `true` or `false` (default). One-to-one chats. The gateway, the transport and the proxy read it. |

The cell sets `BRIDGE_URL` (its own proxy) and `PEER_MAP_FILE` (`$CELL_DATA_DIR/peer-map.json`) itself. A value set by the
operator is not used.

For the command:

| Variable | Default | Meaning |
|---|---|---|
| `ADAPTER_MODULE` | `/app/adapter/index.js` | The app adapter module. The only way to set the adapter. |
| `SIGNAL_CLI_BIN` | `/opt/signal-cli/bin/signal-cli` | The signal-cli binary (0.14.8, native build). |
| `MESSAGE_MAX_AGE_MS` | `3600000` (1 hour) | The sweep deletes message files older than this. At least 15 minutes (`FETCH_WINDOW_MS`). |
| `SWEEP_INTERVAL_MS` | `600000` (10 minutes) | How often the sweep runs. At least 1 minute. |

## Volume layout

In the example image, mount the volume at `/data`. Keys and account data live only on it, under the cell folder:

```
/data/
  cells/
    <CELL_ID>/                 mode 0700, owner bun
      signal-cli/              signal-cli --config: the account keys and data
        data/accounts.json
        data/<id>              the account file
        data/<id>.d/           the account database; msg-cache/ (swept)
        attachments/           received files (swept)
      peer-map.json            the ref-to-recipient map
```

- signal-cli runs with `--config $CELL_DATA_DIR/signal-cli`, and with `HOME` and `XDG_DATA_HOME` set to the cell folder, so it
  writes nothing outside it.
- Secrets (`GATEWAY_CREDENTIAL_FILE`, `SENDER_REF_KEY_FILE`, `BRIDGE_TOKEN_FILE`) are files outside the volume, for example
  files mounted under `/run/secrets`. They are never on the volume and never in the image.
- The gateway reads the secret files after `start.sh` drops to the `bun` user (uid 1000, gid 1000). The `bun` user must be
  able to read each secret file. A file owned by root with mode 0600 stops the cell at start. Give the file to uid 1000, or
  make it readable for it (for example mode 0644 in a folder that only the container can read).
- On SIGINT or SIGTERM, also during the start, the cell stops signal-cli before the process exits (at most 20 seconds). A
  child of `Bun.spawn` does not end with its parent, so give the cell this time: a stop timeout of at least 20 seconds on the host,
  and the same limit in an app supervisor. Otherwise an old signal-cli can keep the bridge port and the account lock of the cell.
- `start.sh` runs as root only to make the cell folder and give it to the `bun` user. Then it drops to `bun`.

## Sweep of old message text

signal-cli keeps message content on the disk in `attachments/` (received files) and in `data/<id>.d/msg-cache/` (messages it
could not handle yet). Every `SWEEP_INTERVAL_MS`, the cell deletes each file in these folders that is older than
`MESSAGE_MAX_AGE_MS`. The sweep never touches the account keys, the account database or the peer map. signal-cli prunes its own
message send log in the account database. The gateway itself writes no message text to the disk. The log shows a count only.

## Health

The gateway touches the cell's health file each time the app takes a heartbeat. `bun /app/runtime/healthcheck.js` (with the
cell's env) exits 0 when the file is newer than 60 seconds. The example image's `HEALTHCHECK` checks the default cell. A host that does not
run a Docker `HEALTHCHECK` runs the probe per cell.

## Build and test

```sh
bun run --filter '@wamf/signal-gateway' test           # includes the unit and two-cell tests of the command, with a fake bridge
docker build -f runtime/Dockerfile -t signal-gateway:local .
runtime/smoke/run.sh signal-gateway:local             # real signal-cli, two cells in one container
```

CI (`image` job) builds the image and runs the smoke test on every pull request. It does not push. The repo ships source only,
so no workflow publishes the image.
