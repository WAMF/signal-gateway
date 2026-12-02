import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync } from "node:fs";
import { BridgeAdmin, BridgeTransport, SignalClient } from "@wamf/signal-cli-client";
import {
  AccountPin,
  AttachmentHandOff,
  bindPeerMapToPin,
  checkLinkAtStart,
  createLogger,
  filePeerMapStore,
  Gateway,
  GroupDirectory,
  type Logger,
  LinkWorker,
  loadConfig,
  markHealthy,
  PeerMap,
  receiverFromConfig,
  recoverAtStart,
  resolvePinAtStart,
  SendWorker,
} from "../index";
import { loadAdapter } from "./adapterModule";
import { type CellConfig, gatewayEnv, loadCellConfig } from "./cellConfig";
import { startProxy } from "./proxy";
import { type RunningBridge, startSignalCli, waitForBridge } from "./signalCli";
import { scheduleSweep } from "./sweep";

type Env = Record<string, string | undefined>;

/** The parts a test replaces. The defaults start the real signal-cli. */
export interface CellDeps {
  startBridge?: (cell: CellConfig, env: Env) => RunningBridge;
  waitForBridge?: (cell: CellConfig, bridge: RunningBridge) => Promise<void>;
  logger?: Logger;
  /** Aborted when the process must stop during the start, so the recovery and link-check loops end. */
  signal?: AbortSignal;
}

export interface RunningCell {
  cell: CellConfig;
  /** Resolves when the cell must end: signal-cli exited. The value is a process exit code. */
  ended: Promise<number>;
  stop(): Promise<void>;
}

/** The in-memory bridge token of this start. It never touches a disk. */
const GENERATED_TOKEN = "generated:bridge-token";

/**
 * Starts ONE cell: one signal-cli bridge, its proxy and one gateway, for one account. Every
 * value comes from `env`, so an app image can start more than one cell, each with its own `CELL_DATA_DIR`,
 * `CELL_BRIDGE_PORT` and `CELL_PROXY_PORT`. The app adapter is loaded from the known path. The start order keeps the
 * fail-closed rules of the core: send recovery and the link check finish before the send worker or the client start.
 */
export async function startCell(env: Env = process.env, deps: CellDeps = {}): Promise<RunningCell> {
  const cell = loadCellConfig(env);
  mkdirSync(cell.dataDir, { recursive: true, mode: 0o700 });
  mkdirSync(cell.signalCliDir, { recursive: true, mode: 0o700 });

  // Without `BRIDGE_TOKEN_FILE` the cell makes a new token at each start. Only this process holds it.
  const generated = env.BRIDGE_TOKEN_FILE ? undefined : randomBytes(32).toString("hex");
  const read = (path: string) =>
    path === GENERATED_TOKEN && generated !== undefined ? generated : readFileSync(path, "utf8");
  const config = loadConfig(gatewayEnv(cell, env, env.BRIDGE_TOKEN_FILE || GENERATED_TOKEN), read);
  const logger = deps.logger ?? createLogger();
  const key = Buffer.from(config.senderRefKey);

  const bridge = (deps.startBridge ?? startSignalCli)(cell, env);
  // The process ends when signal-cli ends. During the start, the recovery and link-check loops read this flag, so a bridge
  // that exits during the start ends the start too (and the supervisor can restart the cell).
  let bridgeEnded = false;
  void bridge.exited.then(() => {
    bridgeEnded = true;
  });
  let stopping = false;
  const cancelled = () => stopping || bridgeEnded || deps.signal?.aborted === true;
  const cancelledError = () => new Error(bridgeEnded ? "bridge-exited" : "cell-start-cancelled");
  const stopAll: (() => Promise<void> | void)[] = [() => bridge.stop()];
  const stopInOrder = async () => {
    stopping = true;
    for (const stop of stopAll.splice(0).reverse()) await Promise.resolve(stop()).catch(() => undefined);
  };
  try {
    await (
      deps.waitForBridge ??
      ((c, b) => waitForBridge(c.bridgePort, { exited: b.exited, ...(deps.signal ? { signal: deps.signal } : {}) }))
    )(cell, bridge);
    if (cancelled()) throw cancelledError();

    // The sweep touches only signal-cli files, so it starts as soon as the bridge is up, before the (maybe long) link check.
    const sweep = scheduleSweep({
      signalCliDir: cell.signalCliDir,
      maxAgeMs: cell.messageMaxAgeMs,
      intervalMs: cell.sweepIntervalMs,
      onRun: (result) => {
        if (result.deleted > 0) logger.log({ event: "sweep.done", count: result.deleted });
        if (result.failed > 0) logger.log({ event: "sweep.failed", count: result.failed });
      },
    });
    stopAll.push(() => sweep.stop());

    const proxy = startProxy({
      upstream: `http://127.0.0.1:${cell.bridgePort}`,
      token: config.bridgeToken,
      directMessages: config.directMessages,
      port: cell.proxyPort,
    });
    stopAll.push(() => proxy.stop());

    const adapter = await loadAdapter(cell.adapterModule, {
      config,
      cellId: cell.cellId,
      dataDir: cell.dataDir,
      env,
      logger,
    });

    const connection = {
      baseUrl: config.bridgeUrl,
      serviceToken: config.bridgeToken,
      ...(config.bridgePrivateHttpHost ? { privateHttpHost: config.bridgePrivateHttpHost } : {}),
    };
    const admin = new BridgeAdmin(connection);
    const groups = new GroupDirectory({ bridge: admin, key, logger });
    const transport = new BridgeTransport({
      ...connection,
      groupId: (groupId) => groups.known(groupId),
      directMessages: config.directMessages,
    });
    const client = new SignalClient({
      transport,
      ...(config.expectedAccount ? { expectedAccount: config.expectedAccount } : {}),
    });
    const gateway = new Gateway({
      client,
      state: adapter.state,
      groups,
      logger,
      senderRefKey: key,
      accountGone: async () => {
        try {
          return (await admin.listAccounts()).length === 0;
        } catch {
          return false;
        }
      },
      onRound: (heartbeatOk) => {
        if (heartbeatOk) markHealthy(cell.healthFile);
      },
    });
    const peers = new PeerMap(filePeerMapStore(config.peerMapFile ?? `${cell.dataDir}/peer-map.json`));
    const receiver = receiverFromConfig(config, {
      client,
      link: adapter.ingest,
      gateway,
      logger,
      groups,
      peers,
      handOff: new AttachmentHandOff({ source: admin, upload: adapter.upload, logger }),
    });
    const pin = new AccountPin({ ...(config.expectedAccount ? { fixed: config.expectedAccount } : {}), key });
    const sendWorker = new SendWorker({
      client,
      link: adapter.sendQueue,
      gateway,
      groups,
      logger,
      directMessages: config.directMessages,
      peers,
      senderRefKey: key,
      pin,
    });
    const linkWorker = new LinkWorker({ client, pin, bridge: admin, link: adapter.linkQueue, gateway, logger });

    // 1. No send may leave before recovery has moved every open send to `unknown`.
    if ((await recoverAtStart({ link: adapter.sendQueue, logger, cancelled })) === undefined) throw cancelledError();
    // 2. The client connects only to an account the app accepted (and, with no fixed account, to the pinned one).
    const check = await checkLinkAtStart({ link: adapter.linkQueue, bridge: admin, logger, cancelled });
    if (check === undefined) throw cancelledError();
    if (check === "accepted") {
      await resolvePinAtStart({
        pin,
        ref: adapter.linkQueue.accountRef?.(),
        bridge: admin,
        link: adapter.linkQueue,
        logger,
      });
      client.expectAccount(pin.current());
    } else if (check === "removed") {
      linkWorker.holdRejected();
    }
    // The peer map belongs to the account found now. An unlink or a link of another account clears it.
    stopAll.push(bindPeerMapToPin(peers, pin));

    receiver.start();
    stopAll.push(() => receiver.stop());
    stopAll.push(() => gateway.stop());
    await gateway.start({ holdClient: check !== "accepted" });
    sendWorker.start();
    stopAll.push(() => sendWorker.stop());
    linkWorker.start();
    stopAll.push(() => linkWorker.stop());
    const stopRefresh = adapter.watchRefresh(() => void gateway.refreshGroupsNow());
    stopAll.push(stopRefresh);

    logger.log({ event: "cell.started", state: check });
  } catch (error) {
    await stopInOrder();
    throw error;
  }

  return {
    cell,
    // signal-cli ending is never normal for a running cell, so the cell ends with an error code.
    ended: bridge.exited.then(() => 1),
    stop: stopInOrder,
  };
}
