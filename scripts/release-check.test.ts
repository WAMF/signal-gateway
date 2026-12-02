import { describe, expect, test } from "bun:test";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { releaseProblems } from "./release-check";

const repo = join(import.meta.dir, "..");
const DIRS = ["packages/signal-cli-client", "packages/signal-gateway"];

function copyRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), "release-check-"));
  for (const d of DIRS) cpSync(join(repo, d, "package.json"), join(dir, d, "package.json"), { recursive: true });
  cpSync(join(repo, "CHANGELOG.md"), join(dir, "CHANGELOG.md"));
  cpSync(join(repo, "LICENSE"), join(dir, "LICENSE"));
  return dir;
}
function edit(dir: string, rel: string, change: (pkg: Record<string, unknown>) => void) {
  const path = join(dir, rel, "package.json");
  const pkg = JSON.parse(readFileSync(path, "utf8"));
  change(pkg);
  writeFileSync(path, JSON.stringify(pkg));
}
function withRepo(fn: (dir: string) => void) {
  const dir = copyRepo();
  try {
    fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("release-check", () => {
  test("the repo as it is passes, and the tag of its version passes", () => {
    const { version, problems } = releaseProblems(repo);
    expect(problems).toEqual([]);
    expect(releaseProblems(repo, `v${version}`).problems).toEqual([]);
  });

  test("a tag that is not the repo version fails", () => {
    expect(releaseProblems(repo, "v9.9.9").problems.join()).toContain("does not match the repo version");
  });

  test("two versions in the repo fail", () =>
    withRepo((dir) => {
      edit(dir, "packages/signal-gateway", (p) => (p.version = "9.9.8"));
      expect(releaseProblems(dir).problems.join()).toContain("one version for the repo");
    }));

  test("a major bump with no CHANGELOG entry fails", () =>
    withRepo((dir) => {
      for (const d of DIRS) edit(dir, d, (p) => (p.version = "3.0.0"));
      expect(releaseProblems(dir).problems).toEqual(['CHANGELOG.md has no "## [3.0.0]" entry']);
      writeFileSync(join(dir, "CHANGELOG.md"), "# Changelog\n\n## [3.0.0]\n\n- break\n");
      expect(releaseProblems(dir).problems).toEqual([]);
    }));

  test("a missing CHANGELOG fails", () =>
    withRepo((dir) => {
      rmSync(join(dir, "CHANGELOG.md"));
      expect(releaseProblems(dir).problems).toEqual(["CHANGELOG.md is missing"]);
    }));

  test("a licence other than MIT fails, in each package", () =>
    withRepo((dir) => {
      edit(dir, "packages/signal-cli-client", (p) => (p.license = "UNLICENSED"));
      edit(dir, "packages/signal-gateway", (p) => delete p.license);
      expect(releaseProblems(dir).problems).toEqual([
        'packages/signal-cli-client: license must be "MIT", found "UNLICENSED"',
        'packages/signal-gateway: license must be "MIT", found undefined',
      ]);
    }));

  test("a missing LICENSE file fails", () =>
    withRepo((dir) => {
      rmSync(join(dir, "LICENSE"));
      expect(releaseProblems(dir).problems).toEqual(["LICENSE is missing"]);
    }));

  test("a package that is not private fails (source only)", () =>
    withRepo((dir) => {
      edit(dir, "packages/signal-cli-client", (p) => delete p.private);
      edit(dir, "packages/signal-gateway", (p) => (p.private = false));
      const out = releaseProblems(dir).problems;
      expect(out).toEqual([
        'packages/signal-cli-client: must be "private": true (source only, never published)',
        'packages/signal-gateway: must be "private": true (source only, never published)',
      ]);
    }));

  test("a publishConfig fails (source only)", () =>
    withRepo((dir) => {
      edit(dir, "packages/signal-gateway", (p) => (p.publishConfig = { registry: "https://npm.pkg.github.com" }));
      expect(releaseProblems(dir).problems).toEqual(["packages/signal-gateway: must have no publishConfig (source only)"]);
    }));
});
