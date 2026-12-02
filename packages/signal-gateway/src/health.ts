import { statSync, utimesSync, writeFileSync } from "node:fs";

/**
 * The container health probe has no port to call: the gateway has no inbound route. Instead the gateway touches this file
 * each time the backend takes a heartbeat, and the probe reads the file age. The file holds no data. It lives on a tmpfs.
 */
export const DEFAULT_HEALTH_FILE = "/tmp/gateway-healthy";
/** Four missed heartbeats (15 s each) make the container unhealthy. */
export const HEALTH_MAX_AGE_MS = 60_000;

/** The path of the health file, from the environment or the default. */
export const healthFile = (env: Record<string, string | undefined> = process.env) =>
  env.GATEWAY_HEALTH_FILE || DEFAULT_HEALTH_FILE;

/** Touch the health file with the current time. */
export function markHealthy(path = healthFile()): void {
  try {
    writeFileSync(path, "");
    utimesSync(path, new Date(), new Date());
  } catch {
    // The probe then reports unhealthy. The gateway keeps running.
  }
}

/** True when the file exists and is newer than `maxAgeMs`. */
export function isHealthy(path = healthFile(), now = Date.now(), maxAgeMs = HEALTH_MAX_AGE_MS): boolean {
  try {
    return now - statSync(path).mtimeMs <= maxAgeMs;
  } catch {
    return false;
  }
}
