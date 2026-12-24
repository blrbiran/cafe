import { createHash, randomUUID } from "node:crypto";
import { closeSync, constants, existsSync, fstatSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync } from "node:fs";
import type { AgentAssignment, AgentResumeState, AgentResumeStore } from "./client.ts";
import { basename, dirname, join, resolve } from "node:path";
import { parse } from "yaml";
import { z, type ZodIssue } from "zod";
import { CafeDocument, CafeFile, TeamLaunchSpec, isOrchestratorDuty, isRosterRoot, type AgentIdentity, type TeamMember, type TeamSpec } from "./index.ts";
import { RpcError } from "./peer.ts";
import { validationFailure } from "./validation-failure.ts";

/** Every way a `.cafe` can fail its reader, as one error: a stable code, the fields, and the next step. */
export class CafeFileError extends RpcError {
  readonly file: string;
  readonly problem: "missing" | "invalid" | "no_team" | "not_barista";
  /** The message without its `next:` line, for a caller that gives its own next step. */
  readonly detail: string;
  constructor(input: { file: string; problem: CafeFileError["problem"]; detail: string; next: string; issues?: unknown }) {
    super(input.problem === "no_team" ? "no_roster" : "bad_request", `${input.detail}\nnext: ${input.next}`, input.issues);
    this.file = input.file;
    this.problem = input.problem;
    this.detail = input.detail;
  }
}

export const CAFE_FILE_NAME = ".cafe";

function loadAgentState<T>(file: string, maxBytes: number): T | undefined {
  let fd: number;
  try {
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || (stat.mode & 0o077) || stat.size > maxBytes) throw new Error("invalid managed Agent state file");
    return JSON.parse(readFileSync(fd, "utf8")) as T;
  } finally {
    closeSync(fd);
  }
}

function saveAgentState(file: string, state: unknown): void {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.${randomUUID()}.tmp`;
  writeFileSync(temporary, JSON.stringify(state), { flag: "wx", mode: 0o600 });
  renameSync(temporary, file);
}

/** The supervisor supplies a dedicated state file for each managed Worker. */
export function managedAgentResumeStore(file = process.env.CAFE_AGENT_RESUME_FILE): AgentResumeStore | undefined {
  if (!file) return undefined;
  const queueFile = `${file}.queue`;
  const workFile = `${file}.work`;
  type Entry = { item: AgentAssignment; claimed: boolean; held?: true };
  const readQueue = () => loadAgentState<Entry[]>(queueFile, 64 * 1024 * 1024) ?? [];
  const storeQueue = (entries: Entry[]) => {
    if (Buffer.byteLength(JSON.stringify(entries)) > 64 * 1024 * 1024) throw new Error("managed Agent queue is full");
    saveAgentState(queueFile, entries);
  };
  return {
    daemonScope: file,
    load: () => {
      const saved = loadAgentState<AgentResumeState>(file, 8192);
      if (!saved) return;
      // `daemon start` resolves Home paths; a foreground run may use an alias. Only rebase the
      // local scope spelling when both names still resolve to this exact state file. The client
      // still checks the rest of the scope and the daemon still checks the saved registration.
      try {
        const scope: unknown = JSON.parse(saved.scope);
        if (Array.isArray(scope) && typeof scope[0] === "string" && scope[0] !== file && realpathSync(scope[0]) === realpathSync(file)) {
          scope[0] = file;
          return { ...saved, scope: JSON.stringify(scope) };
        }
      } catch { /* invalid or unrelated scope: let the client start with a fresh registration */ }
      return saved;
    },
    save: (state) => saveAgentState(file, state),
    work: { load: () => loadAgentState<unknown>(workFile, 64 * 1024 * 1024), save: (work) => saveAgentState(workFile, work) },
    queue: {
      put(item) {
        const entries = readQueue();
        const existing = entries.find((entry) => entry.item.assignmentId === item.assignmentId);
        if (existing) {
          if (existing.item.order.orderId !== item.order.orderId || existing.item.order.threadId !== item.order.threadId) throw new Error("conflicting managed Agent assignment");
          return;
        }
        if (entries.length >= 500) throw new Error("managed Agent queue is full");
        storeQueue([...entries, { item, claimed: false }]);
      },
      list: () => readQueue().map(({ item }) => item),
      isClaimed: (assignmentId) => readQueue().find(({ item }) => item.assignmentId === assignmentId)?.claimed ?? false,
      claim(assignmentId) {
        const entries = readQueue();
        const entry = entries.find(({ item }) => item.assignmentId === assignmentId);
        if (!entry || entry.claimed) return false;
        entry.claimed = true;
        storeQueue(entries);
        return true;
      },
      hold(assignmentId) {
        const entries = readQueue();
        const entry = entries.find(({ item }) => item.assignmentId === assignmentId);
        if (!entry) return;
        Object.assign(entry, { claimed: false, held: true });
        storeQueue(entries);
      },
      isHeld: (assignmentId) => readQueue().find(({ item }) => item.assignmentId === assignmentId)?.held ?? false,
      forgetOrder(orderId, threadId) {
        const entries = readQueue();
        const remaining = entries.filter(({ item }) => item.order.orderId !== orderId || item.order.threadId !== threadId);
        if (remaining.length < entries.length) storeQueue(remaining);
      },
    },
  };
}

/** Walk from `start` up to the filesystem root and return the nearest `.cafe` regular file. */
export function findCafeFile(start: string): string | undefined {
  let dir = resolve(start);
  for (;;) {
    const candidate = join(dir, CAFE_FILE_NAME);
    let st;
    try {
      st = statSync(candidate, { throwIfNoEntry: false });
    } catch (err) {
      throw new Error(`cannot inspect .cafe at ${candidate}: ${(err as Error).message}`);
    }
    // A directory named `.cafe` is the data directory (`~/.cafe`), not an identity file.
    if (st?.isFile()) return candidate;
    const parent = dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

type CafeFileReadOptions = { onIgnoredTuiAccess?: (member: string) => void };

const REPAIR = "fix the file in place, then run the command again";

export function readCafeFile(path: string, options?: CafeFileReadOptions): CafeDocument {
  let source: string;
  try {
    const st = statSync(path, { throwIfNoEntry: false });
    if (!st) throw new CafeFileError({ file: path, problem: "missing", detail: `invalid .cafe at ${path}: file not found`, next: "name the directory that holds the .cafe" });
    if (!st.isFile()) throw new Error("expected a YAML file, but this path is a directory");
    source = readFileSync(path, "utf8");
  } catch (err) {
    if (err instanceof CafeFileError) throw err;
    throw new CafeFileError({ file: path, problem: "invalid", detail: `invalid .cafe at ${path}: ${(err as Error).message}`, next: "name the directory that holds a readable .cafe file" });
  }
  return parseCafeFile(source, path, options);
}

/**
 * What a person may write. Strict at every level, because a dropped field changes what a member may do
 * (`acess: read-only` used to leave it writing). Stored and replicated rosters use the lenient
 * `TeamSpec`; the two are separate on purpose (docs/superpowers/specs/2026-12-24-cafe-one-input-rule-design.md).
 */
const LaunchMember = TeamLaunchSpec.shape.members.element;
const AuthoredMember = LaunchMember.omit({ gitTree: true }).extend({
  // #170: it looked like a working setting while nothing consumed it.
  collect: z.never({ invalid_type_error: "collect belongs to the asker; use `cafe ask --collect all` instead of a roster member field" }).optional(),
}).strict();
const AuthoredCafe = CafeFile.extend({
  team: TeamLaunchSpec.extend({ members: z.array(AuthoredMember).min(1) }).strict().optional(),
}).strict();

export function parseCafeFile(source: string, path: string, options?: CafeFileReadOptions): CafeDocument {
  let raw: unknown;
  try {
    raw = parse(source) ?? {};
  } catch (err) {
    // #204: the most common first-contact mistake is an unquoted colon in a value. Say so in plain
    // words, because the YAML library's message ("Nested mappings are not allowed...") does not.
    const reason = (err as Error).message;
    const hint = /[Nn]ested mappings/.test(reason) ? " A value that contains a colon must be quoted, e.g. description: \"Owns billing: invoices\"." : "";
    throw new CafeFileError({ file: path, problem: "invalid", detail: `invalid .cafe at ${path}: ${reason.trimEnd()}.${hint}`, next: REPAIR });
  }
  const parsed = AuthoredCafe.safeParse(raw);
  const errors = [...(parsed.success ? [] : parsed.error.issues), ...checkTeam(raw)];
  if (!parsed.success || errors.length) {
    const { message, issues } = validationFailure(errors, AuthoredCafe);
    const nameless = errors.some((issue) => issue.path.join(".") === "name" && issue.code === "invalid_type");
    throw new CafeFileError({
      file: path, problem: "invalid", issues, next: REPAIR,
      detail: `invalid .cafe at ${path}: ${message}${nameless ? "\nminimal file:\nname: my-agent\ndescription: what this agent can answer" : ""}`,
    });
  }
  return resolveDocument(parsed.data, path, options);
}

/** The roster in `rosterDir`'s `.cafe`, for a caller that needs a team there. */
export function readTeamRoster(rosterDir: string, options?: CafeFileReadOptions): { file: string; cafe: CafeDocument; team: NonNullable<CafeDocument["team"]> } {
  const file = join(resolve(rosterDir), CAFE_FILE_NAME);
  const cafe = readCafeFile(file, options);
  if (!cafe.team) throw new CafeFileError({ file, problem: "no_team", detail: `${file} has no team block`, next: "add a team block, or name the directory that holds the team roster" });
  return { file, cafe, team: cafe.team };
}

/** Lowercase and replace anything outside `[a-z0-9_-]`; dots (valid in a name) become dashes. */
export function sanitizeChannel(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
}

const record = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
const text = (value: unknown): string | undefined => typeof value === "string" && value ? value : undefined;
const teamNames = (doc: Record<string, unknown>, team: Record<string, unknown>) => {
  const name = text(team.name) ?? text(doc.name);
  return { name, channel: text(team.channel) ?? (name && sanitizeChannel(name)) };
};

/**
 * The rules between fields. They look at the raw value and skip what they cannot read, so a wrong type in
 * one place does not hide a finding in another (a zod refinement would not run at all then).
 */
function checkTeam(raw: unknown): ZodIssue[] {
  const doc = record(raw);
  const team = record(doc?.team);
  if (!doc || !team || !Array.isArray(team.members)) return [];
  const issues: ZodIssue[] = [];
  const add = (path: (string | number)[], message: string) => issues.push({ code: "custom", path: ["team", ...path], message });
  const { name: teamName, channel } = teamNames(doc, team);
  // A channel written with other characters is already an issue of the field itself.
  if (channel !== undefined && (channel === "default" || !channel)) add(["channel"], `team channel '${channel}' is invalid or reserved; set team.channel explicitly`);
  const seen = new Set<string>();
  let orchestrators = 0;
  team.members.forEach((entry: unknown, index) => {
    const member = record(entry);
    if (!member) return;
    const name = text(member.name);
    if (name) {
      if (seen.has(name)) add(["members", index, "name"], `team member '${name}' is listed twice`);
      seen.add(name);
      if (name === teamName) add(["members", index, "name"], `team member '${name}' may not have the same name as the team; \`to: ${name}\` would be ambiguous`);
    }
    if (channel && Array.isArray(member.channels) && member.channels.length && !member.channels.includes(channel)) {
      add(["members", index, "channels"], `team member '${name ?? index + 1}' must include the team channel '${channel}' in channels`);
    }
    if (isOrchestratorDuty(text(member.duty))) {
      orchestrators++;
      if (member.observer === true) add(["members", index, "observer"], `'${name ?? index + 1}' cannot be both the orchestrator and an observer`);
    }
  });
  if (orchestrators !== 1) {
    add(["members"], `team${teamName ? ` '${teamName}'` : ""} must list exactly one member with duty: orchestrator (found ${orchestrators}); the orchestrator is the team's front door`);
  }
  return issues;
}

/** What the file means here: names and channels filled in, plus the one fact taken from the disk. */
function resolveDocument(authored: z.infer<typeof AuthoredCafe>, path: string, options?: CafeFileReadOptions): CafeDocument {
  if (!authored.team) return authored as CafeDocument;
  const { name, channel } = teamNames(authored, authored.team);
  return { ...authored, team: { ...authored.team, name, channel, members: authored.team.members.map(({ collect: _retired, ...member }) => {
    if (member.mode === "tui" && member.access !== undefined) {
      options?.onIgnoredTuiAccess?.(member.name);
      delete member.access;
    }
    return {
      ...member,
      channels: member.channels?.length ? member.channels : [channel!],
      // v4-13: the orchestrator is structural; one spelling for `teams()`, the playbook and `to: <team>`.
      ...(isOrchestratorDuty(member.duty) ? { duty: "orchestrator" } : {}),
      // v4-27 (#288): the member's own dir is a git worktree/repository.
      ...(!isRosterRoot(member.dir) && existsSync(resolve(dirname(path), member.dir, ".git")) ? { gitTree: true as const } : {}),
    };
  }) } };
}

/** Load a team roster member by name. `teamDir` is the directory holding the roster `.cafe`. */
export function loadTeamMember(teamDir: string, memberName: string): { file: string; cafe: CafeDocument; team: TeamSpec; member: TeamMember } {
  return memberOf(readTeamRoster(teamDir), memberName);
}

function memberOf(roster: { file: string; cafe: CafeDocument; team: TeamSpec }, memberName: string): ReturnType<typeof loadTeamMember> {
  const member = roster.team.members.find((m) => m.name === memberName);
  if (!member) {
    throw new RpcError("not_found", `unknown team member '${memberName}' in ${roster.file}; roster: ${roster.team.members.map((m) => m.name).join(", ")}`);
  }
  return { ...roster, member };
}

/** Opaque, advisory identity for a local retry suggestion. Never a credential. */
export function rosterSuggestionKey(dir: string, team: string, channel: string): string | undefined {
  try {
    return createHash("sha256").update(JSON.stringify([realpathSync(dir), team, channel])).digest("hex");
  } catch {
    return undefined;
  }
}

/** Captures launch-critical roster settings for the lifetime of a TUI session. */
export function memberLaunchHash(rosterDir: string, team: TeamSpec, member: TeamMember, memberDir?: string): string {
  const root = realpathSync(rosterDir);
  const path = memberDir ?? realpathSync(resolve(root, member.dir));
  return createHash("sha256").update(JSON.stringify([
    root, team.name, team.channel, member.name, member.mode, member.agent ?? team.agent ?? "pi",
    member.bin ?? null, path, member.mode === "tui" ? null : (member.access ?? null),
    member.channels ?? [team.channel], Boolean(member.observer),
  ])).digest("hex");
}

/**
 * The identity a process should register. A member selected by `member`/`CAFE_TEAM_MEMBER` (with
 * `teamDir`/`CAFE_TEAM_DIR`) wins over the top-level `.cafe` identity; its roster is authoritative
 * even when the member's own directory has no `.cafe` (v4-11).
 */
export function loadAgentIdentity(cwd: string): {
  file?: string;
  cafe: CafeDocument;
  team?: TeamSpec;
  member?: TeamMember;
  /**
   * #341: the `.cafe` found from `cwd` declares a team, but no member was selected. A caller that
   * registers a Barista must not silently use the roster's document name: that produced
   * `teamlab#1`-style Agents that are neither customers nor members.
   */
  roster?: { team: string; teamDir: string; members: string[] };
  identity: Omit<AgentIdentity, "mode" | "cwd">;
} {
  const memberName = process.env.CAFE_TEAM_MEMBER;
  const teamDir = process.env.CAFE_TEAM_DIR;
  if (memberName) {
    const rosterDir = teamDir ?? cwd;
    const managed = process.env.CAFE_HEADLESS === "1" ? process.env.CAFE_TEAM_LAUNCH_SPEC : undefined;
    const launched = managed ? CafeDocument.parse({ name: memberName, role: "barista", team: TeamLaunchSpec.parse(JSON.parse(managed)) }) : undefined;
    const loaded = launched?.team
      ? memberOf({ file: join(resolve(rosterDir), CAFE_FILE_NAME), cafe: launched, team: launched.team }, memberName)
      : loadTeamMember(rosterDir, memberName);
    const { team, member, file } = loaded;
    return {
      file,
      cafe: loaded.cafe,
      team,
      member,
      identity: {
        name: member.name,
        description: member.description,
        tags: member.tags,
        scope: member.scope,
        role: "barista",
        concurrency: 1,
        team: team.name,
        teamChannel: team.channel,
        teamDir: resolve(rosterDir),
        member: member.name,
        memberLaunchHash: memberLaunchHash(rosterDir, team, member),
        ...(member.duty ? { duty: member.duty } : {}),
        channels: member.channels ?? [team.channel!],
        ...(member.observer ? { observer: true } : {}),
      },
    };
  }
  const file = findCafeFile(cwd);
  const cafe = file ? readCafeFile(file) : CafeDocument.parse({ name: (resolve(cwd).split(/[\\/]/).filter(Boolean).pop() ?? "anon").replace(/[^a-zA-Z0-9_.-]/g, "-") || "anon", role: "customer" });
  // #341: only the identity file itself makes a roster binding: a directory with its own (non-team)
  // `.cafe` keeps that identity even when a roster exists above it, such as a member's worktree.
  const roster = file && cafe.team
    ? { team: cafe.team.name ?? basename(dirname(file)), teamDir: dirname(file), members: cafe.team.members.map((member) => member.name) }
    : undefined;
  return {
    file,
    cafe,
    ...(roster ? { roster } : {}),
    identity: { name: cafe.name, description: cafe.description, tags: cafe.tags, scope: cafe.scope, role: cafe.role, concurrency: cafe.concurrency },
  };
}

/** `loadAgentIdentity` for a program that only answers questions: there must be a Barista identity. */
export function loadBaristaIdentity(dir: string): ReturnType<typeof loadAgentIdentity> & { file: string } {
  const loaded = loadAgentIdentity(dir);
  const { file, identity } = loaded;
  if (!file) throw new CafeFileError({ file: join(resolve(dir), CAFE_FILE_NAME), problem: "missing", detail: `no .cafe found in ${resolve(dir)} or its parents; a Barista needs an identity`, next: "run cafe init --yes in that directory" });
  if (identity.role !== "barista") throw new CafeFileError({ file, problem: "not_barista", detail: `${file} declares role "${identity.role}"`, next: "set role: barista to receive questions" });
  return { ...loaded, file };
}

export function tuiAccessNotice(members: string[]): string {
  return `Ignored TUI access settings for ${members.join(", ")}. Your terminal controls their permissions. You can remove these access settings.`;
}

export function loadIdentity(cwd: string, options?: CafeFileReadOptions): { file?: string; cafe: CafeFile; document: CafeDocument } {
  const file = findCafeFile(cwd);
  if (file) {
    const document = readCafeFile(file, options);
    // `cafe` keeps the pre-v4-11 shape (no team block), so spreading it into an AgentIdentity stays valid.
    return { file, cafe: document, document };
  }
  const base = resolve(cwd).split(/[\\/]/).filter(Boolean).pop() ?? "anon";
  const name = base.replace(/[^a-zA-Z0-9_.-]/g, "-") || "anon";
  const document = CafeDocument.parse({ name, role: "customer" });
  return { cafe: document, document };
}
