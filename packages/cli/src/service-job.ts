import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { userInfo } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { assertFileImage, type FileImage } from "../../daemon/src/proc/file-image.ts";
import { acquireSidecarLock } from "../../daemon/src/writer-lease.ts";
import { processAlive } from "@cafe/protocol/local-daemon";
import { lockHolder } from "./context.ts";
import { CliError } from "./errors.ts";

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

export type ServiceJobRunner = (cmd: string[], timeoutMs?: number) => ServiceJobRunnerResult;

/**
 * The job is per OS account, so every Home's start, restart and install takes this lock, also a Home that
 * is not the job's. They queue instead of failing; the limit is above the 10 s a restart waits for its daemon to stop.
 */
const SERVICE_JOB_LOCK_WAIT_MS = 15_000;

export interface ServiceJobOptions {
  platform?: NodeJS.Platform;
  uid?: number;
  accountHome?: string;
  file?: string;
  label?: string;
  lockDir?: string;
  /** How long to wait for another Home's operation on the same job (default `SERVICE_JOB_LOCK_WAIT_MS`). */
  lockWaitMs?: number;
  runner?: ServiceJobRunner;
}

export function serviceJob(_cafeHome: string, opts: ServiceJobOptions = {}): ServiceJobIdentity | undefined {
  const platform = opts.platform ?? process.platform;
  if (platform !== "darwin" && platform !== "linux") return undefined;
  const accountHome = opts.accountHome ?? safeAccountHome();
  const uid = opts.uid ?? process.getuid?.() ?? 0;
  // An isolated account home (CAFE_SERVICE_ACCOUNT_HOME, checks only) is also a different job: the
  // manager's job namespace is per OS user, so the real label would find the real account's job.
  const isolated = !opts.accountHome && process.env.CAFE_SERVICE_ACCOUNT_HOME;
  const suffix = isolated ? `.isolated-${createHash("sha256").update(isolated).digest("hex").slice(0, 8)}` : "";
  const label = opts.label ?? (platform === "darwin" ? `dev.cafe.daemon${suffix}` : suffix ? `cafe${suffix}.service` : "cafe.service");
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

/**
 * The OS account home whose autostart job cafe manages: one job per account. Round 171:
 * `CAFE_SERVICE_ACCOUNT_HOME` points it elsewhere so an isolated check (scripts/check-hub-follow.ts)
 * never sees, and never refuses because of, the real account's job.
 */
export function safeAccountHome(): string {
  if (process.env.CAFE_SERVICE_ACCOUNT_HOME) return process.env.CAFE_SERVICE_ACCOUNT_HOME;
  try {
    return userInfo().homedir;
  } catch {
    return "/";
  }
}

/** How long launchd (ThrottleInterval) and systemd (RestartSec) wait before restarting a daemon that exited. */
export const SERVICE_RESTART_SECONDS = 10;
const MANAGER_QUERY_TIMEOUT_MS = 5_000;

export const defaultRunner: ServiceJobRunner = (cmd, budget) => {
  // launchctl can wait for the remaining ThrottleInterval of a recently stopped job.
  // Give that bounded wait time to finish instead of declaring the release failed halfway through.
  const timeout = MANAGER_QUERY_TIMEOUT_MS + (cmd[0] === "launchctl" && cmd[1] === "kickstart" ? SERVICE_RESTART_SECONDS * 1000 : 0);
  try {
    const stdout = execFileSync(cmd[0]!, cmd.slice(1), {
      encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: Math.min(timeout, budget ?? timeout),
      ...(budget === undefined ? {} : { killSignal: "SIGKILL" as const }),
      env: { ...process.env, LC_ALL: "C" },
    });
    return { ok: true, stdout, stderr: "" };
  } catch (error) {
    const e = error as { stdout?: Buffer | string; stderr?: Buffer | string; message?: string; status?: number | null; code?: string; signal?: NodeJS.Signals | null };
    const stdout = String(e.stdout ?? "");
    // A normal nonzero exit can report its state entirely on stdout (systemctl is-enabled).
    // A timed-out child can still exit with a numeric status if it handles SIGTERM.
    const exited = typeof e.status === "number" && e.status > 0 && e.code === undefined && !e.signal;
    const fallback = exited && stdout.trim() ? "" : e.message ?? "";
    // launchctl's "Try re-running the command as root" is wrong advice for a per-user (gui/<uid>) job.
    const stderr = String(e.stderr ?? "").replace(/\n?Try re-running the command as root[^\n]*/g, "").trim();
    return { ok: false, stdout, stderr: stderr || fallback };
  }
};

export type ServiceJobObservation =
  | { kind: "absent"; job: ServiceJobIdentity; detail: string }
  | { kind: "owned"; job: ServiceJobIdentity; home: string; detail: string; loaded: boolean; enabled: boolean; active: boolean; mainPid?: number; node?: string; path?: string; bin?: string }
  | { kind: "foreign"; job: ServiceJobIdentity; home?: string; detail: string }
  | {
    kind: "unknown"; job: ServiceJobIdentity; detail: string; standaloneLinux?: true;
    /** Linux, systemctl could not reach the user bus: "none" there is no user manager; "unset" there is one, but this shell does not name it. */
    userBus?: "none" | "unset";
  };

type Disk = { kind: "missing" } | { kind: "ok"; home?: string; node?: string; path?: string; bin?: string; argv?: string[]; raw: string } | { kind: "unreadable"; detail: string };
type Manager =
  | { kind: "failed"; detail: string }
  | { kind: "absent" }
  | { kind: "loaded"; home?: string; node?: string; path?: string; bin?: string; source?: string; argv?: string[]; active: boolean; enabled: boolean; mainPid?: number; drift: boolean; linux?: { fileState: string; running: boolean; queued: boolean; dropIns: boolean } };

const xmlUnescape = (s: string) => s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, "\"").replace(/&apos;/g, "'").replace(/&amp;/g, "&");

/** Tokenize the supported quoted strings without losing empty arguments or literal escapes. */
function readWords(text: string): string[] | undefined {
  const words: string[] = [];
  const token = /[ \t]*(?:"((?:[^"\\]|\\.)*)"|([^\s"'\\]+))(?=[ \t]|$)/y;
  text = text.trim();
  while (token.lastIndex < text.length) {
    const match = token.exec(text);
    if (!match) return undefined;
    let valid = true;
    const value = match[1]?.replace(/\\(x[\da-fA-F]{2}|.)/g, (_, escape: string) => {
      if (escape === '"' || escape === "\\") return escape;
      if (escape === "s") return " ";
      if (/^x[0-7][\da-fA-F]$/.test(escape)) return String.fromCharCode(Number.parseInt(escape.slice(1), 16));
      valid = false;
      return "";
    }) ?? match[2]!;
    if (!valid || /[\x00-\x1f\x7f�]/.test(value)) return undefined;
    words.push(value);
  }
  return words;
}

function readEnvironment(entries: string[]): { home?: string; path?: string } {
  let home: string | undefined;
  let path: string | undefined;
  for (const value of entries) {
    if (value.startsWith("CAFE_HOME=")) home = value.slice("CAFE_HOME=".length);
    if (value.startsWith("PATH=")) path = value.slice("PATH=".length);
  }
  return { home, path };
}

const assignment = /^[A-Za-z_][A-Za-z0-9_]*=/;
const linuxServiceKeys = new Set(["Type", "ExecStart", "Environment", "Restart", "RestartSec", "StandardOutput", "StandardError"]);

function supportedDaemonArgv(argv: string[] | undefined): argv is string[] {
  return !!argv && argv.length === 4 && !!argv[0] && !!argv[1] && argv[2] === "daemon" && argv[3] === "run";
}

/** Read only the single-service grammar Cafe writes. Do not infer ownership from another section. */
function readLinuxDisk(raw: string): { home: string; path?: string; argv: string[] } | undefined {
  let section: string | undefined;
  let argv: string[] | undefined;
  let entries: string[] = [];
  for (const rawLine of raw.split("\n")) {
    const line = rawLine.trim();
    if (!line || /^[#;]/.test(line)) continue;
    if (line.endsWith("\\")) return undefined;
    if (/^\[[^\]]+\]$/.test(line)) {
      section = line;
      continue;
    }
    if (section !== "[Service]") continue;
    const equals = line.indexOf("=");
    const key = line.slice(0, equals).trim();
    if (equals < 0 || !linuxServiceKeys.has(key)) return undefined;
    if (key === "ExecStart" || key === "Environment") {
      const words = readWords(line.slice(equals + 1));
      if (!words) return undefined;
      if (key === "ExecStart") {
        if (argv) return undefined;
        argv = words;
      } else if (!words.length) entries = [];
      else if (!words.every((word) => assignment.test(word))) return undefined;
      else entries.push(...words);
    }
  }
  const { home, path } = readEnvironment(entries);
  // ExecStart exposes the pre-expansion vector. The literal-path grammar cannot verify specifiers
  // or launch-time environment substitutions, even when the manager and disk strings agree.
  if (!home || !isAbsolute(home) || !supportedDaemonArgv(argv) || !argv.slice(0, 2).every(isAbsolute)) return undefined;
  if ([...argv, home, path ?? ""].some((value) => /[$%]/.test(value))) return undefined;
  return { home, path, argv };
}

/**
 * The systemd unit name as a D-Bus object path. Every byte that is not ASCII alphanumeric is
 * escaped as `_xx` (lowercase hex), as is a leading digit; `cafe.service` becomes `cafe_2eservice`.
 */
export function unitObjectPath(label: string): string {
  const escaped = [...Buffer.from(label, "utf8")]
    .map((byte, i) => (i === 0 ? /[A-Za-z]/ : /[A-Za-z0-9]/).test(String.fromCharCode(byte))
      ? String.fromCharCode(byte) : `_${byte.toString(16).padStart(2, "0")}`)
    .join("");
  return `/org/freedesktop/systemd1/unit/${escaped}`;
}

const execStartType = "a(sasbttttuii)";
type EffectiveLinux = { node: string; argv: string[]; environment: string[] };

/** Legacy busctl prints typed, counted values, with eight status fields after argv. */
function parseBusctlText(lines: string[]): EffectiveLinux | undefined {
  const exec = readWords(lines[0]!);
  const env = readWords(lines[1]!);
  if (!exec || !env || exec[0] !== execStartType || exec[1] !== "1" || env[0] !== "as") return undefined;
  if (!/^\d+$/.test(exec[3] ?? "") || !/^\d+$/.test(env[1] ?? "")) return undefined;
  const end = 4 + Number(exec[3]);
  if (end + 8 !== exec.length || 2 + Number(env[1]) !== env.length) return undefined;
  if (exec[end] !== "false" || !exec.slice(end + 1, end + 6).every((word) => /^\d+$/.test(word)) ||
      !exec.slice(end + 6).every((word) => /^-?\d+$/.test(word))) return undefined;
  const environment = env.slice(2);
  if (!environment.every((word) => assignment.test(word))) return undefined;
  return { node: exec[2]!, argv: exec.slice(4, end), environment };
}

const strings = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((item) => typeof item === "string" && !item.includes("�"));

function parseBusctlJson(lines: string[]): EffectiveLinux | undefined {
  try {
    const [exec, env] = lines.map((line) => JSON.parse(line));
    if (exec?.type !== execStartType || !Array.isArray(exec.data) || exec.data.length !== 1) return undefined;
    const record = exec.data[0];
    if (!Array.isArray(record) || record.length !== 10 || typeof record[0] !== "string" || !strings(record[1]) || record[2] !== false) return undefined;
    if (!record.slice(3).every((field, i) => Number.isInteger(field) && (i >= 5 || field >= 0))) return undefined;
    const environment: unknown = env?.data;
    if (env?.type !== "as" || !strings(environment) || !environment.every((word) => assignment.test(word))) return undefined;
    return { node: record[0], argv: record[1], environment };
  } catch {
    return undefined;
  }
}

function readLinuxEffective(job: ServiceJobIdentity, runner: ServiceJobRunner): EffectiveLinux | { detail: string } {
  const args = ["get-property", "org.freedesktop.systemd1", unitObjectPath(job.label), "org.freedesktop.systemd1.Service", "ExecStart", "Environment"];
  const json = runner(["busctl", "--user", "--json=short", ...args]);
  // An unsupported option is a local parser error. A bus or service error is never a fallback.
  const legacy = !json.ok && /^(?:busctl: )?(?:unrecognized option ['‘]--json=short['’]|Unknown option --json(?: \(see --help\))?)$/.test(json.stderr.trim());
  const result = legacy ? runner(["busctl", "--user", ...args]) : json;
  if (!result.ok) return { detail: result.stderr || "busctl get-property failed" };
  const lines = result.stdout.trim().split("\n");
  const effective = lines.length === 2 ? (legacy ? parseBusctlText(lines) : parseBusctlJson(lines)) : undefined;
  if (!effective?.argv.length || effective.node !== effective.argv[0]) {
    return { detail: "the effective ExecStart and Environment are not verifiable" };
  }
  return effective;
}

function readDisk(job: ServiceJobIdentity): Disk {
  try {
    if (!lstatSync(job.file).isFile()) return { kind: "unreadable", detail: "not a regular file" };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { kind: "missing" };
    return { kind: "unreadable", detail: (error as Error).message };
  }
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
      argv: strings,
      path: xmlUnescape(/<key>PATH<\/key>\s*<string>([\s\S]*?)<\/string>/.exec(raw)?.[1] ?? "") || undefined,
    };
  }
  const definition = readLinuxDisk(raw);
  if (!definition) return { kind: "unreadable", detail: "the Linux unit is not a supported literal Cafe service definition" };
  return { kind: "ok", raw, ...definition, node: definition.argv[0], bin: definition.argv[1] };
}

function launchdArguments(text: string): string[] | undefined {
  const block = /^(\t*)arguments = \{\n([\s\S]*?)^\1\}$/m.exec(text);
  if (!block?.[2]) return undefined;
  const prefix = `${block[1]}\t`;
  const lines = block[2].slice(0, -1).split("\n");
  // Remove exactly the structural tab prefix; empty arguments and trailing spaces are data.
  if (!lines.every((line) => line.startsWith(prefix))) return undefined;
  return lines.map((line) => line.slice(prefix.length));
}

function readManager(job: ServiceJobIdentity, runner: ServiceJobRunner, forInstall = false): Manager {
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
      source: /^\s*path = (.*)$/m.exec(text)?.[1]?.trim(),
      argv: launchdArguments(text),
      active: /^\s*state = running/m.test(text) && !!pid,
      enabled: !/^\s*disabled = true/m.test(text),
      mainPid: pid && pid > 0 ? pid : undefined,
      drift: false,
    };
  }
  if (!standardLinuxBus(job)) return { kind: "failed", detail: "the user service manager address is not the standard local address" };
  const props = ["Id", "LoadState", "ActiveState", "MainPID", "UnitFileState", "FragmentPath", "DropInPaths", "NeedDaemonReload", ...(forInstall ? ["Job"] : [])];
  const shown = runner(["systemctl", "--user", "show", job.label, "--no-pager", ...props.flatMap((p) => ["-p", p])]);
  if (!shown.ok) return { kind: "failed", detail: shown.stderr || "systemctl --user show failed" };
  const values = new Map<string, string>();
  for (const line of shown.stdout.trimEnd().split("\n")) {
    const at = line.indexOf("=");
    const key = line.slice(0, at);
    if (at < 1 || values.has(key)) return { kind: "failed", detail: "malformed systemd unit state" };
    values.set(key, line.slice(at + 1));
  }
  const activeState = values.get("ActiveState") ?? "";
  const pid = values.get("MainPID") ?? "";
  const reload = values.get("NeedDaemonReload");
  const mainPid = Number(pid);
  if (!props.every((key) => values.has(key)) || !/^\d+$/.test(pid) || mainPid > 0xffffffff ||
      !["active", "reloading", "inactive", "failed", "activating", "deactivating", "maintenance", "refreshing"].includes(activeState) ||
      (reload !== "yes" && reload !== "no")) {
    return { kind: "failed", detail: "the systemd unit state is incomplete" };
  }
  if (values.get("Id") !== job.label) return { kind: "failed", detail: "systemd loaded an alias or a different unit" };
  const load = values.get("LoadState");
  const queued = forInstall && values.get("Job") !== "";
  if (load === "not-found" && activeState === "inactive" && mainPid === 0 && !values.get("FragmentPath") && !values.get("DropInPaths") && reload === "no") {
    return queued ? { kind: "failed", detail: "systemd reports a queued job for a missing unit" } : { kind: "absent" };
  }
  if (load !== "loaded") return { kind: "failed", detail: `LoadState=${load ?? "(missing)"}` };
  const effective = readLinuxEffective(job, runner);
  if ("detail" in effective) return { kind: "failed", detail: `the effective definition is not readable: ${effective.detail}` };
  const { home, path } = readEnvironment(effective.environment);
  if (!home || !isAbsolute(home) || /[$%]/.test(home)) return { kind: "failed", detail: "the effective Home is not an absolute literal path" };
  return {
    kind: "loaded",
    home,
    path,
    node: effective.node,
    bin: effective.argv[1],
    source: values.get("FragmentPath") || undefined,
    argv: effective.argv,
    // `deactivating` still owns a writer; only a unit with no process is stopped.
    active: mainPid > 0 || !["inactive", "failed"].includes(activeState),
    enabled: /^enabled/.test(values.get("UnitFileState") ?? ""),
    mainPid: mainPid > 0 ? mainPid : undefined,
    drift: reload !== "no" || !!values.get("DropInPaths"),
    ...(forInstall ? { linux: { fileState: values.get("UnitFileState")!, running: activeState === "active" && mainPid > 0,
      queued, dropIns: !!values.get("DropInPaths") } } : {}),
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

function standardLinuxBus(job: ServiceJobIdentity): boolean {
  const runtime = `/run/user/${job.uid}`;
  const envRuntime = process.env.XDG_RUNTIME_DIR;
  const envBus = process.env.DBUS_SESSION_BUS_ADDRESS;
  return (!envRuntime || envRuntime === runtime) && (!envBus || envBus === `unix:path=${runtime}/bus`);
}

/**
 * Why systemctl could not reach this account's user bus, if that is the failure: "none" when the user
 * manager is not running (no login session, no linger: the standalone exception belongs only to this),
 * "unset" when it runs but this shell has no XDG_RUNTIME_DIR (su, sudo -u on a lingering account).
 */
function linuxUserBus(job: ServiceJobIdentity, detail: string): "none" | "unset" | undefined {
  const absentBus = /^Failed to connect to (?:bus|user scope bus via local transport): (?:No such file or directory|No medium found|\$DBUS_SESSION_BUS_ADDRESS and \$XDG_RUNTIME_DIR not defined)\b/;
  if (job.platform !== "linux" || !absentBus.test(detail) || !standardLinuxBus(job)) return undefined;
  const runtime = `/run/user/${job.uid}`;
  if ([join(runtime, "systemd", "private"), join(runtime, "bus")].every(definitionMissing)) return "none";
  return process.env.XDG_RUNTIME_DIR ? undefined : "unset";
}

/** The one wording of a job this command must not touch: what is wrong, and what to do about it. */
export function serviceJobError(observation: Extract<ServiceJobObservation, { kind: "foreign" | "unknown" }>): CliError {
  const code = `service_job_${observation.kind}`;
  const uid = observation.job.uid;
  const next = observation.kind === "unknown" && observation.userBus === "none"
    ? `systemd --user is not running for this login, so autostart cannot be managed from it.\nnext: run this from a direct login as this user (SSH or console, not su or sudo -u), or ask an admin for sudo loginctl enable-linger ${userInfo().username}; until then cafe daemon start runs the daemon without autostart`
    : observation.kind === "unknown" && observation.userBus === "unset"
      ? `this shell does not name your systemd --user (XDG_RUNTIME_DIR is not set, as after su or sudo -u).\nnext: export XDG_RUNTIME_DIR=/run/user/${uid} and run the command again`
      : "next: check CAFE_HOME and the installed service definition before retrying";
  return new CliError(code, `${code}: ${observation.detail}\n${next}`);
}

/**
 * Read the persistent definition and the manager's effective definition. A missing unit is
 * absent only when the manager is readable and says so; a definition file without the manager,
 * or a manager without a readable file, is owned/unknown rather than silently unmanaged.
 */
export function observeServiceJob(job: ServiceJobIdentity, cafeHome: string, runner: ServiceJobRunner = defaultRunner): ServiceJobObservation {
  const disk = readDisk(job);
  const manager = readManager(job, runner);
  if (disk.kind === "unreadable") return { kind: "unknown", job, detail: `the definition file is unreadable: ${disk.detail}` };
  if (manager.kind === "failed") {
    return {
      kind: "unknown", job, detail: `the service manager is not readable: ${manager.detail}`,
      ...((bus) => bus ? { userBus: bus, ...(disk.kind === "missing" && bus === "none" ? { standaloneLinux: true as const } : {}) } : {})(linuxUserBus(job, manager.detail)),
    };
  }

  if (manager.kind === "absent") {
    if (disk.kind === "missing") return { kind: "absent", job, detail: "no definition file and the manager reports no job" };
    if (!disk.home) return { kind: "unknown", job, detail: "the definition file does not name a CAFE_HOME" };
    if (!sameHome(disk.home, cafeHome)) return { kind: "foreign", job, home: disk.home, detail: `the installed job belongs to ${disk.home}` };
    return { kind: "owned", job, home: disk.home, detail: "installed but not loaded", loaded: false, enabled: false, active: false, node: disk.node, path: disk.path, bin: disk.bin };
  }

  if (manager.drift) return { kind: "unknown", job, detail: "the manager has not reloaded the definition on disk or has drop-ins" };
  if (manager.source && canonical(manager.source) !== canonical(job.file)) {
    return { kind: "unknown", job, detail: `the manager loaded ${manager.source}, not ${job.file}` };
  }
  if (disk.kind === "missing") {
    return { kind: "unknown", job, detail: "a loaded job has no persistent definition file" };
  }
  // The manager must have loaded this exact file (launchd `path`, systemd `FragmentPath`). A
  // transient or runtime unit with no source is not the definition we manage.
  if (!manager.source) return { kind: "unknown", job, detail: "the loaded job's source is not readable" };
  // Ownership comes first: a job that belongs to another Home is foreign even when its arguments
  // have drifted, so it never blocks this Home's manual start.
  if (!disk.home || !manager.home) return { kind: "unknown", job, detail: "the loaded or on-disk definition does not name a CAFE_HOME" };
  if (!sameHome(disk.home, manager.home)) return { kind: "unknown", job, detail: `the definition on disk names ${disk.home} but the manager runs ${manager.home}` };
  if (!sameHome(disk.home, cafeHome)) return { kind: "foreign", job, home: disk.home, detail: `the job belongs to ${disk.home}` };
  // Both platforms compare the complete argument vector: the same node, the same cafe entry and
  // exactly `daemon run`. A display-text split cannot be trusted, so an unreadable vector refuses.
  const loaded = manager.argv;
  const declared = disk.argv;
  if (!loaded || !declared) {
    return { kind: "unknown", job, detail: "the loaded or on-disk argument vector is not readable" };
  }
  if (loaded.length !== declared.length || !loaded.every((arg, i) => arg === declared[i])) {
    return { kind: "unknown", job, detail: "the loaded arguments differ from the definition file" };
  }
  if (!supportedDaemonArgv(loaded) || manager.node !== loaded[0]) {
    return { kind: "unknown", job, detail: "the loaded arguments are not the supported `cafe daemon run` definition" };
  }
  if (job.platform === "linux" && manager.path !== disk.path) return { kind: "unknown", job, detail: "the loaded PATH differs from the definition file" };
  return {
    kind: "owned", job, home: disk.home, detail: "the definition and the manager agree", loaded: true,
    enabled: manager.enabled, active: manager.active, mainPid: manager.mainPid,
    node: manager.node ?? disk.node, path: manager.path ?? disk.path, bin: manager.bin ?? disk.bin,
  };
}

export function definitionMissing(file: string): boolean {
  try {
    lstatSync(file);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT";
  }
}

type LinuxEnablement = "enabled" | "enabled-runtime" | "disabled" | "not-found";
export type LinuxInstallState = { loaded: boolean; enablement: LinuxEnablement; quiescent: boolean; runningPid?: number };

function linuxInstallState(job: ServiceJobIdentity, runner: ServiceJobRunner, home: string, expected: FileImage | undefined, transition?: { prior?: FileImage }): LinuxInstallState {
  assertFileImage(job.file, expected);
  const manager = readManager(job, runner, true);
  if (manager.kind === "failed") throw new Error(`cannot verify the systemd install: ${manager.detail}`);
  if (manager.kind === "absent") {
    // A not-found load state does not prove there are no enablement links.
    const result = runner(["systemctl", "--user", "is-enabled", job.label]);
    const value = result.stdout.trim();
    if (result.ok || result.stderr.trim() || (value !== "not-found" && value !== "disabled")) {
      throw new Error("cannot verify enablement of the unloaded systemd unit");
    }
    if (!expected && value !== "not-found") throw new Error("systemd still sees a definition for the missing unit");
    return { loaded: false, enablement: value, quiescent: true };
  }
  const state = manager.linux!;
  if (!expected || !manager.source || canonical(manager.source) !== canonical(job.file) || state.dropIns || (manager.drift && !transition)) {
    throw new Error("cannot verify the systemd fragment and its effective definition");
  }
  const matches = (image?: FileImage) => {
    const disk = image && readLinuxDisk(image.bytes.toString("utf8"));
    return !!disk && sameHome(disk.home, home) && !!manager.home && sameHome(manager.home, disk.home) &&
      manager.path === disk.path && manager.node === disk.argv[0] && manager.argv?.length === disk.argv.length &&
      disk.argv.every((arg, i) => arg === manager.argv![i]);
  };
  if (!matches(expected) && !(manager.drift && matches(transition?.prior))) throw new Error("systemd does not refer to the expected install image");
  const enablement = state.fileState;
  if (enablement !== "enabled" && enablement !== "enabled-runtime" && enablement !== "disabled") {
    throw new Error(`cannot preserve systemd enablement (${enablement || "unknown"})`);
  }
  return { loaded: true, enablement, quiescent: !manager.active && !state.queued,
    ...(state.running && !state.queued ? { runningPid: manager.mainPid } : {}) };
}

/** A complete override map plus the generated, default-enabled definition determines enablement. */
function launchdDisabled(stdout: string, label: string): boolean {
  const rows = stdout.trim().split(/\r?\n/).map((line) => line.trim());
  const invalid = () => new Error("launchd disabled override readback is not recognized");
  if (rows.shift() !== "disabled services = {" || rows.pop() !== "}") throw invalid();
  const overrides = new Map<string, string>();
  for (const row of rows) {
    if (!row) continue;
    const match = /^"([^"\\]+)"\s*=>\s*(enabled|disabled)$/.exec(row);
    if (!match || overrides.has(match[1])) throw invalid();
    overrides.set(match[1], match[2]);
  }
  return overrides.get(label) === "disabled";
}

export interface LockedServiceJob {
  readonly job: ServiceJobIdentity;
  inspectLinuxInstall(home: string, expected: FileImage | undefined, transition?: { prior?: FileImage }): LinuxInstallState;
  linuxInstallCommand(op: "daemon-reload" | "start" | "stop" | "enable" | "disable"): void;
  inspect(cafeHome: string, deadline?: number): ServiceJobObservation;
  install(cafeHome: string, definition: { file: string; content: string }): void;
  unloadLaunchdForInstall(cafeHome: string, expected: FileImage | undefined): void;
  requireUnloadedLaunchd(expected: FileImage | undefined): void;
  bootstrapUnloadedLaunchd(expected: FileImage): void;
  /**
   * Installing autostart is the person asking for login start: a `launchctl disable` override left on
   * the label (it makes bootstrap fail with "5: Input/output error") is lifted. True when it was there.
   */
  enableLaunchd(): boolean;
  uninstall(cafeHome: string): boolean;
  /** Start the installed job; a launchd job that was booted out (not disabled) is bootstrapped again. */
  start(cafeHome: string): "started" | "absent";
  retarget(cafeHome: string, definition: { file: string; content: string }): "retargeted" | "absent";
}

export function lockServiceJob(job: ServiceJobIdentity, opts: ServiceJobOptions = {}): { locked: LockedServiceJob; release: () => void } {
  const directory = opts.lockDir ?? (job.platform === "darwin"
    ? join(job.accountHome, "Library", "Application Support", "cafe", "service-jobs")
    : join(job.accountHome, ".local", "state", "cafe", "service-jobs"));
  const name = `${job.platform}-${job.uid}-${job.label.replace(/[^a-zA-Z0-9._-]/g, "_")}.db`;
  const release = acquireSidecarLock(directory, name, "service job lock", opts.lockWaitMs ?? SERVICE_JOB_LOCK_WAIT_MS);
  if (!release) throw new CliError("service_job_busy", `service_job_busy: another cafe command is still changing ${job.label}\nnext: wait for it to finish, then run this again`);
  const runner = opts.runner ?? defaultRunner;
  const beforeDeadline = (deadline: number): ServiceJobRunner => (cmd) => {
    const remaining = Math.floor(deadline - performance.now());
    if (remaining <= 0) throw new Error("launchd recovery deadline expired");
    return runner(cmd, remaining);
  };
  const run = (cmd: string[], ignore = false, using = runner) => {
    const result = using(cmd);
    if (!result.ok && !ignore) throw new Error(`${cmd.join(" ")} failed: ${result.stderr.trim() || result.stdout.trim() || "unknown error"}`);
    return result;
  };
  const requireOwned = (cafeHome: string, using = runner) => {
    const observation = observeServiceJob(job, cafeHome, using);
    if (observation.kind === "owned") return observation;
    if (observation.kind === "absent") return undefined;
    throw serviceJobError(observation);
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
  const unloadLaunchd = (verifyLoaded?: () => boolean) => {
    if (verifyLoaded) {
      if (!verifyLoaded()) return;
    } else {
      const current = readManager(job, runner);
      if (current.kind === "absent") return;
      if (current.kind === "failed") throw new Error(`service_stop_unverified: ${current.detail}`);
    }
    run(["launchctl", "bootout", `${job.domain}/${job.label}`]);
    if (!waitFor(() => readManager(job, runner).kind === "absent")) {
      throw new Error(`service_stop_unverified: ${job.label} is still visible; ${job.file} was kept`);
    }
  };
  const requireUnloadedLaunchd = (expected: FileImage | undefined) => {
    if (job.platform !== "darwin" || readManager(job, runner).kind !== "absent") {
      throw new Error("cannot prove the launchd job is unloaded");
    }
    assertFileImage(job.file, expected);
  };
  const restart = (active: boolean, enabled: boolean) => {
    if (job.platform === "darwin") run(["launchctl", "kickstart", `${job.domain}/${job.label}`]);
    else if (active) run(["systemctl", "--user", "restart", job.label]);
    else if (enabled) run(["systemctl", "--user", "start", job.label]);
  };
  const locked: LockedServiceJob = {
    job,
    inspectLinuxInstall(home, expected, transition) {
      if (job.platform !== "linux") throw new Error("expected a systemd install");
      return linuxInstallState(job, runner, home, expected, transition);
    },
    linuxInstallCommand(op) {
      if (job.platform !== "linux") throw new Error("expected a systemd install");
      run(["systemctl", "--user", op, ...(op === "daemon-reload" ? [] : [job.label])]);
    },
    inspect: (cafeHome, deadline) => observeServiceJob(job, cafeHome, deadline === undefined ? runner : beforeDeadline(deadline)),
    install(cafeHome, definition) {
      if (definition.file !== job.file) throw new Error(`service_job_mismatch: ${definition.file} is not ${job.file}`);
      const before = requireOwned(cafeHome);
      mkdirSync(dirname(job.file), { recursive: true });
      if (job.platform === "darwin") {
        if (before) unloadLaunchd();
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
    unloadLaunchdForInstall(cafeHome, expected) {
      if (job.platform !== "darwin") throw new Error("expected a launchd job");
      const before = requireOwned(cafeHome);
      assertFileImage(job.file, expected);
      if (before?.loaded) unloadLaunchd(() => {
        const verified = requireOwned(cafeHome);
        assertFileImage(job.file, expected);
        return verified?.loaded === true;
      });
      requireUnloadedLaunchd(expected);
    },
    requireUnloadedLaunchd,
    bootstrapUnloadedLaunchd(expected) {
      requireUnloadedLaunchd(expected);
      run(["launchctl", "bootstrap", job.domain, job.file]);
    },
    enableLaunchd() {
      if (job.platform !== "darwin") throw new Error("expected a launchd job");
      // An override list this parser does not recognize is not a reason to refuse the install: bootstrap
      // then reports launchd's own error.
      let disabled = false;
      try {
        disabled = launchdDisabled(run(["launchctl", "print-disabled", job.domain]).stdout, job.label);
      } catch {
        return false;
      }
      if (!disabled) return false;
      run(["launchctl", "enable", `${job.domain}/${job.label}`]);
      return true;
    },
    uninstall(cafeHome) {
      const before = requireOwned(cafeHome);
      if (!before) return false;
      if (job.platform === "darwin") {
        unloadLaunchd();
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
      // Starting a job whose process is still there does nothing, and a stopped daemon lets go of its Home
      // before its process ends. One that holds the Home is a running or starting daemon: nothing to wait for.
      const old = before.active ? before.mainPid : undefined;
      if (old) waitFor(() => !processAlive(old) || lockHolder(cafeHome) === old, 10_000);
      if (job.platform === "linux") run(["systemctl", "--user", "start", job.label]);
      else if (before.loaded) run(["launchctl", "kickstart", `${job.domain}/${job.label}`]);
      else {
        // Booted out by hand, or not loaded at login: the definition is ours, so load it (RunAtLoad starts
        // it). A disabled label is the person's choice and is not overridden by a start.
        if (launchdDisabled(run(["launchctl", "print-disabled", job.domain]).stdout, job.label)) {
          throw new Error(`service_job_disabled: launchd has ${job.label} disabled, so it does not start\nnext: cafe daemon install turns autostart back on (or cafe daemon uninstall, then cafe daemon start runs it without autostart)`);
        }
        run(["launchctl", "bootstrap", job.domain, job.file]);
      }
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
        unloadLaunchd();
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

export async function withServiceJob<T>(job: ServiceJobIdentity, body: (locked: LockedServiceJob) => T | Promise<T>, opts: ServiceJobOptions = {}): Promise<T> {
  const { locked, release } = lockServiceJob(job, opts);
  try {
    return await body(locked);
  } finally {
    release();
  }
}