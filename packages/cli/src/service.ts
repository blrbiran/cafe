import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SERVICE_RESTART_SECONDS, lockServiceJob, serviceJobError, observeServiceJob, safeAccountHome, serviceJob, type LockedServiceJob, type ServiceJobObservation, type ServiceJobOptions, type ServiceJobRunner } from "./service-job.ts";
import { assertFileImage, readFileImage, replaceFileImage, type FileImage } from "../../daemon/src/proc/file-image.ts";
import { CliError } from "./errors.ts";
import { acquireDaemonLease } from "../../daemon/src/release/maintenance-lock.ts";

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
  <key>ThrottleInterval</key><integer>${SERVICE_RESTART_SECONDS}</integer>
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
RestartSec=${SERVICE_RESTART_SECONDS}
StandardOutput=append:${log}
StandardError=append:${log}

[Install]
WantedBy=default.target
`;
    return {
      file, content, platform: "linux", cafeHome: spec.cafeHome, home, label: name,
      load: [
        ["systemctl", "--user", "daemon-reload"],
        ["systemctl", "--user", "enable", name],
        ["systemctl", "--user", "start", name],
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
    if (observation.kind === "foreign" || observation.kind === "unknown") throw serviceJobError(observation);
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
  if (observation.kind === "foreign" || observation.kind === "unknown") throw serviceJobError(observation);
}

/** The preview is advisory: read back the job without opening a lock or creating files. */
export function assertServiceInstallable(f: ServiceFile, opts: ServiceJobOptions = {}): ServiceJobObservation {
  const observation = observeServiceJob(jobFor(f, opts)!, f.cafeHome, opts.runner);
  requireInstallable(observation);
  return observation;
}

/**
 * #386: the install transaction covers the service definition and the job only. `prepare` runs once
 * every ownership and state check has passed, before any process or file changes, and is never
 * rolled back: a role the person asked for (`--root`) is theirs whether or not autostart installs.
 */
type InstallHooks = { verifyRunning: (expectedPid?: number) => Promise<boolean>; shutdown: () => Promise<void>; waitStopped: () => Promise<void>; prepare?: () => void; beforeStart?: () => void };

/** Check the job before modifying the definition; never restore over a definition someone else changed. */
function restoreInstallDefinition(locked: LockedServiceJob, home: string, prior: FileImage | undefined, candidate: FileImage | undefined,
  quiescent: (image: FileImage | undefined) => void, beforeRestore?: () => void): FileImage | undefined {
  const release = acquireDaemonLease(home);
  try {
    const current = candidate ?? prior;
    quiescent(current);
    beforeRestore?.();
    quiescent(current);
    if (!candidate) return prior;
    if (prior) return replaceFileImage(locked.job.file, prior.bytes, prior.mode, () => quiescent(current));
    quiescent(current);
    rmSync(locked.job.file);
    return undefined;
  } finally {
    release();
  }
}

/** Retain the displaced definition privately if the checked restoration cannot complete. */
function retainInstallPreimage(home: string, definition: FileImage | undefined, definitionName: string): string {
  if (!definition) return "";
  try {
    const dir = mkdtempSync(join(home, "install-recovery-"));
    writeFileSync(join(dir, definitionName), definition.bytes, { flag: "wx", mode: 0o600 });
    writeFileSync(join(dir, "modes.json"), JSON.stringify({ [definitionName]: definition.mode }), { flag: "wx", mode: 0o600 });
    return `\nPrevious definition saved privately in ${dir}.`;
  } catch {
    return "\nCould not retain a private copy of the previous definition.";
  }
}

async function verifyRestoredJob(locked: LockedServiceJob, home: string, hooks: InstallHooks): Promise<number> {
  const deadline = Date.now() + 5000;
  do {
    const state = locked.inspect(home);
    if (state.kind !== "owned" || !state.loaded) throw new Error("the previous job was not loaded after restoration");
    if (state.active && state.mainPid && await hooks.verifyRunning(state.mainPid)) return state.mainPid;
    await new Promise((resolve) => setTimeout(resolve, 100));
  } while (Date.now() < deadline);
  throw new Error("the previous job did not confirm its Health PID after restoration");
}

async function installChecked(f: ServiceFile, locked: LockedServiceJob, initial: ServiceJobObservation, hooks: InstallHooks): Promise<InstallResult> {
  const prior = readFileImage(f.file);
  if (Boolean(prior) !== (initial.kind === "owned")) throw new Error("the service definition changed before installation");
  const home = f.cafeHome;
  const wasRunning = await hooks.verifyRunning();
  // The job can begin serving during the Health read; refresh before classifying it as standalone.
  const observed = locked.inspect(home);
  requireInstallable(observed);
  assertFileImage(f.file, prior);
  const old = observed.kind === "owned" ? observed : undefined;
  const linux = f.platform === "linux";
  const priorLinux = linux ? locked.inspectLinuxInstall(home, prior) : undefined;
  if (priorLinux && ((prior && !priorLinux.loaded) || (!priorLinux.quiescent && !priorLinux.runningPid))) {
    throw new Error("cannot install while the systemd unit is unloaded, queued or transitional");
  }
  if (priorLinux?.loaded && wasRunning && !priorLinux.runningPid) throw new Error("the listening daemon could not be bound to the installed systemd unit");
  const oldPid = priorLinux?.runningPid ?? old?.mainPid;
  const oldRunning = priorLinux ? !!priorLinux.runningPid : old?.active;
  if (wasRunning && oldRunning) {
    if (!oldPid || !(await hooks.verifyRunning(oldPid))) throw new Error("the listening daemon could not be bound to the installed job");
    const pid = linux ? locked.inspectLinuxInstall(home, prior).runningPid : (() => {
      const current = locked.inspect(home);
      return current.kind === "owned" && current.active ? current.mainPid : undefined;
    })();
    if (pid !== oldPid) throw new Error("the installed job changed during the listener check");
    assertFileImage(f.file, prior);
  }
  let stopped = false;
  let reenabled = false;
  let attemptedEnable = false;
  let candidateMayHaveRun = false;
  let candidate: FileImage | undefined;
  const inspectLinux = (image: FileImage | undefined, transition?: { prior?: FileImage }) => {
    try {
      const state = locked.inspectLinuxInstall(home, image, transition);
      if (candidate && !state.quiescent) candidateMayHaveRun = true;
      return state;
    } catch (error) {
      if (candidate) candidateMayHaveRun = true;
      throw error;
    }
  };
  const requireQuiescent = (image: FileImage | undefined, transition?: { prior?: FileImage }) => {
    if (!linux) { locked.requireUnloadedLaunchd(image); return; }
    if (!inspectLinux(image, transition).quiescent) throw new Error("the systemd unit may still run or have a queued job");
  };
  hooks.prepare?.();
  try {
    if (wasRunning) {
      await hooks.shutdown();
      await hooks.waitStopped();
      stopped = true;
    }
    // No old process may run the candidate definition. Manager commands are followed by readback.
    if (linux) {
      const current = locked.inspectLinuxInstall(home, prior);
      if (!current.quiescent) {
        if (!oldPid || current.runningPid !== oldPid) throw new Error("the systemd unit changed or has a queued job");
        locked.linuxInstallCommand("stop");
      }
    } else locked.unloadLaunchdForInstall(home, prior);
    const release = acquireDaemonLease(home);
    try {
      requireQuiescent(prior);
      candidate = replaceFileImage(f.file, Buffer.from(f.content), prior?.mode ?? 0o644, () => requireQuiescent(prior));
    } finally {
      release();
    }
    if (!priorLinux) {
      // Like the role, lifting a disabled override is what the person asked for and is never undone.
      reenabled = locked.enableLaunchd();
      hooks.beforeStart?.();
      locked.bootstrapUnloadedLaunchd(candidate);
      const active = locked.inspect(home);
      if (active.kind !== "owned" || !active.loaded) throw new Error("launchd did not confirm the installed job");
      assertFileImage(f.file, candidate);
    } else {
      requireQuiescent(candidate, { prior });
      locked.linuxInstallCommand("daemon-reload");
      let enablement = prior ? priorLinux.enablement : "disabled";
      const verify = (running: boolean) => {
        const state = inspectLinux(candidate);
        if (!state.loaded || state.enablement !== enablement || !(running ? state.runningPid : state.quiescent)) {
          throw new Error("systemd did not confirm the intended installed state");
        }
      };
      verify(false);
      if (!prior) {
        attemptedEnable = true;
        locked.linuxInstallCommand("enable");
        enablement = "enabled";
        verify(false);
      }
      if (oldRunning || enablement !== "disabled") {
        hooks.beforeStart?.();
        candidateMayHaveRun = true;
        locked.linuxInstallCommand("start");
        verify(true);
      }
    }
  } catch (error) {
    const primary = (error as Error).message;
    let outcome: string;
    const next = stopped && !oldRunning ? `\nnext: the previous standalone daemon was stopped; run cafe daemon ${prior ? "run" : "start"} after checking the job` : "";
    try {
      if (priorLinux) {
        if (candidateMayHaveRun) throw new Error("the candidate may already have written durable state; its definition was not rolled back");
        const check = (image: FileImage | undefined) => requireQuiescent(image, candidate ? { prior } : undefined);
        const definition = restoreInstallDefinition(locked, home, prior, candidate, check, () => {
          const image = candidate ?? prior;
          const state = locked.inspectLinuxInstall(home, image, candidate ? { prior } : undefined);
          if (!state.quiescent) throw new Error("the candidate may still start");
          if (!prior && candidate && state.enablement === "enabled" && attemptedEnable) {
            locked.linuxInstallCommand("disable");
            const disabled = locked.inspectLinuxInstall(home, candidate, { prior });
            if (disabled.enablement !== "disabled" || !disabled.quiescent) throw new Error("systemd did not confirm the candidate was disabled");
          } else if (prior ? state.enablement !== priorLinux.enablement : state.enablement !== "disabled" && state.enablement !== "not-found") {
            throw new Error("systemd enablement changed independently of the install");
          }
        });
        if (candidate) locked.linuxInstallCommand("daemon-reload");
        const restored = locked.inspectLinuxInstall(home, definition);
        if (restored.loaded !== priorLinux.loaded || restored.enablement !== priorLinux.enablement || !restored.quiescent) {
          throw new Error("systemd did not confirm the previous stopped definition and enablement");
        }
        if (oldRunning) {
          locked.linuxInstallCommand("start");
          const confirmedPid = await verifyRestoredJob(locked, home, hooks);
          const running = locked.inspectLinuxInstall(home, definition);
          if (running.runningPid !== confirmedPid || running.enablement !== priorLinux.enablement) throw new Error("systemd did not confirm the restored running unit");
          outcome = "The previous definition was restored; the job is running.";
        } else outcome = prior ? "The previous definition was restored; the job remains stopped." : "The failed installation was removed.";
      } else {
        const stillLoaded = !candidate && old?.loaded ? locked.inspect(home) : undefined;
        if (stillLoaded?.kind === "owned" && stillLoaded.loaded) {
          assertFileImage(f.file, prior);
          if (!old?.active && stillLoaded.active) throw new Error("the previously idle job is now running");
          if (old?.active) {
            assertFileImage(f.file, prior);
            if (!stillLoaded.active) locked.start(home);
            await verifyRestoredJob(locked, home, hooks);
            assertFileImage(f.file, prior);
          }
          outcome = "The previous definition and job were kept.";
        } else {
          const definition = restoreInstallDefinition(locked, home, prior, candidate, requireQuiescent);
          if (old?.active && definition) {
            try {
              locked.bootstrapUnloadedLaunchd(definition);
              await verifyRestoredJob(locked, home, hooks);
              assertFileImage(f.file, definition);
            } catch (err) {
              throw new Error(`previous definition restored; could not verify the restarted job: ${(err as Error).message}`);
            }
            outcome = "The previous definition was restored; the job is running.";
          } else if (old?.loaded) {
            throw new Error("previous definition restored; the previously loaded idle job was left unloaded to avoid starting it");
          } else {
            outcome = prior ? "The previous definition was restored; the job remains unloaded." : "The failed installation was removed.";
          }
        }
      }
    } catch (recoveryError) {
      const backup = retainInstallPreimage(home, candidate ? prior : undefined, linux ? "service.unit" : "service.plist");
      throw new CliError("service_install_recovery_required", `${primary}\nRecovery incomplete: ${(recoveryError as Error).message}${backup}${next || "\nnext: check the job before retrying"}`);
    }
    const lifted = reenabled ? `\nlaunchd had ${f.label} disabled; that was lifted and stays lifted.` : "";
    throw new CliError("service_install_failed", `${primary}\n${outcome}${lifted}${next}`);
  }
  return { reenabled };
}

/** `reenabled`: launchd had the label disabled and the install lifted it. */
export type InstallResult = { reenabled: boolean };

/** Install under the job lock and check ownership before stopping a process or changing files. */
export async function installManagedService(f: ServiceFile, hooks: InstallHooks, opts: ServiceJobOptions = {}): Promise<InstallResult> {
  const job = jobFor(f, opts)!;
  const { locked, release } = lockServiceJob(job, opts);
  try {
    const initial = locked.inspect(f.cafeHome);
    requireInstallable(initial);
    return await installChecked(f, locked, initial, hooks);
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
    if (!allowsStandalone(observation) && (observation.kind === "foreign" || observation.kind === "unknown")) throw serviceJobError(observation);
    return { kind: "manual", started: spawnManual() };
  } finally {
    release();
  }
}

/** Restart through a managed job when this Home has one; false means the caller may spawn manually. */
export async function restartManagedService(
  cafeHome: string,
  hooks: { verifyRunning: (expectedPid?: number) => Promise<boolean>; shutdown: () => Promise<void>; waitStopped: () => Promise<void>; beforeStart?: () => void },
  opts: ServiceJobOptions & { platform?: NodeJS.Platform; home?: string } = {},
): Promise<boolean> {
  const job = serviceJob(cafeHome, { ...opts, platform: opts.platform ?? process.platform, accountHome: opts.accountHome ?? opts.home });
  if (!job) return false;
  const { locked, release } = lockServiceJob(job, opts);
  try {
    const observation = locked.inspect(cafeHome);
    if (observation.kind !== "owned") {
      if (allowsStandalone(observation) || observation.kind === "absent") return false;
      throw serviceJobError(observation);
    }
    if (observation.active && !observation.mainPid) throw new CliError("service_job_unknown", "the installed job is active but has no readable PID; no daemon was stopped");
    if (await hooks.verifyRunning(observation.active ? observation.mainPid : undefined)) {
      const verified = locked.inspect(cafeHome);
      if (verified.kind !== "owned" || verified.active !== observation.active || verified.mainPid !== observation.mainPid) {
        throw new CliError("service_job_unknown", "the installed job changed during the daemon check; no daemon was stopped");
      }
      await hooks.shutdown();
      await hooks.waitStopped();
    }
    hooks.beforeStart?.();
    locked.start(cafeHome);
    return true;
  } finally {
    release();
  }
}

export type ServiceJobView = ServiceJobObservation;
