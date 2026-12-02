import type { CellConfig } from "./cellConfig";

/**
 * The signal-cli daemon of one cell. It keeps the account keys and data in the cell's signal-cli folder (`--config`), on the
 * volume. `HOME` and `XDG_DATA_HOME` also point into the cell folder, so signal-cli writes nothing outside it. The HTTP server
 * listens on loopback only; the cell's proxy is the only caller. `--scrub-log` keeps numbers and IDs out of its log.
 */
function signalCliArgs(cell: Pick<CellConfig, "signalCliDir" | "bridgePort">): string[] {
  return [
    "--config",
    cell.signalCliDir,
    "--scrub-log",
    "daemon",
    "--http",
    `127.0.0.1:${cell.bridgePort}`,
    "--no-receive-stdout",
    "--ignore-stories",
    "--ignore-avatars",
    "--ignore-stickers",
  ];
}

function signalCliEnv(cell: Pick<CellConfig, "dataDir">, env: Record<string, string | undefined>) {
  return { PATH: env.PATH ?? "/usr/local/bin:/usr/bin:/bin", HOME: cell.dataDir, XDG_DATA_HOME: cell.dataDir, TZ: "UTC" };
}

export interface RunningBridge {
  /** Resolves with the exit code when signal-cli ends. */
  exited: Promise<number>;
  stop(): Promise<void>;
}

export function startSignalCli(cell: CellConfig, env: Record<string, string | undefined>): RunningBridge {
  const child = Bun.spawn([cell.signalCliBin, ...signalCliArgs(cell)], {
    env: signalCliEnv(cell, env),
    stdin: "ignore",
    stdout: "inherit",
    stderr: "inherit",
  });
  return {
    exited: child.exited,
    async stop() {
      if (child.exitCode !== null) return;
      child.kill("SIGTERM");
      const done = await Promise.race([child.exited.then(() => true), Bun.sleep(10_000).then(() => false)]);
      if (!done) child.kill("SIGKILL");
      await child.exited;
    },
  };
}

/** Waits until signal-cli answers `/api/v1/check`. Throws after `timeoutMs`, when signal-cli exits, or when `signal` aborts. */
export async function waitForBridge(
  bridgePort: number,
  options: { timeoutMs?: number; intervalMs?: number; fetch?: typeof fetch; exited?: Promise<number>; signal?: AbortSignal } = {},
): Promise<void> {
  const fetchFn = options.fetch ?? fetch;
  const deadline = Date.now() + (options.timeoutMs ?? 120_000);
  let ended = false;
  void options.exited?.then(() => {
    ended = true;
  });
  while (Date.now() < deadline) {
    if (ended) throw new Error("bridge-exited");
    if (options.signal?.aborted) throw new Error("cell-start-cancelled");
    try {
      const answer = await fetchFn(`http://127.0.0.1:${bridgePort}/api/v1/check`, { signal: AbortSignal.timeout(2_000) });
      if (answer.ok) return;
    } catch {
      // Not up yet.
    }
    await Bun.sleep(options.intervalMs ?? 500);
  }
  throw new Error("bridge-start-timeout");
}
