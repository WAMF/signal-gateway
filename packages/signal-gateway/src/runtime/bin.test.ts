import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dir, "..", "..");
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as {
  bin?: Record<string, string>;
  scripts?: Record<string, string>;
};

/** The `signal-gateway` command: the gateway entry points ship in this package, not in an image. */
describe("the signal-gateway command", () => {
  test("package.json has a bin entry for the gateway and for its health check", () => {
    expect(pkg.bin).toEqual({
      "signal-gateway": "./dist/bin/main.js",
      "signal-gateway-healthcheck": "./dist/bin/healthcheck.js",
    });
  });

  test("the build makes each bin file from its entry point", () => {
    expect(pkg.scripts?.build).toContain("./src/runtime/main.ts ./src/runtime/healthcheck.ts --outdir dist/bin");
  });

  test("the example image builds the command with the package build, not its own copy of the command", () => {
    const dockerfile = readFileSync(join(root, "..", "..", "runtime", "Dockerfile"), "utf8");
    expect(dockerfile).toContain("RUN bun run build\n");
    expect(dockerfile).toContain("COPY --from=build /src/packages/signal-gateway/dist/bin /app/runtime\n");
    expect(dockerfile).not.toContain("bun build ./src/runtime");
  });

  test("each entry point starts with a Bun shebang, so the bin file runs as a command", () => {
    for (const entry of ["main.ts", "healthcheck.ts"])
      expect(readFileSync(join(import.meta.dir, entry), "utf8").startsWith("#!/usr/bin/env bun\n"), entry).toBe(true);
  });
});
