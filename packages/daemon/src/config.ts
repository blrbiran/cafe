import { cafeHomeOf } from "@cafe/protocol/home";
import { readFileSync, realpathSync, existsSync } from "node:fs";
import { replaceFileImage } from "./proc/file-image.ts";
import { hostname } from "node:os";
import { join, resolve } from "node:path";
import { createHash, randomBytes } from "node:crypto";
import { parse, stringify } from "yaml";
import { z } from "zod";
import { DEFAULT_PORT } from "@cafe/protocol";

const ListenerPort = z.number().int().min(0).max(65535);
const SetPlaintextPort = ListenerPort.min(1);

export const CafeConfig = z.object({
  mode: z.enum(["daemon", "root"]).default("daemon"),
  host: z.string().default(() => hostname().replace(/\.local$/, "").replace(/[^a-zA-Z0-9_.-]/g, "-")),
  port: ListenerPort.default(DEFAULT_PORT),
  /** User-visible name for this Host (defaults to `host`). Renaming does not change Addresses. */
  displayName: z.string().optional(),
  /** Previous display names that still identify this Host. */
  aliases: z.array(z.string()).default([]),
  /** Old names kept for routing only (automatic on rename); not shown as the current label. */
  legacyAliases: z.array(z.string()).default([]),
  /** Address other Daemons should use to reach this one; defaults to first LAN IPv4. */
  advertise: z.string().optional(),
  token: z.string().default(() => randomBytes(16).toString("hex")),
  /** host:port of the Root Daemon (mode=daemon). */
  root: z.string().optional(),
  router: z
    .object({
      /** `provider/model`, resolved through pi's ModelRuntime. Unset = rules only. */
      model: z.string().optional(),
      fallback: z.enum(["rules", "root"]).default("rules"),
      /** Use recent declines as a weak tie-breaker between Baristas (docs/specs/v2-1-routing-hints.md). */
      learn: z.boolean().default(true),
      /** Give up on the model after this long and route with rules. */
      timeoutMs: z.number().int().positive().default(10_000),
      /** At most this many Order routings may ask the model at once. */
      concurrency: z.number().int().min(1).default(2),
    })
    .default({}),
  /** Automatic pruning: delete finished threads and stats older than `days`. Unset = never (use `cafe prune`). */
  retention: z.object({ days: z.number().int().positive().optional() }).default({}),
  /** Order / reply files. Blobs live under CAFE_HOME/artifacts, never in the Thread JSONL. */
  attachments: z
    .object({
      maxMb: z.number().int().positive().default(25),
      threadMaxMb: z.number().int().positive().default(100),
      maxCount: z.number().int().positive().default(10),
    })
    .default({}),
  /** LAN discovery over mDNS: the Root answers, a Daemon without `root` looks for one. */
  discovery: z.boolean().default(true),
  /** Root only: last known URLs of Daemons, for dial-back after the Root moves. */
  knownDaemons: z.record(z.string(), z.string()).default({}),
  /**
   * Root only: addresses a person set by hand. They win over whatever a child reports about itself,
   * because a child behind Docker/NAT only knows an address that is useless to everyone else (#75).
   */
  pinnedDaemons: z.record(z.string(), z.string()).default({}),
  /** Root only: display-name overrides for Daemons that may be offline when renamed. */
  hostNames: z.record(z.string(), z.object({ displayName: z.string().optional(), aliases: z.array(z.string()).default([]), legacyAliases: z.array(z.string()).default([]) })).default({}),
  /**
   * Transport security (v4-6 #61). `tls` is the default and there is no plaintext fallback; a TLS
   * failure is an error. `plaintext` is a deliberate local/isolation escape hatch, not a mode the
   * daemon picks by itself.
   */
  security: z
    .object({
      mode: z.enum(["tls", "plaintext"]).default("tls"),
      tls: z
        .object({
          /** Plaintext stays on `port`; this is the TLS listener's port (0 = pick a free one). */
          port: ListenerPort.default(4778),
          /** CA certificate path; defaults to `CAFE_HOME/tls/ca.crt`. */
          ca: z.string().optional(),
          /** TOFU pin for the CA (`cafe connect --ca-fingerprint`). */
          caFingerprint: z.string().optional(),
          /** Stable Root Host ID pinned together with the CA at enrollment. */
          rootHostId: z.string().optional(),
          /**
           * Ignored since Round 94 (#319 v10 B2): the per-peer leaf pin was removed. Still accepted so
           * an older config.yml loads; the per-peer check is the enrolled Host ID + key binding.
           */
          pins: z.record(z.string(), z.string()).default({}),
          /**
           * Extra names other machines dial this Host by (a VPN address, a DNS name), added to the
           * leaf next to every local IPv4 address (#91). `cafe daemon renew-cert --san` appends here.
           */
          sans: z.array(z.string()).default([]),
        })
        .default({}),
    })
    .default({}),
});
export type CafeConfig = z.infer<typeof CafeConfig>;

/** The object shape under defaults/optionals, or undefined for a leaf. */
function shapeOf(type: unknown): Record<string, unknown> | undefined {
  let t: any = type;
  for (let i = 0; i < 5 && t; i++) {
    const shape = t._def?.shape;
    if (shape) return typeof shape === "function" ? shape() : shape;
    t = t._def?.innerType;
  }
  return undefined;
}

function isRecord(type: unknown): boolean {
  let t: any = type;
  for (let i = 0; i < 5 && t; i++) {
    if (t._def?.typeName === "ZodRecord" || t._def?.type === "record") return true;
    t = t._def?.innerType;
  }
  return false;
}

function walkKeys(shape: Record<string, unknown>, prefix: string, keys: string[], records: string[]): void {
  for (const [name, type] of Object.entries(shape)) {
    const key = `${prefix}${name}`;
    keys.push(key);
    if (isRecord(type)) records.push(key);
    const inner = shapeOf(type);
    if (inner) walkKeys(inner, `${key}.`, keys, records);
  }
}

const SCHEMA_KEYS: string[] = [];
const RECORD_KEYS: string[] = [];
walkKeys(CafeConfig.shape as Record<string, unknown>, "", SCHEMA_KEYS, RECORD_KEYS);

/** Every dotted key the schema knows, down to the leaves (#94), for `cafe config get` and `set`. */
export const CONFIG_KEYS: readonly string[] = SCHEMA_KEYS;

/**
 * Is `key` one `cafe config get` / `set` accept? A known key, or an entry of a map-valued key
 * (`security.tls.pins.<host:port>`, `knownDaemons.<host>`).
 */
export function isConfigKey(key: string): boolean {
  return CONFIG_KEYS.includes(key) || RECORD_KEYS.some((r) => key.startsWith(`${r}.`) && key.length > r.length + 1);
}

/**
 * The path segments of a config key. A map entry's own name stays one segment even when it has dots
 * (`security.tls.pins.10.0.0.5:4778` → `security`, `tls`, `pins`, `10.0.0.5:4778`).
 */
export function configKeyPath(key: string): string[] {
  const record = RECORD_KEYS.filter((r) => key.startsWith(`${r}.`)).sort((a, b) => b.length - a.length)[0];
  return record ? [...record.split("."), key.slice(record.length + 1)] : key.split(".");
}

export function cafeHome(): string {
  return cafeHomeOf(process.env);
}

/**
 * How a config change reaches the running daemon: `hot` keys are applied by
 * `/api/reload`; everything else needs `cafe daemon restart`. Kept next to the
 * schema so CLI and Web describe the same contract.
 */
export function configApplyMode(key: string): "hot" | "restart-required" {
  // The CA pin changes nothing the listener owns: it is checked per connection, so it can change live.
  // `security.tls.pins.*` is ignored (#319 v10 B2); changing it needs no restart either.
  if (key === "security.tls.caFingerprint" || key.startsWith("security.tls.pins.")) return "hot";
  return key === "root" || key.startsWith("router.") ? "hot" : "restart-required";
}

/** Leaves worth comparing between config.yml and the running daemon. */
const DIFF_KEYS = [
  "mode",
  "host",
  "displayName",
  "port",
  "advertise",
  "root",
  "router.model",
  "router.fallback",
  "router.learn",
  "router.timeoutMs",
  "router.concurrency",
  "retention.days",
  "attachments.maxMb",
  "attachments.threadMaxMb",
  "attachments.maxCount",
  "discovery",
  "security.mode",
  "security.tls.port",
  "security.tls.ca",
  "security.tls.caFingerprint",
] as const;

function leaf(obj: unknown, key: string): unknown {
  return key.split(".").reduce<any>((o, k) => (o == null ? undefined : o[k]), obj);
}

export interface ConfigDiff {
  key: string;
  file: unknown;
  running: unknown;
  mode: "hot" | "restart-required";
}

/** Compare what is saved in config.yml with what the daemon is actually using. */
export function diffConfig(file: unknown, running: unknown): ConfigDiff[] {
  const out: ConfigDiff[] = [];
  for (const key of DIFF_KEYS) {
    const a = leaf(file, key);
    const b = leaf(running, key);
    // port: 0 means "pick a free port"; the running daemon reports the one it got.
    if (key === "port" && (a === 0 || a == null)) continue;
    if (JSON.stringify(a) === JSON.stringify(b)) continue;
    out.push({ key, file: a, running: b, mode: configApplyMode(key) });
  }
  return out;
}

/**
 * Walkthrough P2-3: the one way a pending change is written for a person, everywhere (`cafe config
 * diff`, `cafe daemon status`, the Web): what the daemon runs now -> what config.yml will make it.
 */
export function describeConfigChange(r: ConfigDiff): string {
  const show = (v: unknown) => (v === undefined ? "(not set)" : typeof v === "string" ? v : JSON.stringify(v));
  return `${r.key}: ${show(r.running)} -> ${show(r.file)} (${r.mode})`;
}

export function configPath(home = cafeHome()): string {
  return join(home, "config.yml");
}

/**
 * A short, stable id for a CAFE_HOME (its resolved path, hashed). The daemon reports it in
 * /api/health so `cafe daemon stop|restart` can tell its own daemon from another home's daemon
 * on the same port (#88). The path itself is not exposed.
 */
export function homeId(home = cafeHome()): string {
  let path = resolve(home);
  try {
    path = realpathSync(path);
  } catch {
    // A home that does not exist yet still has a stable id.
  }
  return createHash("sha256").update(path).digest("hex").slice(0, 16);
}

/**
 * Walkthrough P3-8: the step when another Home's daemon answers on this Home's port (the CLI's refusal
 * and `cafe doctor`). A fresh Home has no config.yml to "check" yet; `cafe config set` creates it and a
 * port change never talks to the other daemon. A CAFE_HOME set by mistake is the other cause, so it is named too.
 */
export function foreignDaemonStep(home: string): string {
  // The encrypted port does not follow `port`, so a second Home needs its own of both.
  // An unreadable config.yml must not replace this refusal with a parse error (code review M6).
  let port = DEFAULT_PORT;
  let tlsPort = 4778;
  try {
    const config = loadConfig(home);
    port = config.port;
    tlsPort = config.security.tls.port;
  } catch { /* the defaults */ }
  return `if ${home} is the Home you meant, give it its own ports (any free ones): cafe config set port ${port + 10} && cafe config set security.tls.port ${tlsPort + 10}; otherwise point CAFE_HOME at the Home that daemon belongs to`;
}

/**
 * The stored half of "this machine uses a hub": a Root address set by hand or by `cafe connect`, or
 * the Root identity an enrolment pinned. The one test for "standalone" wherever a config is read
 * without the daemon (`cafe init`, `cafe doctor`, the hub a `cafe host invite` would create).
 */
export function usesHub(config: Pick<CafeConfig, "mode" | "root" | "security">): boolean {
  return config.mode !== "root" && !!(config.root || config.security.tls.rootHostId);
}

/**
 * Round 165: `cafe daemon stop` leaves this file, so commands that only need a daemon (cafe ask,
 * cafe agents, an editor's cafe extension) do not start the one a person just stopped. The daemon
 * removes it when it starts, however it was started (cafe daemon start, restart, login autostart).
 */
export function stoppedMarker(home = cafeHome()): string {
  return join(home, "daemon.stopped");
}

export function configInitialized(home = cafeHome()): boolean {
  return existsSync(configPath(home));
}

/**
 * Read the config. Defaults fill anything missing. Only the daemon (and explicit writes such as
 * `cafe config set`) persist a generated config: a read-only command on an empty CAFE_HOME must
 * not create one, or "is this home initialized?" stops being answerable (#88).
 */
export class ConfigValidationError extends Error {
  readonly code: "bad_config" | "bad_config_value";
  constructor(code: ConfigValidationError["code"], message: string, next: string) {
    super(`${message}\nnext: ${next}`);
    this.code = code;
  }
}

function rawConfig(home: string): any {
  const text = readConfigText(home);
  try { return text === undefined ? {} : parse(text) ?? {}; }
  catch (error) {
    const line = (error as { linePos?: { line: number; col: number }[] }).linePos?.[0];
    throw new ConfigValidationError("bad_config", `${configPath(home)}: invalid YAML${line ? ` (line ${line.line}, column ${line.col})` : ""}`, `fix the YAML in ${configPath(home)}, then retry`);
  }
}

/** Older daemons did not publish an endpoint. Validate their configured candidate on its own. */
export function configuredListenerPort(home: string): number | undefined {
  try {
    const raw = rawConfig(home);
    const value = ListenerPort.default(DEFAULT_PORT).safeParse(raw?.port);
    return value.success && value.data > 0 ? value.data : undefined;
  } catch { return undefined; }
}

function configIssue(home: string, issue: z.ZodIssue, raw: unknown, editing?: string): ConfigValidationError {
  const key = issue.path.join(".") || editing || "config";
  const port = key === "port" || key === "security.tls.port";
  const value = port ? leaf(raw, key) : undefined;
  const shown = typeof value === "number" || typeof value === "string" ? ` ${JSON.stringify(value).slice(0, 100)}` : "";
  const part = port && (issue.code === "too_small" || issue.code === "too_big")
    ? `expected a port from ${key === "port" && editing ? 1 : 0} to 65535`
    : issue.message.replace(/\s+/g, " ");
  return new ConfigValidationError(editing ? "bad_config_value" : "bad_config", `${configPath(home)}: ${key}${shown}: ${part}`,
    port ? `cafe config set ${key} ${key === "port" ? DEFAULT_PORT : 0}` : editing ? `cafe config set ${key} <valid-value>` : `fix ${key} in ${configPath(home)}, then retry`);
}

export function loadConfig(home = cafeHome(), opts: { persist?: boolean } = {}): CafeConfig {
  const path = configPath(home);
  const raw = rawConfig(home);
  const parsed = CafeConfig.safeParse(raw);
  if (!parsed.success) throw configIssue(home, parsed.error.issues[0]!, raw);
  const cfg = parsed.data;
  // Persist generated defaults (token, host) so they stay stable across runs.
  if (opts.persist && !existsSync(path)) saveConfig(cfg, home);
  return cfg;
}

const DisplayConfig = CafeConfig.partial({ token: true });
const PersistedRole = CafeConfig.pick({ mode: true });

function readConfigText(home: string): string | undefined {
  try { return readFileSync(configPath(home), "utf8"); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

/** A config inspection may show operational defaults, but never invent an enrollment credential. */
export function readConfigForDisplay(home: string): z.infer<typeof DisplayConfig> | undefined {
  const text = readConfigText(home);
  return text === undefined ? undefined : DisplayConfig.parse(parse(text) ?? {});
}

export function replaceConfigBytes(home: string, bytes: Buffer, mode: number, beforeReplace?: () => void) {
  return replaceFileImage(configPath(home), bytes, mode, beforeReplace);
}

export function saveConfig(cfg: CafeConfig, home = cafeHome(), beforeReplace?: () => void) {
  return replaceConfigBytes(home, Buffer.from(stringify(cfg)), 0o600, beforeReplace);
}

/** A long-lived daemon can save a runtime-owned change, not undo an explicit disk role edit. */
export function saveRuntimeConfig(cfg: CafeConfig, home: string): void {
  const text = readConfigText(home);
  if (text === undefined) { saveConfig(cfg, home); return; }
  const saved = parse(text) ?? {};
  const { mode } = PersistedRole.parse(saved);
  // Listener settings belong to the next start. Do not replace them with this process's bound ports,
  // even when the saved value is absent or needs repair.
  saveConfig({ ...cfg, mode, port: saved.port, security: {
    ...cfg.security, tls: { ...cfg.security.tls, port: saved.security?.tls?.port },
  } }, home);
}

/** Set a dotted key (e.g. `router.model`) and persist. Returns the new config. */
export function setConfigValue(key: string, value: string, home = cafeHome()): CafeConfig {
  if (!isConfigKey(key)) throw new Error(`unknown config key '${key}'`);
  const raw = rawConfig(home);
  const parts = configKeyPath(key);
  let obj = raw;
  let schema: z.ZodTypeAny = CafeConfig;
  for (const p of parts.slice(0, -1)) {
    if (!obj || typeof obj !== "object" || Array.isArray(obj)) throw new ConfigValidationError("bad_config", `${configPath(home)}: ${key} needs a mapping`, `fix ${configPath(home)}, then retry`);
    // A map entry is data, not an object prototype property.
    if (!Object.hasOwn(obj, p) || obj[p] == null) Object.defineProperty(obj, p, { value: {}, enumerable: true, configurable: true, writable: true });
    obj = obj[p];
    schema = (shapeOf(schema)?.[p] as z.ZodTypeAny | undefined) ?? schema;
  }
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) throw new ConfigValidationError("bad_config", `${configPath(home)}: ${key} needs a mapping`, `fix ${configPath(home)}, then retry`);
  const last = parts.at(-1)!;
  let field = (shapeOf(schema)?.[last] as z.ZodTypeAny | undefined) ?? (isRecord(schema) ? schema._def.valueType : undefined);
  while (field instanceof z.ZodDefault || field instanceof z.ZodOptional) field = field._def.innerType;
  const port = key === "port" || key === "security.tls.port";
  let input: unknown = value === "" && !port ? undefined : value;
  if (field instanceof z.ZodNumber && /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(value)) input = Number(value);
  if (field instanceof z.ZodBoolean && (value === "true" || value === "false")) input = value === "true";
  Object.defineProperty(obj, last, { value: input, enumerable: true, configurable: true, writable: true });
  if (key === "port") {
    const direct = SetPlaintextPort.safeParse(input);
    if (!direct.success) throw configIssue(home, { ...direct.error.issues[0]!, path: parts }, raw, key);
  }
  const next = CafeConfig.safeParse(raw);
  if (!next.success) throw configIssue(home, next.error.issues[0]!, raw, key);
  saveConfig(next.data, home);
  return next.data;
}
