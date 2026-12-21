import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import { PROTOCOL_UPGRADE_GUIDE, compareVersions } from "@cafe/protocol/version";
import { releaseTreeIdentity } from "./artifact.ts";
import { createMaintenanceScratch } from "./maintenance-lock.ts";
import { diskSchema, releasesDir, type UpdateState } from "./state.ts";

const run = promisify(execFile);

/** A release is at most this big (the hub client caps a download the same way). */
const MAX_RELEASE_BYTES = 64 * 1024 * 1024;

/** A release under `releases/<version>`, checked and ready for a handover (spec §3.2). */
export interface StagedRelease {
  version: string;
  protocol: number;
  /** The highest schema it opens (`cafe schema-version`). */
  schema: number;
  dir: string;
  handover: boolean;
  engines?: string;
}

/** Run a release's CLI (`bin`) in a scratch Home: never this Home's daemon, token, discovery or `current`. */
async function probeBin(bin: string, args: string[], scratch: string): Promise<string> {
  const env: Record<string, string | undefined> = { ...process.env, TMPDIR: scratch, TMP: scratch, TEMP: scratch, CAFE_HOME: scratch, CAFE_DISCOVERY: "0" };
  delete env.CAFE_DAEMON;
  delete env.CAFE_TOKEN;
  const { stdout } = await run(process.execPath, [bin, ...args], { cwd: scratch, env, encoding: "utf8", timeout: 30_000, killSignal: "SIGKILL", maxBuffer: 1024 * 1024 });
  return stdout.trim();
}
const probe = (dir: string, args: string[], scratch: string) => probeBin(resolve(dir, "bin", "cafe.js"), args, scratch);

/** What an installed cafe (its `bin/cafe.js`, run as itself) reports: its version and schema ceiling. */
export async function describeInstall(bin: string, scratchHome: string): Promise<{ version: string; schema: number }> {
  const scratch = createMaintenanceScratch(scratchHome, "cafe-probe-");
  try {
    const version = await probeBin(bin, ["--version"], scratch);
    const schema = Number(await probeBin(bin, ["schema-version"], scratch));
    if (!Number.isInteger(schema) || schema < 1) throw new Error(`the cafe at ${bin} did not report its schema`);
    return { version, schema };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

type Pkg = { name?: unknown; version?: unknown; engines?: { node?: unknown }; cafe?: { protocol?: unknown; handover?: unknown } };

/** What a staged directory says about itself, probed (its CLI) and declared (its package.json). */
export async function describeRelease(dir: string, scratchHome: string): Promise<StagedRelease> {
  const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as Pkg;
  const scratch = createMaintenanceScratch(scratchHome, "cafe-probe-");
  try {
    const version = await probe(dir, ["--version"], scratch);
    const protocol = Number(await probe(dir, ["protocol-version"], scratch));
    const schema = Number(await probe(dir, ["schema-version"], scratch));
    if (version !== pkg.version) throw new Error(`bad_package: package.json says ${String(pkg.version)}, its CLI says ${version}`);
    if (!Number.isInteger(protocol) || !Number.isInteger(schema) || schema < 1) throw new Error("bad_package: the release did not report its protocol and schema");
    return { version, protocol, schema, dir, handover: pkg.cafe?.handover === 1, ...(typeof pkg.engines?.node === "string" ? { engines: pkg.engines.node } : {}) };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

/**
 * Stage a release tarball into `releases/<version>` (today's `stageUpdate`, asynchronous: the daemon
 * keeps serving). Checks the checksum, the package name and files, and the protocol it must speak
 * (`apply`: this daemon's; a follow: the hub's). An identical release already staged is reused.
 */
export async function stageRelease(home: string, opts: { file: string; sha256?: string; protocol: number; ownProtocol: number }): Promise<StagedRelease & { warning?: string }> {
  const scratch = createMaintenanceScratch(home, "cafe-release-");
  try {
    const archive = join(scratch, "release.tgz");
    // Only a regular file of a release's size: never a device or a pipe that would block the daemon (review M6).
    const st = statSync(opts.file, { throwIfNoEntry: false });
    if (!st) throw new Error(`no such release file: ${opts.file}`);
    if (!st.isFile() || st.size > MAX_RELEASE_BYTES) throw new Error(`bad_package: ${opts.file} is not a release file (a regular file of at most 64 MB)`);
    copyFileSync(opts.file, archive);
    chmodSync(archive, 0o400);
    let warning: string | undefined;
    if (opts.sha256) {
      const actual = createHash("sha256").update(readFileSync(archive)).digest("hex");
      if (actual !== opts.sha256.toLowerCase()) throw new Error("checksum_mismatch: the release file does not match its checksum");
    } else {
      warning = "no --sha256 given; the release was not checksum-verified";
    }
    const unpacked = join(scratch, "package");
    mkdirSync(unpacked);
    await run("tar", ["-xzf", archive, "-C", unpacked, "--strip-components=1"]);
    chmodSync(unpacked, 0o700);
    const pkg = JSON.parse(readFileSync(join(unpacked, "package.json"), "utf8")) as Pkg;
    if (pkg.name !== "@blrbiran/cafe") throw new Error(`bad_package: expected @blrbiran/cafe, got ${String(pkg.name ?? "(none)")}`);
    if (typeof pkg.version !== "string" || !/^\d+\.\d+\.\d+[a-zA-Z0-9.+-]*$/.test(pkg.version)) throw new Error(`bad_version: ${String(pkg.version ?? "(none)")}`);
    for (const f of ["package.json", "bin/cafe.js", "dist/cli.js", "web/index.html"]) {
      if (!statSync(join(unpacked, f), { throwIfNoEntry: false })?.isFile()) throw new Error(`bad_package: missing file ${f}`);
    }
    // One hash of the tree (code review I5: the daemon keeps serving meanwhile, so no repeated full-tree work).
    const identity = releaseTreeIdentity(unpacked);
    const described = await describeRelease(unpacked, home);
    // A protocol change cannot be applied Host by Host in place: a Host on the new protocol refuses
    // every peer still on the old one (#319 v10, review I6). A follow brings the hub's protocol.
    if (described.protocol !== opts.protocol) {
      throw new Error(opts.protocol === opts.ownProtocol
        ? `protocol_mismatch: the release speaks protocol ${described.protocol}, this cafe speaks ${opts.ownProtocol}, so \`cafe update apply\` will not install it. On a machine that uses a hub, cafe update follow installs the hub's release; see ${PROTOCOL_UPGRADE_GUIDE}.`
        : `protocol_mismatch: the release speaks protocol ${described.protocol}, but its hub said ${opts.protocol}; it was not installed`);
    }
    const dir = join(releasesDir(home), pkg.version);
    publishRelease(unpacked, dir, identity);
    return { ...described, dir, ...(warning ? { warning } : {}) };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

/**
 * Put a checked tree at `releases/<version>`: reuse one already there with the same identity (the same
 * release staged before), refuse a different one, else copy into a private sibling and rename it in.
 */
function publishRelease(unpacked: string, target: string, identity: string): void {
  if (lstatSync(target, { throwIfNoEntry: false })) {
    let same = false;
    try { same = releaseTreeIdentity(target) === identity; } catch { /* unreadable: a conflict */ }
    if (!same) throw new Error(`release_conflict: ${target} already exists with other contents`);
    return;
  }
  mkdirSync(dirname(target), { recursive: true });
  const staging = mkdtempSync(join(dirname(target), ".staging-"));
  try {
    cpSync(unpacked, staging, { recursive: true, verbatimSymlinks: true });
    renameSync(staging, target);
  } catch (error) {
    rmSync(staging, { recursive: true, force: true });
    throw error;
  }
}

/** `>=22.19` / `>=22.19.0` → whether `node` satisfies it. Other forms are not checked (accepted). */
export function satisfiesEngine(range: string | undefined, node = process.versions.node): boolean {
  const min = range && /^\s*>=\s*v?(\d+(?:\.\d+){0,2})\s*$/.exec(range)?.[1];
  return !min || compareVersions(node, min.split(".").concat(["0", "0"]).slice(0, 3).join(".")) >= 0;
}

/**
 * Before anything stops (spec §3.2): the release can take a handover, open this database, and run on
 * this Node. Throws `preflight_failed: …` with the reason.
 */
export function preflight(home: string, release: StagedRelease): void {
  if (!release.handover) throw new Error(`preflight_failed: cafe ${release.version} predates in-place updates; install it by hand (npm install -g @blrbiran/cafe@${release.version}) or roll back offline (cafe daemon stop, then cafe update rollback)`);
  const schema = diskSchema(join(home, "cafe.db"));
  if (schema !== undefined && release.schema < schema) throw new Error(`preflight_failed: this database is at schema ${schema} and cafe ${release.version} opens at most ${release.schema}`);
  if (!satisfiesEngine(release.engines)) throw new Error(`preflight_failed: cafe ${release.version} needs Node ${release.engines}, this daemon runs ${process.versions.node}`);
}

/**
 * After a promotion (spec §3.2): keep `releases/` and `backups/<v>-pre-update` only for `current`,
 * `lastGood` and `previousGood`. A release is ~6 MB and a child of a checkout hub gets one per hub change.
 */
export function collectReleases(home: string, state: Pick<UpdateState, "current" | "lastGood" | "previousGood">): string[] {
  const keep = new Set([state.current, state.lastGood, state.previousGood].filter((v): v is string => !!v));
  const removed: string[] = [];
  const dir = releasesDir(home);
  for (const name of existsSync(dir) ? readdirSync(dir) : []) {
    if (name.startsWith(".") || keep.has(name)) continue;
    rmSync(join(dir, name), { recursive: true, force: true });
    removed.push(name);
  }
  const backups = join(home, "backups");
  for (const name of existsSync(backups) ? readdirSync(backups) : []) {
    const m = /^(.+)-pre-update(?:-[A-Za-z0-9]+)?$/.exec(name);
    if (m && !keep.has(m[1]!)) rmSync(join(backups, name), { recursive: true, force: true });
  }
  return removed;
}
