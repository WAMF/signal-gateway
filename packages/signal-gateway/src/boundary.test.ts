import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dir, "..");
/** Every `.ts` file under `src`, at any depth, as a path relative to `src`. */
const files = (readdirSync(join(root, "src"), { recursive: true }) as string[]).filter((f) => f.endsWith(".ts"));
/** The core: every file except the `signal-gateway` command in `src/runtime`, which runs the bridge proxy server. */
const coreFiles = files.filter((f) => !f.startsWith("runtime/"));
/** `from "x"`, `import "x"`, `import("x")` and `require("x")`. */
const IMPORT = /(?:from|import|require)\s*\(?\s*["']([^"']+)["']/g;
const FORBIDDEN = /^convex(\/|$)|apps\/|services\//;

/** The import specifiers of a file that cross the package boundary. */
function violations(code: string): string[] {
  const found: string[] = [];
  for (const match of code.matchAll(IMPORT)) {
    const specifier = match[1] ?? "";
    if (FORBIDDEN.test(specifier) || (specifier.startsWith("@wamf/") && !/^@wamf\/signal-cli-client(\/|$)/.test(specifier)))
      found.push(specifier);
  }
  return found;
}

/** The package boundary. */
describe("the generic core imports no project backend", () => {
  test("no file imports `convex/*`, or the apps and services of a project", () => {
    expect(files.length).toBeGreaterThan(0);
    // This file holds the forbidden forms as fixture text, so it is not scanned.
    for (const file of files.filter((f) => f !== "boundary.test.ts"))
      expect(violations(readFileSync(join(root, "src", file), "utf8")), file).toEqual([]);
  });

  test("the check fails on every form of a forbidden import (fixture)", () => {
    for (const code of [
      'import { x } from "convex/server";',
      'import "convex/browser";',
      'const c = require("convex/server");',
      "const c = require('convex');",
      'const c = await import("../../apps/web/foo");',
      'export * from "../../../services/signal-gateway/src/x";',
    ])
      expect(violations(code), code).not.toEqual([]);
    expect(
      violations('import { a } from "./local"; const b = require("node:fs"); import "@wamf/signal-cli-client/testing";'),
    ).toEqual([]);
  });

  test("package.json depends on no `convex` package", () => {
    const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as Record<
      string,
      Record<string, string> | undefined
    >;
    const names = Object.keys({
      ...pkg.dependencies,
      ...pkg.devDependencies,
      ...pkg.peerDependencies,
    });
    expect(
      names.filter((n) => n === "convex" || n.startsWith("@convex") || (n.startsWith("@wamf/") && n !== "@wamf/signal-cli-client")),
    ).toEqual([]);
  });

  test("the core opens no server (no inbound route)", () => {
    expect(coreFiles.length).toBeLessThan(files.length);
    for (const file of coreFiles.filter((f) => !f.endsWith(".test.ts"))) {
      const code = readFileSync(join(root, "src", file), "utf8");
      expect(code, file).not.toMatch(
        /Bun\.serve|createServer|\.listen\(|node:http|node:https|node:net|node:dgram|WebSocketServer/,
      );
    }
  });
});
