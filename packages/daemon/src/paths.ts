import { existsSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Round 92 (#319 v9): where the pi extension and the `cafe` entry script are, split out of
 * `supervisor.ts` so the CLI can ask without loading the supervisor (and the daemon behind it).
 * This file sits in the same directory as `supervisor.ts`, and in the release both are in one
 * bundle, so the relative paths are unchanged.
 */
const here = dirname(fileURLToPath(import.meta.url));

export function defaultExtensionPath(): string {
  if (process.env.CAFE_PI_EXTENSION) return process.env.CAFE_PI_EXTENSION;
  // Published package: dist/cli.js sits next to dist/pi-extension.js.
  const bundled = join(here, "pi-extension.js");
  if (existsSync(bundled)) return bundled;
  try {
    return fileURLToPath(import.meta.resolve("@cafe/pi-extension"));
  } catch {
    return resolve(here, "../../pi-extension/src/cafe.ts");
  }
}

/** The `cafe` entry script: `bin/cafe.js` next to dist/ in the published package, else the workspace CLI package. */
export function defaultCliBin(): string {
  if (process.env.CAFE_CLI_BIN) return process.env.CAFE_CLI_BIN;
  const bundled = resolve(here, "../bin/cafe.js");
  if (existsSync(bundled)) return bundled;
  return resolve(here, "../../cli/bin/cafe.js");
}

/** The packaged probe first, then the repository copy for source runs. */
export function defaultProbeScript(): string | undefined {
  const candidates = [join(here, "readonly-runtime-probe.mjs"), resolve(here, "../../../scripts/readonly-runtime-probe.mjs")];
  return candidates.find((path) => {
    try { return statSync(path).isFile(); } catch { return false; }
  });
}

/**
 * Round 171 (#27): where this process's files come from. A release (`dist/` with `cli.js` next to the
 * package.json, the npm layout this file is bundled into) or a Git checkout (the repository with
 * `scripts/build-release.mjs`). A hub serves the one it runs to its children.
 */
export function installRoot(): { kind: "release" | "checkout"; root: string } | undefined {
  const release = resolve(here, "..");
  if (existsSync(join(here, "cli.js")) && existsSync(join(release, "package.json"))) return { kind: "release", root: release };
  const repo = resolve(here, "../../..");
  if (existsSync(join(repo, "scripts", "build-release.mjs"))) return { kind: "checkout", root: repo };
  return undefined;
}
