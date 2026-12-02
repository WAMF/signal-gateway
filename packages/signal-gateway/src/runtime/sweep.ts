import { type Dirent, readdirSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";

/**
 * The sweep of old message text on the gateway disk. signal-cli keeps message content in two
 * places in the cell's signal-cli folder:
 * - `attachments/`: every received file. The gateway fetches a file within `FETCH_WINDOW_MS` and hands it to the app, so an
 *   older file is only a copy.
 * - `data/<account>.d/msg-cache/`: received messages that signal-cli could not handle yet, kept to try again.
 * The sweep deletes each file in these folders that is older than the maximum age. It never touches keys, the account
 * database or the peer map. signal-cli prunes its own message send log in the account database.
 */

export interface SweepResult {
  /** Files deleted. */
  deleted: number;
  /** Files that could not be read or deleted. They are tried again at the next run. */
  failed: number;
}

/** The folders, inside a signal-cli data folder, that hold message content. */
export function messageFolders(signalCliDir: string): string[] {
  const folders = [join(signalCliDir, "attachments")];
  const data = join(signalCliDir, "data");
  for (const entry of list(data)) {
    if (entry.isDirectory() && entry.name.endsWith(".d")) folders.push(join(data, entry.name, "msg-cache"));
  }
  return folders;
}

function list(dir: string): Dirent[] {
  try {
    return readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
}

/** Deletes files older than `maxAgeMs` under each folder, at any depth. Empty sub-folders stay; signal-cli reuses them. */
export function sweepFolders(folders: string[], maxAgeMs: number, now: number = Date.now()): SweepResult {
  const result: SweepResult = { deleted: 0, failed: 0 };
  const visit = (dir: string) => {
    for (const entry of list(dir)) {
      const path = join(dir, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        visit(path);
        continue;
      }
      if (!entry.isFile()) continue;
      try {
        if (now - statSync(path).mtimeMs <= maxAgeMs) continue;
        rmSync(path, { force: true });
        result.deleted += 1;
      } catch {
        result.failed += 1;
      }
    }
  };
  for (const folder of folders) visit(folder);
  return result;
}

export interface SweepSchedule {
  stop(): void;
}

/** Runs the sweep at once and then every `intervalMs`. `onRun` gets the counts only. */
export function scheduleSweep(options: {
  signalCliDir: string;
  maxAgeMs: number;
  intervalMs: number;
  onRun: (result: SweepResult) => void;
  now?: () => number;
}): SweepSchedule {
  const now = options.now ?? Date.now;
  const run = () => options.onRun(sweepFolders(messageFolders(options.signalCliDir), options.maxAgeMs, now()));
  run();
  const timer = setInterval(run, options.intervalMs);
  timer.unref?.();
  return { stop: () => clearInterval(timer) };
}
