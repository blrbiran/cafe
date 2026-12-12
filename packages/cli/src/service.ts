import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { lockServiceJob, observeServiceJob, safeAccountHome, serviceJob, type LockedServiceJob, type ServiceJobObservation, type ServiceJobOptions, type ServiceJobRunner } from "./service-job.ts";
import { assertFileImage, readFileImage, replaceFileImage, type FileImage } from "../../daemon/src/proc/file-image.ts";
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

type InstallHooks = { verifyRunning: (expectedPid?: number) => Promise<boolean>; shutdown: () => Promise<void>; waitStopped: () => Promise<void>; root?: boolean };

function setInstallRoot(home: string, prior: FileImage | undefined): FileImage | undefined {
  const config = loadConfig(home);
  return config.mode === "root" ? undefined : saveConfig({ ...config, mode: "root" }, home, () => assertFileImage(configPath(home), prior));
}

type ConfigChange = { prior: FileImage | undefined; written?: FileImage };

/** Compare both files before modifying either; never restore a definition over the new role. */
function restoreUnloadedInstall(locked: LockedServiceJob, home: string, prior: FileImage | undefined, candidate: FileImage | undefined, config: ConfigChange | undefined) {
  const release = acquireDaemonLease(home);
  try {
    const path = configPath(home);
    const current = candidate ?? prior;
    const unloaded = () => locked.requireUnloadedLaunchd(current);
    unloaded();
    if (config) assertFileImage(path, config.written ?? config.prior);
    let restoredConfig = config?.prior;
    if (config?.written) {
      const check = () => { unloaded(); assertFileImage(path, config.written); };
      if (config.prior) restoredConfig = replaceConfigBytes(home, config.prior.bytes, config.prior.mode, check);
      else { check(); rmSync(path); }
    }
    const checkConfig = () => { if (config) assertFileImage(path, restoredConfig); };
    const check = () => { unloaded(); checkConfig(); };
    let definition = prior;
    if (candidate) {
      if (prior) definition = replaceFileImage(locked.job.file, prior.bytes, prior.mode, check);
      else { check(); rmSync(locked.job.file); }
    }
    return { definition, checkConfig };
  } finally {
    release();
  }
}

/** Retain displaced originals privately if the checked restoration cannot complete. */
function retainInstallPreimages(home: string, definition: FileImage | undefined, config: FileImage | undefined): string {
  if (!definition && !config) return "";
  try {
    const dir = mkdtempSync(join(home, "install-recovery-"));
    const modes: Record<string, number> = {};
    for (const [name, image] of [["service.plist", definition], ["config.yml", config]] as const) {
      if (!image) continue;
      writeFileSync(join(dir, name), image.bytes, { flag: "wx", mode: 0o600 });
      modes[name] = image.mode;
    }
    writeFileSync(join(dir, "modes.json"), JSON.stringify(modes), { flag: "wx", mode: 0o600 });
    return `\nPrevious files saved privately in ${dir}.`;
  } catch {
    return "\nCould not retain a complete private copy of the previous files.";
  }
}

async function verifyRestoredJob(locked: LockedServiceJob, home: string, hooks: InstallHooks): Promise<void> {
  const deadline = Date.now() + 5000;
  do {
    const state = locked.inspect(home);
    if (state.kind !== "owned" || !state.loaded) throw new Error("the previous job was not loaded after restoration");
    if (state.active && state.mainPid && await hooks.verifyRunning(state.mainPid)) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  } while (Date.now() < deadline);
  throw new Error("the previous job did not confirm its Health PID after restoration");
}

async function installLaunchd(f: ServiceFile, locked: LockedServiceJob, initial: ServiceJobObservation, hooks: InstallHooks): Promise<void> {
  const prior = readFileImage(f.file);
  if (Boolean(prior) !== (initial.kind === "owned")) throw new Error("the service definition changed before installation");
  const home = f.cafeHome;
  const path = configPath(home);
  const preflightConfig = hooks.root ? readFileImage(path) : undefined;
  const wasRunning = await hooks.verifyRunning();
  // The job can begin serving during the Health read; refresh before classifying it as standalone.
  const observed = locked.inspect(home);
  requireInstallable(observed);
  assertFileImage(f.file, prior);
  const old = observed.kind === "owned" ? observed : undefined;
  if (wasRunning && old?.active) {
    if (!old.mainPid || !(await hooks.verifyRunning(old.mainPid))) throw new Error("the listening daemon could not be bound to the installed job");
    const current = locked.inspect(home);
    if (current.kind !== "owned" || !current.active || current.mainPid !== old.mainPid) throw new Error("the installed job changed during the listener check");
    assertFileImage(f.file, prior);
  }
  let stopped = false;
  let config: ConfigChange | undefined;
  let candidate: FileImage | undefined;
  const checkCandidateConfig = () => { if (config) assertFileImage(path, config.written ?? config.prior); };
  try {
    if (wasRunning) {
      await hooks.shutdown();
      await hooks.waitStopped();
      stopped = true;
    }
    // Unload before changing the role, so a still-loaded old job cannot inherit candidate config.
    locked.unloadLaunchdForInstall(home, prior);
    const release = acquireDaemonLease(home);
    try {
      locked.requireUnloadedLaunchd(prior);
      if (hooks.root) {
        assertFileImage(path, preflightConfig);
        config = { prior: preflightConfig, written: setInstallRoot(home, preflightConfig) };
      }
      candidate = replaceFileImage(f.file, Buffer.from(f.content), prior?.mode ?? 0o644, () => {
        locked.requireUnloadedLaunchd(prior);
        checkCandidateConfig();
      });
    } finally {
      release();
    }
    locked.bootstrapUnloadedLaunchd(candidate, checkCandidateConfig);
  } catch (error) {
    const primary = (error as Error).message;
    let outcome: string;
    try {
      const stillLoaded = !candidate && !config && old?.loaded ? locked.inspect(home) : undefined;
      if (stillLoaded?.kind === "owned" && stillLoaded.loaded) {
        assertFileImage(f.file, prior);
        if (!old?.active && stillLoaded.active) throw new Error("the previously idle job is now running");
        if (old?.active) {
          const check = () => {
            assertFileImage(f.file, prior);
            if (hooks.root) assertFileImage(path, preflightConfig);
          };
          check();
          if (!stillLoaded.active) locked.start(home);
          await verifyRestoredJob(locked, home, hooks);
          check();
        }
        outcome = "The previous definition and job were kept.";
      } else {
        const { definition, checkConfig } = restoreUnloadedInstall(locked, home, prior, candidate, config);
        if (old?.active && definition) {
          try {
            locked.bootstrapUnloadedLaunchd(definition, checkConfig);
            await verifyRestoredJob(locked, home, hooks);
            assertFileImage(f.file, definition);
            checkConfig();
          } catch (err) {
            throw new Error(`previous definition and config restored; could not verify the restarted job: ${(err as Error).message}`);
          }
          outcome = "The previous definition and config were restored; the job is running.";
        } else if (old?.loaded) {
          throw new Error("previous definition and config restored; the previously loaded idle job was left unloaded to avoid starting it");
        } else {
          outcome = prior ? "The previous definition and config were restored; the job remains unloaded." : "The failed installation was removed.";
        }
      }
    } catch (recoveryError) {
      const backup = retainInstallPreimages(home, candidate ? prior : undefined, config?.written ? config.prior : undefined);
      throw new CliError("service_install_recovery_required", `${primary}\nRecovery incomplete: ${(recoveryError as Error).message}${backup}\nnext: check the job and config before retrying`);
    }
    const next = stopped && !old?.active ? `\nnext: the previous standalone daemon was stopped; run cafe daemon ${prior ? "run" : "start"} to start it again` : "";
    throw new CliError("service_install_failed", `${primary}\n${outcome}${next}`);
  }
}

/** Install under the job lock and check ownership before stopping a process or changing files. */
export async function installManagedService(f: ServiceFile, hooks: InstallHooks, opts: ServiceJobOptions = {}): Promise<void> {
  const job = jobFor(f, opts)!;
  const { locked, release } = lockServiceJob(job, opts);
  try {
    const initial = locked.inspect(f.cafeHome);
    requireInstallable(initial);
    if (f.platform === "darwin") return await installLaunchd(f, locked, initial, hooks);
    if (await hooks.verifyRunning()) {
      await hooks.shutdown();
      await hooks.waitStopped();
    }
    const writer = acquireDaemonLease(f.cafeHome);
    try {
      if (hooks.root) setInstallRoot(f.cafeHome, readFileImage(configPath(f.cafeHome)));
    } finally {
      writer();
    }
    locked.install(f.cafeHome, f);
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
