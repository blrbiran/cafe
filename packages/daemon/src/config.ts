import { cafeHomeOf } from "@cafe/protocol/home";
import { closeNames } from "@cafe/protocol/suggest";
import { issueText, shapeOf } from "@cafe/protocol/validation";
import { readFileSync, realpathSync, existsSync, lstatSync } from "node:fs";
import { assertFileImage, readFileImage, replaceFileImage } from "./proc/file-image.ts";
import { acquireSidecarLock } from "./writer-lease.ts";
import { RpcError } from "@cafe/protocol/peer";
import { hostname } from "node:os";
import { join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { createHash, randomBytes } from "node:crypto";
import { parse, stringify } from "yaml";
import { z } from "zod";
import { DEFAULT_PORT } from "@cafe/protocol";
import { ADVERTISE_REQUIREMENT, assertRootAddress, isDialableAddress, parseAdvertiseAddress, parseSavedRootAddress, ROOT_ADDRESS_NEXT, ROOT_ADDRESS_REQUIREMENT } from "./net/addresses.ts";
import { hostSlug, isAddressLabel } from "@cafe/protocol/names";
import { parseCaFingerprint } from "./tls/trust.ts";
import { SAN_REQUIREMENT, validSanName } from "./tls/certs.ts";

const ListenerPort = z.number().int().min(0).max(65535);
const SetPlaintextPort = ListenerPort.min(1);

export const CA_FINGERPRINT_REQUIREMENT = "expected 64 hex digits (optional sha256: prefix and colon separators)";
export const TOKEN_REQUIREMENT = "token must be a nonempty printable value without surrounding whitespace or a template placeholder";
export function isTokenPlaceholder(value: string): boolean {
  return /^<[^>]*>$|^(TOKEN|CODE)$/i.test(value.trim());
}
export function isNetworkToken(value: string): boolean {
  return value === value.trim() && /^[\x20-\x7e]+$/.test(value) && !isTokenPlaceholder(value);
}
const newNetworkToken = () => randomBytes(16).toString("hex");

const RouterFields = z.object({
  /** `provider/model`, resolved through pi's ModelRuntime. Unset = rules only. */
  model: z.string().optional(),
  fallback: z.enum(["rules", "root"]).default("rules"),
  /** Use recent declines as a weak tie-breaker between Baristas (docs/specs/v2-1-routing-hints.md). */
  learn: z.boolean().default(true),
  /** Give up on the model after this long and route with rules. */
  timeoutMs: z.number().int().positive().default(10_000),
  /** At most this many new Order routings may ask the model at once. */
  concurrency: z.number().int().min(1).default(2),
});
// `prefault`, not `default`: the empty object still goes through the schema and gets each field's own default.
const RouterSettings = RouterFields.prefault({});

const DaemonAddress = z.string().refine(isDialableAddress, "expected the address of a machine: host:port, ws://host:port or wss://host:port");

export const CafeConfig = z.object({
  mode: z.enum(["daemon", "root"]).default("daemon"),
  host: z.string().refine(isAddressLabel, "host must use letters, digits, dot, underscore or dash").default(() => hostSlug(hostname())),
  port: ListenerPort.default(DEFAULT_PORT),
  /** User-visible name for this Host (defaults to `host`). Renaming does not change Addresses. */
  displayName: z.string().optional(),
  /** Previous display names that still identify this Host. */
  aliases: z.array(z.string()).default([]),
  /** Old names kept for routing only (automatic on rename); not shown as the current label. */
  legacyAliases: z.array(z.string()).default([]),
  /** Address other Daemons should use to reach this one; defaults to first LAN IPv4. */
  advertise: z.string().transform((v, ctx) => {
    const address = parseAdvertiseAddress(v);
    if (address === undefined) ctx.addIssue({ code: "custom", message: ADVERTISE_REQUIREMENT });
    return address ?? z.NEVER;
  }).optional(),
  token: z.string().refine(isNetworkToken, TOKEN_REQUIREMENT).optional(),
  /** host:port of the Root Daemon (mode=daemon). */
  root: z.string().optional(),
  router: RouterSettings,
  /** Automatic pruning: delete finished threads and stats older than `days`. Unset = never (use `cafe prune`). */
  retention: z.object({ days: z.number().int().positive().optional() }).prefault({}),
  /** Order / reply files. Blobs live under CAFE_HOME/artifacts, never in the Thread JSONL. */
  attachments: z
    .object({
      maxMb: z.number().int().positive().default(25),
      threadMaxMb: z.number().int().positive().default(100),
      maxCount: z.number().int().positive().default(10),
    })
    .prefault({}),
  /** LAN discovery over mDNS: the Root answers, a Daemon without `root` looks for one. */
  discovery: z.boolean().default(true),
  /** Root only: last known URLs of Daemons, for dial-back after the Root moves. */
  knownDaemons: z.record(z.string(), DaemonAddress).default({}),
  /**
   * Root only: addresses a person set by hand. They win over whatever a child reports about itself,
   * because a child behind Docker/NAT only knows an address that is useless to everyone else (#75).
   */
  pinnedDaemons: z.record(z.string(), DaemonAddress).default({}),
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
          caFingerprint: z.string().refine((pin) => parseCaFingerprint(pin) !== undefined, CA_FINGERPRINT_REQUIREMENT).optional(),
          /** Stable Root Host ID pinned together with the CA at enrollment. */
          rootHostId: z.string().regex(/^[0-7][0-9A-HJKMNP-TV-Z]{25}$/, "expected a Root Host ID (26 character ULID)").optional(),
          /**
           * Ignored since Round 94 (#319 v10 B2): the per-peer leaf pin was removed. Still accepted so
           * an older config.yml loads; the per-peer check is the enrolled Host ID + key binding.
           */
          pins: z.record(z.string(), z.string()).default({}),
          /**
           * Extra names other machines dial this Host by (a VPN address, a DNS name), added to the
           * leaf next to every local IPv4 address (#91). `cafe daemon renew-cert --san` appends here.
           */
          sans: z.array(z.string().trim().refine(validSanName, SAN_REQUIREMENT)).default([]),
        })
        .prefault({}),
    })
    .prefault({}),
});
export type CafeConfig = z.infer<typeof CafeConfig>;
export type RouterConfig = CafeConfig["router"];
const ROUTER_KEYS = Object.keys(RouterFields.shape) as (keyof RouterConfig)[];
const numericInput = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;
export type RouterEdit = { key: keyof RouterConfig; value: string | number | boolean | undefined };

export function parseRouterEdit(key: unknown, value: unknown): RouterEdit {
  if (typeof key !== "string" || !key.startsWith("router.") || !(ROUTER_KEYS as string[]).includes(key.slice(7)) || typeof value !== "string") {
    throw new RpcError("bad_request", "expected a router setting such as router.model and a string value");
  }
  const field = key.slice(7) as keyof RouterConfig;
  const input = value.trim();
  const parsed = RouterSettings.safeParse({ [field]: input === "" ? undefined
    : (field === "timeoutMs" || field === "concurrency") && numericInput.test(input) ? Number(input)
    : field === "learn" && /^(true|false)$/.test(input) ? input === "true" : input });
  if (!parsed.success) throw new ConfigValidationError("bad_config_value", `${key}: ${issueText(parsed.error.issues[0]!)}`,
    `cafe config set ${key} <valid-value>`);
  return { key: field, value: parsed.data[field] };
}

export function savedRouterField(home: string, key: RouterEdit["key"]): unknown {
  return rawConfig(home)?.router?.[key];
}

export function sameRouterConfig(a: RouterConfig, b: RouterConfig): boolean {
  return ROUTER_KEYS.every((key) => a[key] === b[key]);
}

export function commitRouterEdit(home: string, edit: RouterEdit, expected: unknown, startup?: RouterConfig): void {
  patchConfig(home, (raw) => {
    const saved = raw.router ?? {};
    const candidate = RouterSettings.safeParse({ ...mapping(home, saved), [edit.key]: edit.value });
    if (!candidate.success) throw new RpcError("bad_config", `saved router settings: ${issueText(candidate.error.issues[0]!)}`);
    if (!isDeepStrictEqual(saved[edit.key], expected) || (startup && !ROUTER_KEYS.every((key) => key === edit.key || candidate.data[key] === startup[key]))) {
      throw new RpcError("router_conflict", "router settings changed on disk while they were being prepared; retry if you still want to change them");
    }
    return [[["router", edit.key], edit.value]];
  });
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
  // The running listener and bootstrap do not reload the CA pin. Retired leaf pins are ignored.
  if (key.startsWith("security.tls.pins.")) return "hot";
  return key === "root" || key.startsWith("router.") ? "hot" : "restart-required";
}

/**
 * Every setting is compared between config.yml and the running daemon (#549), except what the daemon
 * writes itself and applies at once: its former names, and the maps of other machines.
 */
const DIFF_KEYS = SCHEMA_KEYS.filter((key) => !SCHEMA_KEYS.some((other) => other.startsWith(`${key}.`)) &&
  !RECORD_KEYS.includes(key) && key !== "aliases" && key !== "legacyAliases");

/** A value as compared: two ways of writing the same one are not a change. */
function comparable(key: string, value: unknown): unknown {
  if (key === "root" && typeof value === "string") return parseSavedRootAddress(value) ?? value;
  if (key === "security.tls.caFingerprint" && typeof value === "string") return parseCaFingerprint(value) ?? value;
  // No names and no list are the same: the daemon adds none.
  if (key === "security.tls.sans" && Array.isArray(value)) return value.length ? [...new Set(value)].sort() : undefined;
  return value;
}

function leaf(obj: unknown, key: string): unknown {
  return key.split(".").reduce<any>((o, k) => (o == null ? undefined : o[k]), obj);
}

export interface ConfigDiff {
  key: string;
  file: unknown;
  running: unknown;
  mode: "hot" | "restart-required";
}

/**
 * #520: settings in config.yml that cafe does not know. The schema drops them when it reads the file, so a
 * misspelt one looks saved and never applies. Entries of a map (`knownDaemons.<host>`) are names, not
 * settings. One line each, naming the closest setting at that level.
 */
export function unknownConfigKeys(home = cafeHome()): string[] {
  const lines: string[] = [];
  const walk = (value: unknown, type: unknown, prefix: string): void => {
    if (!value || typeof value !== "object" || Array.isArray(value) || isRecord(type)) return;
    const shape = shapeOf(type);
    if (!shape) return;
    for (const [name, inner] of Object.entries(value)) {
      if (Object.hasOwn(shape, name)) { walk(inner, shape[name], `${prefix}${name}.`); continue; }
      const near = closeNames(name, Object.keys(shape), { prefix: true })[0];
      lines.push(`unknown setting ${prefix}${name} is ignored${near ? `; did you mean ${prefix}${near}?` : ""}`);
    }
  };
  walk(rawConfig(home), CafeConfig, "");
  return lines;
}

/** Compare what is saved in config.yml with what the daemon is actually using. */
export function diffConfig(file: unknown, running: unknown): ConfigDiff[] {
  const out: ConfigDiff[] = [];
  for (const key of DIFF_KEYS) {
    const a = leaf(file, key);
    const b = leaf(running, key);
    // port: 0 means "pick a free port"; the running daemon reports the one it got.
    if (key === "port" && (a === 0 || a == null)) continue;
    if (isDeepStrictEqual(comparable(key, a), comparable(key, b))) continue;
    const shown = (value: unknown) => key === "token" && value !== undefined ? "(hidden)" : value;
    out.push({ key, file: shown(a), running: shown(b), mode: key === "root" && !a ? "restart-required" : configApplyMode(key) });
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

function rawConfig(home: string, text = readConfigText(home) ?? null): any {
  try { return text === null ? {} : parse(text, { logLevel: "error" }) ?? {}; }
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

function configIssue(home: string, issue: z.core.$ZodIssue, raw: unknown, editing?: string): ConfigValidationError {
  const field = issue.path.join(".") || editing || "config";
  const record = RECORD_KEYS.find((name) => field.startsWith(`${name}.`));
  // An entry's name can be sensitive; a machine's is not, and is needed to find the line.
  const key = record && !["knownDaemons", "pinnedDaemons"].includes(record) ? `${record}.<entry>` : field;
  const port = key === "port" || key === "security.tls.port";
  const value = issue.code === "too_small" || issue.code === "too_big" ? leaf(raw, key) : undefined;
  // A malformed string can be a secret pasted into the wrong field; only show safe scalars.
  const shown = typeof value === "number" && Number.isFinite(value) ? ` ${value}` : "";
  const part = port && (issue.code === "too_small" || issue.code === "too_big")
    ? `expected a port from ${key === "port" && editing ? 1 : 0} to 65535`
    : issue.code === "invalid_value" ? `expected one of: ${issue.values.join(", ")}`
    : issueText(issue).replace(/\s+/g, " ");
  return new ConfigValidationError(editing ? "bad_config_value" : "bad_config", `${configPath(home)}: ${key}${shown}: ${part}`,
    port ? `cafe config set ${key} ${key === "port" ? DEFAULT_PORT : 0}` : editing ? `cafe config set ${key} <valid-value>` : `fix ${key} in ${configPath(home)}, then retry`);
}

function validatedConfig<T extends z.ZodType>(home: string, schema: T, text: string | null): z.output<T> {
  const raw = rawConfig(home, text);
  const parsed = schema.safeParse(raw);
  if (!parsed.success) throw configIssue(home, parsed.error.issues[0]!, raw);
  return parsed.data;
}

type InitializedConfig = CafeConfig & { token: string };

export function loadConfig(home: string | undefined, opts: { persist: true }): InitializedConfig;
export function loadConfig(home?: string, opts?: { persist?: boolean }): CafeConfig;
export function loadConfig(home = cafeHome(), opts: { persist?: boolean } = {}): CafeConfig {
  const text = readConfigText(home);
  const cfg = validatedConfig(home, CafeConfig, text ?? null);
  // The slug is part of this Home's identity: a later change of the OS hostname must not change it.
  const complete = (raw: ConfigMapping, current: CafeConfig) => current.token !== undefined && raw.host !== undefined;
  if (!opts.persist || (text !== undefined && complete(rawConfig(home, text), cfg))) return cfg;
  const initialize = () => editConfig(home, (raw, exists) => {
    const parsed = CafeConfig.safeParse(raw);
    if (!parsed.success) throw configIssue(home, parsed.error.issues[0]!, raw);
    const current = parsed.data;
    // Another initializer may have won the lock. Keep that credential and its exact file image.
    if (complete(raw, current)) return { value: current, unchanged: true };
    if (current.token === undefined && usesHub(current)) {
      throw new ConfigValidationError("bad_config", `${configPath(home)}: token is missing for this machine's configured hub`, "restore the hub's current token with cafe config set token <token>, then start this daemon");
    }
    const value = { ...current, token: current.token ?? newNetworkToken() };
    return { value, prepared: exists ? { ...raw, host: value.host, token: value.token } : value };
  });
  if (cfg.token === undefined) return initialize();
  try { return initialize(); } catch (error) {
    // A mounted, read-only config still starts; only the slug cannot be fixed in it.
    if (!["EACCES", "EPERM", "EROFS", "EBUSY"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
    console.warn(`cannot save this machine's name in ${configPath(home)} (${(error as Error).message}); add "host: ${cfg.host}" to it, or a change of the hostname gives this machine another name`);
    return cfg;
  }
}
const PersistedRole = CafeConfig.pick({ mode: true });

function readConfigText(home: string): string | undefined {
  try { return readFileSync(configPath(home), "utf8"); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

/** A config inspection may show operational defaults, but never invent an enrollment credential. */
export function readConfigForDisplay(home: string, key?: string): CafeConfig | undefined {
  const text = readConfigText(home);
  if (text === undefined) return;
  const cfg = validatedConfig(home, CafeConfig, text);
  if ((!key || key === "root") && cfg.root && !parseSavedRootAddress(cfg.root)) {
    throw new ConfigValidationError("bad_config", `${configPath(home)}: root: ${ROOT_ADDRESS_REQUIREMENT}`, ROOT_ADDRESS_NEXT);
  }
  return cfg;
}

export function replaceConfigBytes(home: string, bytes: Buffer, mode: number, beforeReplace?: () => void) {
  return replaceFileImage(configPath(home), bytes, mode, beforeReplace);
}

export function saveConfig(cfg: CafeConfig, home = cafeHome(), beforeReplace?: () => void) {
  return withConfigLock(home, () => replaceConfigBytes(home, Buffer.from(stringify(cfg)), 0o600, beforeReplace));
}

function withConfigLock<T>(home: string, fn: () => T): T {
  const release = acquireSidecarLock(home, "config-lock.db", "config lock");
  if (!release) throw new RpcError("config_busy", "another command is saving this Home's configuration\nnext: retry the command");
  try { return fn(); }
  finally { release(); }
}

type ConfigMapping = Record<string, any>;
type ConfigChange = readonly [path: readonly [string, ...string[]], value: unknown];

function mapping(home: string, value: unknown): ConfigMapping {
  if (value && typeof value === "object" && !Array.isArray(value)) return value as ConfigMapping;
  throw new ConfigValidationError("bad_config", `${configPath(home)}: expected a mapping`, `fix the mapping in ${configPath(home)}, then retry`);
}

function editableConfigImage(path: string) {
  try { return readFileImage(path); }
  catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ELOOP" || (!code && lstatSync(path).nlink > 1)) {
      throw new ConfigValidationError("bad_config", `${path}: configuration edits require a regular file owned by this Home`, `back up and replace the linked config with a local file, then retry`);
    }
    throw error;
  }
}

/** Edit the actual on-disk image, preserving fields outside the synchronous edit. */
function editConfig<T>(home: string, edit: (raw: ConfigMapping, exists: boolean) => { value: T; prepared?: ConfigMapping; unchanged?: boolean }) {
  const path = configPath(home);
  return withConfigLock(home, () => {
    const before = editableConfigImage(path);
    const raw = mapping(home, rawConfig(home, before?.bytes.toString("utf8") ?? null));
    const { value, prepared = raw, unchanged } = edit(raw, before !== undefined);
    if (unchanged) return value;
    const bytes = Buffer.from(stringify(prepared));
    if (!before?.bytes.equals(bytes)) replaceConfigBytes(home, bytes, 0o600, () => assertFileImage(path, before));
    return value;
  });
}

function setRaw(data: ConfigMapping, key: string, value: unknown): void {
  if (value === undefined) delete data[key];
  else Object.defineProperty(data, key, { value, enumerable: true, configurable: true, writable: true });
}

function copyBranch(home: string, data: ConfigMapping, key: string): ConfigMapping {
  // YAML aliases can share object identity. An edit to one path must not affect another branch.
  const child = !Object.hasOwn(data, key) || data[key] == null ? {} : { ...mapping(home, data[key]) };
  setRaw(data, key, child);
  return child;
}

/** Runtime/domain writes own a known set of fields; absent or broken sibling values are not ours to normalize. */
export function patchConfig(home: string, edits: readonly ConfigChange[] | ((raw: ConfigMapping) => readonly ConfigChange[])) {
  return editConfig(home, (raw) => {
    PersistedRole.parse(raw);
    for (const [path, value] of typeof edits === "function" ? edits(raw) : edits) {
      let obj = raw;
      for (const key of path.slice(0, -1)) obj = copyBranch(home, obj, key);
      setRaw(obj, path.at(-1)!, value);
    }
    return { value: undefined };
  });
}

/** Save an address without normalizing other pending settings. Only a new Home gets defaults. */
export function saveRootAddress(home: string, address: string, offline = false): string {
  const root = assertRootAddress(address);
  return editConfig(home, (raw, exists) => {
    const role = PersistedRole.safeParse(raw);
    if (!role.success) throw configIssue(home, role.error.issues[0]!, raw);
    if (offline && role.data.mode === "root") throw new RpcError("is_root", "this Home is the root");
    raw.root = root;
    return { value: root, ...(exists ? {} : { prepared: { ...CafeConfig.parse(raw), token: newNetworkToken() } }) };
  });
}

/** Set a dotted key (e.g. `router.model`) and persist. Returns the new config. */
export function setConfigValue(key: string, value: string, home = cafeHome()): CafeConfig {
  if (!isConfigKey(key)) throw new Error(`unknown config key '${key}'`);
  if (["displayName", "aliases", "legacyAliases", "hostNames"].includes(configKeyPath(key)[0]!)) {
    throw new RpcError("bad_request", "use cafe host rename, alias or unalias to change Host names");
  }
  if (["knownDaemons", "pinnedDaemons"].includes(configKeyPath(key)[0]!)) {
    throw new RpcError("bad_request", "cafe learns and checks the addresses of other machines itself\nnext: cafe host address <host> <host:port> sets one, --clear forgets it");
  }
  return editConfig(home, (raw) => {
    const newHome = !configInitialized(home);
    const parts = configKeyPath(key);
    let obj = raw;
    let schema: z.ZodType = CafeConfig;
    for (const p of parts.slice(0, -1)) {
      obj = copyBranch(home, obj, p);
      schema = (shapeOf(schema)?.[p] as z.ZodType | undefined) ?? schema;
    }
    const last = parts.at(-1)!;
    let field = (shapeOf(schema)?.[last] as z.ZodType | undefined) ?? (isRecord(schema) ? (schema._def as unknown as { valueType: z.ZodType }).valueType : undefined);
    while (field instanceof z.ZodDefault || field instanceof z.ZodOptional) field = field._def.innerType as z.ZodType;
    const port = key === "port" || key === "security.tls.port";
    let input: unknown = key === "root" ? assertRootAddress(value) : value === "" && !port && key !== "token" && key !== "host" ? undefined : value;
    if (input !== undefined && key === "security.tls.caFingerprint") {
      input = parseCaFingerprint(value);
      if (!input) throw new ConfigValidationError("bad_config_value", `security.tls.caFingerprint: ${CA_FINGERPRINT_REQUIREMENT}`, "copy the CA fingerprint shown by cafe root show on the Root");
    }
    if (input !== undefined && key === "security.tls.sans") {
      try { input = JSON.parse(value); }
      catch { throw new ConfigValidationError("bad_config_value", "security.tls.sans: expected a JSON array of certificate names", "cafe daemon renew-cert --san <name>"); }
    }
    if (input !== undefined && key === "advertise") input = parseAdvertiseAddress(value) ?? value;
    if (field instanceof z.ZodNumber && numericInput.test(value)) input = Number(value);
    if (field instanceof z.ZodBoolean && (value === "true" || value === "false")) input = value === "true";
    setRaw(obj, last, input);
    if (key === "port") {
      const direct = SetPlaintextPort.safeParse(input);
      if (!direct.success) throw configIssue(home, { ...direct.error.issues[0]!, path: parts }, raw, key);
    }
    const next = CafeConfig.safeParse(raw);
    if (!next.success) throw configIssue(home, next.error.issues[0]!, raw, key);
    if (!raw.host) raw.host = next.data.host;
    return { value: next.data, ...(newHome ? { prepared: next.data } : {}) };
  });
}
