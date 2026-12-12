import { closeSync, constants, existsSync, fstatSync, openSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { lockServiceJob, observeServiceJob, safeAccountHome, serviceJob, type ServiceJobObservation, type ServiceJobOptions, type ServiceJobRunner } from "./service-job.ts";
import { CliError } from "./errors.ts";
import { configPath, loadConfig, replaceConfigBytes, saveConfig } from "../../daemon/src/config.ts";
import { acquireDaemonLease } from "./maintenance-lock.ts";

/**
 * Autostart: run `cafe daemon run` as a per-user service (launchd on macOS,
 * systemd --user on Linux). Restarted after a crash, not after `cafe daemon stop`.
 */

export const LABEL = "dev.cafe.daemon";

export interface ServiceSpec {
  platform: NodeJS.Platform;
  node: string;
  /** packages/cli/bin/cafe.js */
  bin: string;
  cafeHome: string;
  /** PATH for the service, so headless Baristas can find `pi`, `claude`, `codex`. */
  path: string;
  home?: string;
  /** Test jobs use a distinct label; production leaves this unset. */
  label?: string;
}

export interface ServiceFile {
  file: string;
  content: string;
  platform: "darwin" | "linux";
  cafeHome: string;
  /** The OS account home the unit belongs to. */
  home: string;
  /** The job/unit name (not the path). */
  label: string;
  /** Commands that load the service, in order. */
  load: string[][];
  unload: string[][];
  /** Start an installed but stopped service. */
  start: string[][];
}

/**
 * PATH for the service: this shell's PATH without duplicates, missing dirs, or
 * dirs that belong to this terminal session only (temp dirs, per-session wrapper
 * shims such as cmux's) — the service outlives the shell, and a shim that
 * disappears later would make `pi`/`claude` unresolvable for headless Baristas.
 */
export function servicePath(envPath: string | undefined, exists: (d: string) => boolean = existsSync, tmp = tmpdir()): string {
  const transient = (d: string) =>
    d.startsWith(tmp) || d.startsWith("/tmp/") || d.startsWith("/private/tmp/") || d.startsWith("/private/var/folders/") || d.startsWith("/var/folders/") ||
    /\/cmux-cli-shims\//.test(d);
  return [...new Set((envPath ?? "/usr/bin:/bin").split(":"))].filter((d) => d && !transient(d) && exists(d)).join(":");
}

const xml = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

export function serviceFile(spec: ServiceSpec): ServiceFile {
  // The account home from the OS account database, not `$HOME`, is the job's identity.
  const home = spec.home ?? safeAccountHome();
  const name = spec.label ?? (spec.platform === "darwin" ? LABEL : "cafe.service");
  // The daemon writes its own timestamped, capped `daemon.log` (#66). These files only catch what
  // escapes the daemon (a crash before the logger opens, a Node-level warning), so they get their
  // own small file instead of appending raw untimed output to the real log.
  const log = join(spec.cafeHome, "daemon.stdout.log");
  if (spec.platform === "darwin") {
    const file = join(home, "Library", "LaunchAgents", `${name}.plist`);
    const uid = process.getuid?.() ?? 501;
    const content = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${name}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${xml(spec.node)}</string>
    <string>${xml(spec.bin)}</string>
    <string>daemon</string>
    <string>run</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>CAFE_HOME</key><string>${xml(spec.cafeHome)}</string>
    <key>PATH</key><string>${xml(spec.path)}</string>
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key>
  <dict><key>SuccessfulExit</key><false/></dict>
  <key>ThrottleInterval</key><integer>10</integer>
  <key>StandardOutPath</key><string>${xml(log)}</string>
  <key>StandardErrorPath</key><string>${xml(log)}</string>
</dict>
</plist>
`;
    return {
      file, content, platform: "darwin", cafeHome: spec.cafeHome, home, label: name,
      load: [["launchctl", "bootstrap", `gui/${uid}`, file]],
      unload: [["launchctl", "bootout", `gui/${uid}/${name}`]],
      start: [["launchctl", "kickstart", `gui/${uid}/${name}`]],
    };
  }
  if (spec.platform === "linux") {
    const file = join(home, ".config", "systemd", "user", name);
    const q = (s: string) => `"${s.replace(/(["\\])/g, "\\$1")}"`;
    const content = `[Unit]
Description=cafe daemon
After=network-online.target

[Service]
ExecStart=${q(spec.node)} ${q(spec.bin)} daemon run
Environment=${q(`CAFE_HOME=${spec.cafeHome}`)}
Environment=${q(`PATH=${spec.path}`)}
Restart=on-failure
RestartSec=10
StandardOutput=append:${log}
StandardError=append:${log}

[Install]
WantedBy=default.target
`;
    return {
      file, content, platform: "linux", cafeHome: spec.cafeHome, home, label: name,
      load: [
        ["systemctl", "--user", "daemon-reload"],
        ["systemctl", "--user", "enable", "--now", name],
      ],
      unload: [["systemctl", "--user", "disable", "--now", name]],
      start: [["systemctl", "--user", "start", name]],
    };
  }
  throw new Error(`autostart is not supported on ${spec.platform} yet; run \`cafe daemon start\` from your login script`);
}

const jobFor = (f: Pick<ServiceFile, "platform" | "file" | "home" | "cafeHome" | "label">, opts: ServiceJobOptions = {}) =>
  serviceJob(f.cafeHome, { ...opts, platform: f.platform, accountHome: opts.accountHome ?? f.home, file: f.file, label: f.label });

export function installService(f: ServiceFile, opts: ServiceJobOptions = {}): void {
  const job = jobFor(f, opts)!;
  const { locked, release } = lockServiceJob(job, opts);
  try {
    locked.install(f.cafeHome, f);
  } finally {
    release();
  }
}

export function uninstallService(f: ServiceFile, opts: ServiceJobOptions = {}): boolean {
  const job = jobFor(f, opts)!;
  const { locked, release } = lockServiceJob(job, opts);
  try {
    return locked.uninstall(f.cafeHome);
  } finally {
    release();
  }
}

/**
 * Point an installed autostart service at `bin` (normally `current/bin/cafe.js`)
 * and restart it. Returns "absent" when no service is installed for this CAFE_HOME.
 * `cafe update apply` needs this: otherwise launchd/systemd restarts the old
 * entry and the health check sees the old version, forcing a rollback (#27).
 */
export function retargetInstalledService(
  cafeHome: string,
  bin: string,
  opts: { platform?: NodeJS.Platform; home?: string; node?: string; path?: string; runner?: ServiceJobRunner } & Pick<ServiceJobOptions, "accountHome" | "lockDir" | "uid"> = {},
): "retargeted" | "absent" {
  const platform = opts.platform ?? process.platform;
  const job = serviceJob(cafeHome, { ...opts, platform, accountHome: opts.accountHome ?? opts.home });
  if (!job) return "absent";
  const { locked, release } = lockServiceJob(job, opts);
  try {
    const observation = locked.inspect(cafeHome);
    if (observation.kind === "absent") return "absent";
    if (observation.kind !== "owned") throw new Error(`service_job_${observation.kind}: ${observation.detail}`);
    const f = serviceFile({
      platform,
      node: opts.node ?? observation.node ?? process.execPath,
      bin,
      cafeHome,
      path: opts.path ?? observation.path ?? servicePath(process.env.PATH),
      home: opts.home ?? job.accountHome,
      label: job.label,
    });
    return locked.retarget(cafeHome, f);
  } finally {
    release();
  }
}

function requireInstallable(observation: ServiceJobObservation): void {
  if (observation.kind !== "foreign" && observation.kind !== "unknown") return;
  const code = `service_job_${observation.kind}`;
  throw new CliError(code, `${code}: ${observation.detail}\nnext: check CAFE_HOME and the installed service definition before retrying`);
}

/** The preview is advisory: read back the job without opening a lock or creating files. */
export function assertServiceInstallable(f: ServiceFile, opts: ServiceJobOptions = {}): ServiceJobObservation {
  const observation = observeServiceJob(jobFor(f, opts)!, f.cafeHome, opts.runner);
  requireInstallable(observation);
  return observation;
}

function installConfigImage(path: string): ConfigImage {
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1) throw new Error("config.yml must be a regular, unshared file");
    return { bytes: readFileSync(fd), mode: stat.mode & 0o777, dev: stat.dev, ino: stat.ino };
  } finally {
    closeSync(fd);
  }
}

type ConfigImage = { bytes: Buffer; mode: number; dev: number; ino: number } | undefined;

function assertInstallConfig(path: string, expected: ConfigImage): void {
  const current = installConfigImage(path);
  if (!current && !expected) return;
  if (!current || !expected || current.ino !== expected.ino || current.dev !== expected.dev ||
      current.mode !== expected.mode || !current.bytes.equals(expected.bytes)) {
    throw new Error("config.yml changed during installation; its current contents were kept");
  }
}

function restoreInstallConfig(home: string, path: string, prior: ConfigImage, written: NonNullable<ConfigImage>): void {
  const unchanged = () => assertInstallConfig(path, written);
  if (prior) {
    replaceConfigBytes(home, prior.bytes, prior.mode, unchanged);
  } else {
    unchanged();
    rmSync(path);
  }
}

/** Install under the job lock. A proven unloaded first launch can be rolled back without stopping a job. */
export async function installManagedService(
  f: ServiceFile,
  hooks: { verifyRunning: () => Promise<boolean>; shutdown: () => Promise<void>; waitStopped: () => Promise<void>; root?: boolean },
  opts: ServiceJobOptions = {},
): Promise<void> {
  const job = jobFor(f, opts)!;
  const { locked, release } = lockServiceJob(job, opts);
  try {
    const initialJob = locked.inspect(f.cafeHome);
    requireInstallable(initialJob);
    const wasRunning = await hooks.verifyRunning();
    if (wasRunning) {
      await hooks.shutdown();
      await hooks.waitStopped();
    }
    const path = configPath(f.cafeHome);
    let prior: ConfigImage;
    let written: ConfigImage;
    const writer = acquireDaemonLease(f.cafeHome);
    try {
      if (hooks.root) {
        prior = installConfigImage(path);
        const config = loadConfig(f.cafeHome);
        if (config.mode !== "root") {
          written = saveConfig({ ...config, mode: "root" }, f.cafeHome, () => assertInstallConfig(path, prior));
        }
      }
    } finally {
      writer(); // The native manager must be able to start the new writer.
    }
    try {
      locked.install(f.cafeHome, f);
    } catch (error) {
      const primary = (error as Error).message;
      if (initialJob.kind !== "absent" || f.platform !== "darwin") throw error;
      try {
        const stopped = acquireDaemonLease(f.cafeHome);
        try {
          locked.removeUnloadedLaunchdCandidate(f);
          if (written) restoreInstallConfig(f.cafeHome, path, prior, written);
        } finally {
          stopped();
        }
      } catch (recoveryError) {
        throw new CliError("service_install_recovery_required", `${primary}\nRecovery incomplete: ${(recoveryError as Error).message}\nnext: check the job and config before retrying`);
      }
      const next = wasRunning ? "\nnext: the previous daemon was stopped; run cafe daemon start to start it again" : "";
      throw new CliError("service_install_failed", `${primary}\nThe failed installation was removed.${next}`);
    }
  } finally {
    release();
  }
}

function allowsStandalone(observation: ServiceJobObservation): boolean {
  return observation.kind === "absent" || observation.kind === "foreign" ||
    (observation.kind === "unknown" && observation.standaloneLinux === true);
}

/**
 * Decide and launch under one job lock: a cooperating installer cannot slip between "no managed
 * job" and the manual spawn. Only the launch decision is covered, not the health wait.
 */
export function startOrRunDaemon<T>(
  cafeHome: string,
  opts: ServiceJobOptions & { platform?: NodeJS.Platform; home?: string } = {},
  spawnManual: () => T,
): { kind: "managed" } | { kind: "manual"; started: T } {
  const platform = opts.platform ?? process.platform;
  const job = serviceJob(cafeHome, { ...opts, platform, accountHome: opts.accountHome ?? opts.home });
  if (!job) return { kind: "manual", started: spawnManual() };
  const { locked, release } = lockServiceJob(job, opts);
  try {
    const observation = locked.inspect(cafeHome);
    if (observation.kind === "owned") {
      locked.start(cafeHome);
      return { kind: "managed" };
    }
    if (!allowsStandalone(observation)) throw new Error(`service_job_${observation.kind}: ${observation.detail}`);
    return { kind: "manual", started: spawnManual() };
  } finally {
    release();
  }
}

/** Restart through a managed job when this Home has one; false means the caller may spawn manually. */
export async function restartManagedService(
  cafeHome: string,
  hooks: { verifyRunning: () => Promise<boolean>; shutdown: () => Promise<void>; waitStopped: () => Promise<void> },
  opts: ServiceJobOptions & { platform?: NodeJS.Platform; home?: string } = {},
): Promise<boolean> {
  const job = serviceJob(cafeHome, { ...opts, platform: opts.platform ?? process.platform, accountHome: opts.accountHome ?? opts.home });
  if (!job) return false;
  const { locked, release } = lockServiceJob(job, opts);
  try {
    const observation = locked.inspect(cafeHome);
    if (allowsStandalone(observation)) return false;
    if (observation.kind !== "owned") throw new Error(`service_job_${observation.kind}: ${observation.detail}`);
    if (await hooks.verifyRunning()) {
      await hooks.shutdown();
      await hooks.waitStopped();
    }
    locked.start(cafeHome);
    return true;
  } finally {
    release();
  }
}

export type ServiceJobView = ServiceJobObservation;
