import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { userInfo } from "node:os";
import { dirname, join, resolve } from "node:path";
import { acquireSidecarLock } from "../../daemon/src/writer-lease.ts";

/**
 * #319 v20 B2: the service job is the OS-level identity, not a Home. Every cooperating
 * entrypoint that can change the job or the package pointer takes the same lock for that
 * job, then reads the persistent definition and the manager's effective definition back.
 */
export type ServicePlatform = "darwin" | "linux";

export interface ServiceJobIdentity {
  platform: ServicePlatform;
  uid: number;
  /** macOS label (`dev.cafe.daemon`) or Linux unit (`cafe.service`). */
  label: string;
  /** macOS `gui/<uid>`; Linux `user`. */
  domain: string;
  /** The persistent definition file (plist/unit). */
  file: string;
  /** The OS account home from the account database, never `$HOME`. */
  accountHome: string;
}

export interface ServiceJobRunnerResult {
  ok: boolean;
  stdout: string;
  stderr: string;
}

export type ServiceJobRunner = (cmd: string[]) => ServiceJobRunnerResult;

export interface ServiceJobOptions {
  platform?: NodeJS.Platform;
  uid?: number;
  accountHome?: string;
  file?: string;
  label?: string;
  lockDir?: string;
  runner?: ServiceJobRunner;
}

export function serviceJob(_cafeHome: string, opts: ServiceJobOptions = {}): ServiceJobIdentity | undefined {
  const platform = opts.platform ?? process.platform;
  if (platform !== "darwin" && platform !== "linux") return undefined;
  const accountHome = opts.accountHome ?? safeAccountHome();
  const uid = opts.uid ?? process.getuid?.() ?? 0;
  const label = opts.label ?? (platform === "darwin" ? "dev.cafe.daemon" : "cafe.service");
  return {
    platform,
    uid,
    label,
    domain: platform === "darwin" ? `gui/${uid}` : "user",
    file: opts.file ?? (platform === "darwin"
      ? join(accountHome, "Library", "LaunchAgents", `${label}.plist`)
      : join(accountHome, ".config", "systemd", "user", label)),
    accountHome,
  };
}

export function safeAccountHome(): string {
  try {
    return userInfo().homedir;
  } catch {
    return "/";
  }
}

export const defaultRunner: ServiceJobRunner = (cmd) => {
  try {
    const stdout = execFileSync(cmd[0]!, cmd.slice(1), { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 5000 });
    return { ok: true, stdout, stderr: "" };
  } catch (error) {
    const e = error as { stdout?: Buffer | string; stderr?: Buffer | string; message?: string };
    return { ok: false, stdout: String(e.stdout ?? ""), stderr: String(e.stderr ?? e.message ?? "") };
  }
};

export type ServiceJobObservation =
  | { kind: "absent"; job: ServiceJobIdentity; detail: string }
  | { kind: "owned"; job: ServiceJobIdentity; home: string; detail: string; enabled: boolean; active: boolean; mainPid?: number; node?: string; path?: string; bin?: string }
  | { kind: "foreign"; job: ServiceJobIdentity; home?: string; detail: string }
  | { kind: "unknown"; job: ServiceJobIdentity; detail: string };

type Disk = { kind: "missing" } | { kind: "ok"; home?: string; node?: string; path?: string; bin?: string; raw: string } | { kind: "unreadable"; detail: string };
type Manager =
  | { kind: "failed"; detail: string }
  | { kind: "absent" }
  | { kind: "loaded"; home?: string; node?: string; path?: string; bin?: string; active: boolean; enabled: boolean; mainPid?: number; drift: boolean };

const xmlUnescape = (s: string) => s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, "\"").replace(/&apos;/g, "'").replace(/&amp;/g, "&");

function readDisk(job: ServiceJobIdentity): Disk {
  if (!existsSync(job.file)) return { kind: "missing" };
  let raw: string;
  try {
    raw = readFileSync(job.file, "utf8");
  } catch (error) {
    return { kind: "unreadable", detail: (error as Error).message };
  }
  if (job.platform === "darwin") {
    const home = /<key>CAFE_HOME<\/key>\s*<string>([\s\S]*?)<\/string>/.exec(raw)?.[1];
    const args = /<key>ProgramArguments<\/key>\s*<array>([\s\S]*?)<\/array>/.exec(raw)?.[1];
    const strings = args ? [...args.matchAll(/<string>([\s\S]*?)<\/string>/g)].map((m) => xmlUnescape(m[1]!)) : [];
    return {
      kind: "ok", raw,
      home: home === undefined ? undefined : xmlUnescape(home),
      node: strings[0],
      bin: strings[1],
      path: xmlUnescape(/<key>PATH<\/key>\s*<string>([\s\S]*?)<\/string>/.exec(raw)?.[1] ?? "") || undefined,
    };
  }
  const declared = /^Environment=(?:"([^"]*)"|(.+))$/gm;
  let home: string | undefined;
  let path: string | undefined;
  for (const match of raw.matchAll(declared)) {
    for (const entry of (match[1] ?? match[2] ?? "").split(/\s+/)) {
      const [key, ...rest] = entry.split("=");
      const value = rest.join("=").replace(/\\x([0-9a-fA-F]{2})/g, (_, hex) => String.fromCharCode(Number.parseInt(hex, 16))).replace(/\\(["\\])/g, "$1");
      if (key === "CAFE_HOME") home = value;
      if (key === "PATH") path = value;
    }
  }
  const exec = /^ExecStart=(.+)$/m.exec(raw)?.[1]?.trim();
  const tokens = exec ? [...exec.matchAll(/"([^"]*)"|(\S+)/g)].map((m) => m[1] ?? m[2]!) : [];
  return { kind: "ok", raw, home, path, node: tokens[0], bin: tokens[1] };
}

function readManager(job: ServiceJobIdentity, runner: ServiceJobRunner): Manager {
  if (job.platform === "darwin") {
    const domain = runner(["launchctl", "print", job.domain]);
    if (!domain.ok) return { kind: "failed", detail: domain.stderr || "the launchd domain is not readable" };
    const printed = runner(["launchctl", "print", `${job.domain}/${job.label}`]);
    if (!printed.ok) {
      return /could not find service/i.test(printed.stderr) ? { kind: "absent" } : { kind: "failed", detail: printed.stderr || "launchctl print failed" };
    }
    const text = printed.stdout;
    const pid = Number(/^\s*pid = (\d+)/m.exec(text)?.[1]);
    return {
      kind: "loaded",
      home: /^\s*CAFE_HOME => (.*)$/m.exec(text)?.[1]?.trim(),
      node: /^\s*program = (.*)$/m.exec(text)?.[1]?.trim(),
      path: /^\s*path = (.*)$/m.exec(text)?.[1]?.trim(),
      active: /^\s*state = running/m.test(text) && !!pid,
      enabled: !/^\s*disabled = true/m.test(text),
      mainPid: pid && pid > 0 ? pid : undefined,
      drift: false,
    };
  }
  const props = ["LoadState", "ActiveState", "SubState", "MainPID", "UnitFileState", "FragmentPath", "DropInPaths", "NeedDaemonReload", "Environment", "ExecStart"];
  const shown = runner(["systemctl", "--user", "show", job.label, "--no-pager", ...props.flatMap((p) => ["-p", p])]);
  if (!shown.ok) return { kind: "failed", detail: shown.stderr || "systemctl --user show failed" };
  const values = new Map<string, string>();
  for (const line of shown.stdout.split("\n")) {
    const at = line.indexOf("=");
    if (at > 0) values.set(line.slice(0, at), line.slice(at + 1));
  }
  const load = values.get("LoadState");
  if (load === "not-found") return { kind: "absent" };
  if (load !== "loaded") return { kind: "failed", detail: `LoadState=${load ?? "(missing)"}` };
  let home: string | undefined;
  let path: string | undefined;
  for (const match of (values.get("Environment") ?? "").matchAll(/"([^"]*)"|(\S+)/g)) {
    const [key, ...rest] = (match[1] ?? match[2] ?? "").split("=");
    const value = rest.join("=").replace(/\\x([0-9a-fA-F]{2})/g, (_, hex) => String.fromCharCode(Number.parseInt(hex, 16)));
    if (key === "CAFE_HOME") home = value;
    if (key === "PATH") path = value;
  }
  const exec = /path=([^ ;]+).*?argv\[\]=([^;]+)/.exec(values.get("ExecStart") ?? "");
  const argv = exec ? exec[2]!.trim().split(/\s+/) : [];
  const mainPid = Number(values.get("MainPID") ?? 0);
  return {
    kind: "loaded",
    home,
    path,
    node: argv[0],
    bin: argv[1],
    active: values.get("ActiveState") === "active" && mainPid > 0,
    enabled: /^enabled/.test(values.get("UnitFileState") ?? ""),
    mainPid: mainPid > 0 ? mainPid : undefined,
    drift: values.get("NeedDaemonReload") === "yes",
  };
}

const canonical = (p: string) => {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
};

const sameHome = (a: string, b: string) => canonical(a) === canonical(b);

/**
 * Read the persistent definition and the manager's effective definition. A missing unit is
 * absent only when the manager is readable and says so; a definition file without the manager,
 * or a manager without a readable file, is owned/unknown rather than silently unmanaged.
 */
export function observeServiceJob(job: ServiceJobIdentity, cafeHome: string, runner: ServiceJobRunner = defaultRunner): ServiceJobObservation {
  const disk = readDisk(job);
  const manager = readManager(job, runner);
  if (disk.kind === "unreadable") return { kind: "unknown", job, detail: `the definition file is unreadable: ${disk.detail}` };
  if (manager.kind === "failed") return { kind: "unknown", job, detail: `the service manager is not readable: ${manager.detail}` };

  if (manager.kind === "absent") {
    if (disk.kind === "missing") return { kind: "absent", job, detail: "no definition file and the manager reports no job" };
    if (!disk.home) return { kind: "unknown", job, detail: "the definition file does not name a CAFE_HOME" };
    if (!sameHome(disk.home, cafeHome)) return { kind: "foreign", job, home: disk.home, detail: `the installed job belongs to ${disk.home}` };
    return { kind: "owned", job, home: disk.home, detail: "installed but not loaded", enabled: false, active: false, node: disk.node, path: disk.path, bin: disk.bin };
  }

  if (manager.drift) return { kind: "unknown", job, detail: "the manager has not reloaded the definition on disk" };
  if (disk.kind === "missing") {
    if (!manager.home) return { kind: "unknown", job, detail: "a loaded job has no readable CAFE_HOME" };
    if (!sameHome(manager.home, cafeHome)) return { kind: "foreign", job, home: manager.home, detail: `the loaded job belongs to ${manager.home}` };
    return { kind: "owned", job, home: manager.home, detail: "loaded without a persistent definition", enabled: manager.enabled, active: manager.active, mainPid: manager.mainPid, node: manager.node, path: manager.path, bin: manager.bin };
  }
  if (!disk.home || !manager.home) return { kind: "unknown", job, detail: "the loaded or on-disk definition does not name a CAFE_HOME" };
  if (!sameHome(disk.home, manager.home)) return { kind: "unknown", job, detail: `the definition on disk names ${disk.home} but the manager runs ${manager.home}` };
  if (!sameHome(disk.home, cafeHome)) return { kind: "foreign", job, home: disk.home, detail: `the job belongs to ${disk.home}` };
  return {
    kind: "owned", job, home: disk.home, detail: "the definition and the manager agree",
    enabled: manager.enabled, active: manager.active, mainPid: manager.mainPid,
    node: manager.node ?? disk.node, path: manager.path ?? disk.path, bin: manager.bin ?? disk.bin,
  };
}

export interface LockedServiceJob {
  readonly job: ServiceJobIdentity;
  inspect(cafeHome: string): ServiceJobObservation;
  install(cafeHome: string, definition: { file: string; content: string }): void;
  uninstall(cafeHome: string): boolean;
  start(cafeHome: string): "started" | "absent";
  retarget(cafeHome: string, definition: { file: string; content: string }): "retargeted" | "absent";
}

export function lockServiceJob(job: ServiceJobIdentity, opts: ServiceJobOptions = {}): { locked: LockedServiceJob; release: () => void } {
  const directory = opts.lockDir ?? (job.platform === "darwin"
    ? join(job.accountHome, "Library", "Application Support", "cafe", "service-jobs")
    : join(job.accountHome, ".local", "state", "cafe", "service-jobs"));
  const name = `${job.platform}-${job.uid}-${job.label.replace(/[^a-zA-Z0-9._-]/g, "_")}.db`;
  const release = acquireSidecarLock(directory, name, "service job lock");
  if (!release) throw new Error(`service_job_busy: another operation is changing ${job.label}`);
  const runner = opts.runner ?? defaultRunner;
  const run = (cmd: string[], ignore = false) => {
    const result = runner(cmd);
    if (!result.ok && !ignore) throw new Error(`${cmd.join(" ")} failed: ${result.stderr.trim() || result.stdout.trim() || "unknown error"}`);
    return result;
  };
  const requireOwned = (cafeHome: string) => {
    const observation = observeServiceJob(job, cafeHome, runner);
    if (observation.kind === "owned") return observation;
    if (observation.kind === "absent") return undefined;
    throw new Error(`service_job_${observation.kind}: ${observation.detail}`);
  };
  const sleep = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  const waitFor = (check: () => boolean, timeoutMs = 3000): boolean => {
    const end = Date.now() + timeoutMs;
    while (Date.now() < end) {
      if (check()) return true;
      sleep(50);
    }
    return check();
  };
  const restart = (active: boolean, enabled: boolean) => {
    if (job.platform === "darwin") run(["launchctl", "kickstart", `${job.domain}/${job.label}`]);
    else if (active) run(["systemctl", "--user", "restart", job.label]);
    else if (enabled) run(["systemctl", "--user", "start", job.label]);
  };
  const locked: LockedServiceJob = {
    job,
    inspect: (cafeHome) => observeServiceJob(job, cafeHome, runner),
    install(cafeHome, definition) {
      if (definition.file !== job.file) throw new Error(`service_job_mismatch: ${definition.file} is not ${job.file}`);
      const before = requireOwned(cafeHome);
      mkdirSync(dirname(job.file), { recursive: true });
      if (job.platform === "darwin") {
        if (existsSync(job.file)) run(["launchctl", "bootout", `${job.domain}/${job.label}`], true);
        writeFileSync(job.file, definition.content);
        run(["launchctl", "bootstrap", job.domain, job.file]);
        return;
      }
      writeFileSync(job.file, definition.content);
      run(["systemctl", "--user", "daemon-reload"]);
      if (before) {
        // Preserve the installed unit's enable state: a disabled unit stays disabled.
        if (before.active) run(["systemctl", "--user", "restart", job.label]);
        else if (before.enabled) run(["systemctl", "--user", "start", job.label]);
        return;
      }
      run(["systemctl", "--user", "enable", "--now", job.label]);
    },
    uninstall(cafeHome) {
      const before = requireOwned(cafeHome);
      if (!before) return false;
      if (job.platform === "darwin") {
        run(["launchctl", "bootout", `${job.domain}/${job.label}`], true);
        const stopped = (): boolean => {
          const observation = observeServiceJob(job, cafeHome, runner);
          return observation.kind === "absent" || (observation.kind === "owned" && !observation.active);
        };
        if (!waitFor(stopped)) {
          throw new Error(`service_stop_unverified: ${job.label} is still visible; ${job.file} was kept`);
        }
      } else {
        run(["systemctl", "--user", "disable", "--now", job.label], true);
        if (!waitFor(() => {
          const observation = observeServiceJob(job, cafeHome, runner);
          return observation.kind === "absent" || (observation.kind === "owned" && !observation.active);
        })) throw new Error(`service_stop_unverified: ${job.label} is still active; ${job.file} was kept`);
        rmSync(job.file, { force: true });
        run(["systemctl", "--user", "daemon-reload"], true);
        if (observeServiceJob(job, cafeHome, runner).kind !== "absent") {
          throw new Error(`service_uninstall_incomplete: ${job.label} is still loaded after ${job.file} was removed`);
        }
        return true;
      }
      rmSync(job.file, { force: true });
      return true;
    },
    start(cafeHome) {
      const before = requireOwned(cafeHome);
      if (!before) return "absent";
      if (job.platform === "darwin") run(["launchctl", "kickstart", `${job.domain}/${job.label}`]);
      else run(["systemctl", "--user", "start", job.label]);
      return "started";
    },
    retarget(cafeHome, definition) {
      if (definition.file !== job.file) throw new Error(`service_job_mismatch: ${definition.file} is not ${job.file}`);
      const before = requireOwned(cafeHome);
      if (!before) return "absent";
      const same = existsSync(job.file) && readFileSync(job.file, "utf8") === definition.content;
      if (same) {
        restart(before.active, before.enabled);
        return "retargeted";
      }
      if (job.platform === "darwin") {
        run(["launchctl", "bootout", `${job.domain}/${job.label}`], true);
        writeFileSync(job.file, definition.content);
        run(["launchctl", "bootstrap", job.domain, job.file]);
      } else {
        writeFileSync(job.file, definition.content);
        run(["systemctl", "--user", "daemon-reload"]);
        restart(before.active, before.enabled);
      }
      return "retargeted";
    },
  };
  return { locked, release };
}

export function withServiceJob<T>(job: ServiceJobIdentity, body: (locked: LockedServiceJob) => T, opts: ServiceJobOptions = {}): T {
  const { locked, release } = lockServiceJob(job, opts);
  try {
    return body(locked);
  } finally {
    release();
  }
}