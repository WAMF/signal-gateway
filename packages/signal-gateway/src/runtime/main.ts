#!/usr/bin/env bun
import { type RunningCell, startCell } from "./cell";

/**
 * The gateway entry point of the base image. It starts ONE cell from the environment. The image's
 * default start runs this file once, for one account. An app image that runs more than one cell starts this file once per cell,
 * each with its own `CELL_ID`, `CELL_DATA_DIR`, `CELL_BRIDGE_PORT` and `CELL_PROXY_PORT`. The process ends when signal-cli
 * ends, so the supervisor or the platform restarts the whole cell. Errors print a fixed name and code only.
 */

/**
 * The time limit of a shutdown. It covers one start-loop retry (5 s) plus the bridge stop (SIGTERM, then SIGKILL after 10 s).
 * `Bun.spawn` does not kill a child when the parent exits, so the process must not exit before signal-cli is stopped.
 */
const SHUTDOWN_LIMIT_MS = 20_000;

const abort = new AbortController();
const starting: Promise<RunningCell> = startCell(process.env, { signal: abort.signal });
let exiting = false;

const shutdown = async (code: number) => {
  if (exiting) return;
  exiting = true;
  abort.abort();
  // If the start fails, its catch block already stopped the bridge. If it succeeded (also after the abort), stop the cell.
  const stopped = starting.then(
    (cell) => cell.stop(),
    () => undefined,
  );
  await Promise.race([stopped.catch(() => undefined), Bun.sleep(SHUTDOWN_LIMIT_MS)]);
  process.exit(code);
};
process.on("SIGTERM", () => void shutdown(0));
process.on("SIGINT", () => void shutdown(0));

try {
  const cell = await starting;
  const code = await cell.ended;
  console.error(JSON.stringify({ event: "cell.bridge-exited" }));
  await shutdown(code);
} catch (error) {
  if (!exiting) {
    const name = error instanceof Error ? error.name : "Error";
    const code = error instanceof Error && "code" in error ? String((error as { code: unknown }).code) : undefined;
    console.error(JSON.stringify({ event: "cell.start-failed", error: name, ...(code ? { code } : {}) }));
    await shutdown(1);
  }
}
