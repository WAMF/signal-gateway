// Release check (source only). CI runs it on every pull request and push (`check` job); the
// release workflow runs it again with the tag. The repo ships source only and publishes nothing to a registry. It fails when:
// - the two packages do not have one version (one version for the repo);
// - a package is not `"license": "MIT"`, or the root LICENSE file is missing;
// - a package is not `"private": true`, or has a `publishConfig` (so nothing can be published by mistake);
// - CHANGELOG.md has no `## [<version>]` entry for that version (so a major bump, like every bump, needs an entry);
// - with `--tag vX.Y.Z`: the tag does not equal `v<version>`.
// Usage: bun scripts/release-check.ts [--tag vX.Y.Z] [--root <dir>]
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const PACKAGES = ["packages/signal-cli-client", "packages/signal-gateway"] as const;
const SEMVER = /^\d+\.\d+\.\d+$/;

type Pkg = { name?: string; version?: string; license?: string; private?: boolean; publishConfig?: unknown };

export function releaseProblems(root: string, tag?: string): { version?: string; problems: string[] } {
  const problems: string[] = [];
  const read = (dir: string): Pkg => JSON.parse(readFileSync(join(root, dir, "package.json"), "utf8")) as Pkg;
  const versions = new Map<string, string | undefined>();
  for (const dir of PACKAGES) {
    const pkg = read(dir);
    versions.set(`${pkg.name ?? dir}`, pkg.version);
    if (pkg.private !== true) problems.push(`${dir}: must be "private": true (source only, never published)`);
    if (pkg.publishConfig !== undefined) problems.push(`${dir}: must have no publishConfig (source only)`);
  }
  for (const dir of PACKAGES) {
    const license = read(dir).license;
    if (license !== "MIT") problems.push(`${dir}: license must be "MIT", found ${JSON.stringify(license)}`);
  }
  if (!existsSync(join(root, "LICENSE"))) problems.push("LICENSE is missing");
  const distinct = [...new Set(versions.values())];
  if (distinct.length !== 1 || distinct[0] === undefined) {
    problems.push(`one version for the repo: found ${[...versions].map(([n, v]) => `${n}@${v}`).join(", ")}`);
    return { problems };
  }
  const version = distinct[0];
  if (!SEMVER.test(version)) problems.push(`version ${version} is not X.Y.Z`);
  const changelogPath = join(root, "CHANGELOG.md");
  if (!existsSync(changelogPath)) {
    problems.push("CHANGELOG.md is missing");
  } else {
    const heading = new RegExp(`^## \\[${version.replaceAll(".", "\\.")}\\]`, "m");
    if (!heading.test(readFileSync(changelogPath, "utf8"))) problems.push(`CHANGELOG.md has no "## [${version}]" entry`);
  }
  if (tag !== undefined && tag !== `v${version}`) problems.push(`tag ${tag} does not match the repo version v${version}`);
  return { version, problems };
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const opt = (name: string) => {
    const i = args.indexOf(name);
    return i >= 0 ? args[i + 1] : undefined;
  };
  const { version, problems } = releaseProblems(opt("--root") ?? process.cwd(), opt("--tag"));
  if (problems.length > 0) {
    for (const p of problems) console.error(`release-check: ${p}`);
    process.exit(1);
  }
  console.log(`release-check: ok, version ${version}`);
  // The release workflow reads this line from GITHUB_OUTPUT.
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `version=${version}\n`);
}
