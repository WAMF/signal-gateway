import { createHash, randomBytes } from "node:crypto";
import { chmodSync, existsSync, lstatSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** The two secrets the gateway reads from files. Each name is the file name of a Docker secret. */
export const ROTATABLE = ["gateway_credential", "bridge_token"] as const;
/** One rotatable secret name. */
export type RotatableSecret = (typeof ROTATABLE)[number];

/** A rotation step failed. It carries a fixed code. */
export class RotationError extends Error {
  /** The error name. */
  override readonly name = "RotationError";
  constructor(
    /** The fixed code of the failure. */
    readonly code: string,
  ) {
    super(`Rotation failed: ${code}`);
  }
}

/** A new random secret, 32 bytes as hex. */
export const generateSecret = () => randomBytes(32).toString("hex");
/** The SHA-256 digest of a string, in hex. */
export const sha256Hex = (value: string) => createHash("sha256").update(value).digest("hex");

const nextPath = (dir: string, name: RotatableSecret) => join(dir, `${name}.next`);

/**
 * Step 1. Writes a new secret next to the live one as `<name>.next`, mode 0400, and returns its SHA-256 digest.
 * The digest is not a secret: for the gateway credential it is the value that the backend stores to check the credential.
 * The secret itself is never returned, printed or logged. A leftover `.next` stops the step, so two rotations cannot overlap.
 */
export function prepareRotation(dir: string, name: RotatableSecret, make: () => string = generateSecret): string {
  if (!ROTATABLE.includes(name)) throw new RotationError("unknown-secret");
  const path = nextPath(dir, name);
  if (existsSync(path)) throw new RotationError("rotation-already-prepared");
  const secret = make();
  writeFileSync(path, secret, { mode: 0o400, flag: "wx" });
  chmodSync(path, 0o400);
  return sha256Hex(secret);
}

/** Step 3, after the other side holds the new value. Moves `<name>.next` over the live file in one atomic rename. */
export function commitRotation(dir: string, name: RotatableSecret): void {
  if (!ROTATABLE.includes(name)) throw new RotationError("unknown-secret");
  const path = nextPath(dir, name);
  if (!existsSync(path)) throw new RotationError("nothing-prepared");
  renameSync(path, join(dir, name));
}

/** Step 0 and the last check: the file is a regular file, owned-readable only (no group or other bits), and not empty. */
export function checkSecretFile(path: string): string[] {
  const problems: string[] = [];
  let stat: ReturnType<typeof lstatSync>;
  try {
    stat = lstatSync(path);
  } catch {
    return ["missing"];
  }
  if (!stat.isFile()) problems.push("not-a-regular-file");
  if ((stat.mode & 0o077) !== 0) problems.push("group-or-other-access");
  if (stat.size === 0) problems.push("empty");
  return problems;
}
