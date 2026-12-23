import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { RpcError } from "@cafe/protocol/peer";
import { PROTOCOL_VERSION } from "@cafe/protocol/version";
import { installRoot } from "./paths.ts";
import { tarRelease } from "./release-tar.ts";

const run = promisify(execFile);

/** What `GET /api/release` answers (the cross-version contract, version.ts). */
export type ReleaseInfo = { version: string; protocolVersion: number; bytes: number; sha256: string };

/** The paths a checkout's release is built from: what the fingerprint covers. */
const BUILD_INPUTS = ["packages", "scripts", "skills", "claude-plugin", "package.json", "package-lock.json", "README.md", "README_zh.md", "LICENSE"];

/**
 * Round 171 (#27): the release this hub runs, as the tarball its children fetch (`cafe update follow`).
 *
 * - Running from a release (an npm install, or a release a Home applied): the package's own files,
 *   only what its package.json `files` lists plus package.json (never node_modules or what npm added).
 * - Running from a Git checkout: built on the first request with `build-release --build-id`, the web
 *   included and written into the build, never into the checkout. What runs is what the checkout held
 *   when this daemon started, so the start records a fingerprint of the build inputs (HEAD, the diff
 *   against it, untracked files, the installed dependencies); a checkout that changed since is refused
 *   (503) instead of serving code this hub does not run. Modules imported lazily later are what that
 *   start would load.
 *
 * Made once per daemon process (single flight) and cached as `<home>/release-cache/<version>.tgz`.
 */
export class ReleaseArtifact {
  private started?: Promise<string | undefined>;
  private pending?: Promise<ReleaseInfo & { file: string }>;
  /** Round 172 (#27 A2, review I11): one fingerprint run shared by the requests of the next 10 s. */
  private recent?: { at: number; value: Promise<string | undefined> };

  private readonly home: string;
  /** The version this daemon process runs: a release-tree hub serves only that (code review M1). */
  private readonly running: string;
  private readonly log: (message: string) => void;

  constructor(home: string, running: string, log: (message: string) => void) {
    this.home = home;
    this.running = running;
    this.log = log;
  }

  /** At daemon start (a TLS hub only): remember what this process runs. Asynchronous; never delays the start. */
  recordStart(): void {
    const install = installRoot();
    this.started = install?.kind === "checkout" ? this.checkoutState(install.root) : Promise.resolve(undefined);
  }

  /** The release and its file; RpcError `release_unavailable` (503) when it cannot honestly be served. */
  async get(): Promise<ReleaseInfo & { file: string }> {
    const install = installRoot();
    if (!install) throw unavailable("this hub cannot find the files it runs from");
    let atStart: string | undefined;
    if (install.kind === "checkout") {
      atStart = await (this.started ?? Promise.resolve(undefined));
      if (!atStart) throw unavailable("this hub could not read its checkout with git when its daemon started (see its daemon.log); restart it there (cafe daemon restart) to serve its release");
      const now = await this.currentFingerprint(install.root);
      if (now !== atStart) {
        this.pending = undefined;
        throw now ? changed() : uncheckable();
      }
    }
    this.pending ??= this.make(install, atStart).catch((error: unknown) => {
      this.pending = undefined;
      throw error;
    });
    return this.pending;
  }

  /**
   * The checkout's fingerprint now. Every child checks its hub's release after each handshake, so a hub
   * restart brings N requests at once: they share one git run, reused for 10 s.
   */
  private currentFingerprint(root: string): Promise<string | undefined> {
    const now = Date.now();
    if (!this.recent || now - this.recent.at > 10_000) {
      const run = { at: now, value: this.checkoutState(root) };
      this.recent = run;
      // Only an answer is shared: the next request checks again after a failure.
      void run.value.then((value) => { if (!value && this.recent === run) this.recent = undefined; });
    }
    return this.recent!.value;
  }

  /** The fingerprint, or undefined with the reason logged: a failed check is not a changed checkout. */
  private checkoutState(root: string): Promise<string | undefined> {
    return fingerprint(root).catch((error: unknown) => {
      this.log(`could not check this checkout's files: ${(error as Error).message}`);
      return undefined;
    });
  }

  private async make(install: { kind: "release" | "checkout"; root: string }, atStart?: string): Promise<ReleaseInfo & { file: string }> {
    const scratch = mkdtempSync(join(tmpdir(), "cafe-release-"));
    try {
      let tree = install.root;
      let include: (rel: string) => boolean;
      if (install.kind === "checkout") {
        tree = join(scratch, "package");
        await run(process.execPath, [join(install.root, "scripts", "build-release.mjs"), "--build-id", "--out", tree], { cwd: install.root, timeout: 300_000, maxBuffer: 16 * 1024 * 1024 });
        // The build takes seconds; a checkout edited meanwhile may have been half read.
        const after = await this.checkoutState(install.root);
        if (after !== atStart) throw after ? changed() : uncheckable();
        include = () => true;
      } else {
        const files = (JSON.parse(readFileSync(join(tree, "package.json"), "utf8")) as { files?: unknown }).files;
        const top = new Set(["package.json", ...(Array.isArray(files) ? files.filter((f): f is string => typeof f === "string") : [])]);
        include = (rel) => top.has(rel.split("/", 1)[0]!);
      }
      const pkg = JSON.parse(readFileSync(join(tree, "package.json"), "utf8")) as { version?: unknown; cafe?: { protocol?: unknown } };
      const version = typeof pkg.version === "string" ? pkg.version : undefined;
      if (!version) throw unavailable("this hub's release has no version");
      // A release reinstalled in place since this daemon started is not what runs here.
      if (install.kind === "release" && version !== this.running) throw changed();
      // The staged release must speak this process's protocol: anything else is not what runs here.
      const probe = join(scratch, "probe");
      mkdirSync(probe);
      const env: Record<string, string | undefined> = { ...process.env, CAFE_HOME: probe };
      delete env.CAFE_DAEMON;
      delete env.CAFE_TOKEN;
      const spoken = Number((await run(process.execPath, [join(tree, "bin", "cafe.js"), "protocol-version"], { env, timeout: 30_000 })).stdout.trim());
      if (spoken !== PROTOCOL_VERSION || (pkg.cafe?.protocol !== undefined && pkg.cafe.protocol !== PROTOCOL_VERSION)) {
        throw unavailable(`this hub's files speak protocol ${spoken}, but its daemon speaks ${PROTOCOL_VERSION}; restart it there (cafe daemon restart)`);
      }
      const bytes = await tarRelease(tree, include);
      const sha256 = createHash("sha256").update(bytes).digest("hex");
      const dir = join(this.home, "release-cache");
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      const file = join(dir, `${version}.tgz`);
      const tmp = `${file}.${process.pid}.tmp`;
      writeFileSync(tmp, bytes, { mode: 0o600 });
      renameSync(tmp, file);
      for (const old of readdirSync(dir)) if (old !== `${version}.tgz`) rmSync(join(dir, old), { force: true });
      this.log(`made the release children fetch: cafe ${version} (${bytes.length} bytes)`);
      return { version, protocolVersion: PROTOCOL_VERSION, bytes: bytes.length, sha256, file };
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  }
}

function unavailable(message: string): RpcError {
  return new RpcError("release_unavailable", message);
}

function changed(): RpcError {
  return unavailable("this hub's files changed since its daemon started; restart it there (cafe daemon restart) to serve them");
}

function uncheckable(): RpcError {
  return unavailable("this hub could not check its checkout's files just now (see its daemon.log); it checks again on the next request");
}

/** HEAD, the diff against it, the untracked inputs and the installed dependencies of a checkout. */
async function fingerprint(root: string): Promise<string> {
  const git = async (args: string[]) => (await run("git", args, { cwd: root, timeout: 20_000, maxBuffer: 256 * 1024 * 1024, encoding: "buffer" })).stdout as Buffer;
  const digest = createHash("sha256");
  digest.update(await git(["rev-parse", "HEAD"]));
  digest.update(await git(["diff", "HEAD", "--binary", "--", ...BUILD_INPUTS]));
  const untracked = (await git(["ls-files", "-o", "--exclude-standard", "-z", "--", ...BUILD_INPUTS])).toString("utf8").split("\0").filter(Boolean).sort();
  for (const rel of untracked) {
    digest.update(`${rel}\0`);
    try { digest.update(readFileSync(join(root, rel))); } catch { /* removed meanwhile: the name is still covered */ }
  }
  const deps = join(root, "node_modules", ".package-lock.json");
  if (existsSync(deps)) digest.update(readFileSync(deps));
  return digest.digest("hex");
}
