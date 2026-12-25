import { z } from "zod";
import { isOpenStatus as openStatus } from "./status.ts";
import { ADDRESS_LABEL_SOURCE, CHANNEL_NAME_SOURCE, channelWithoutHash } from "./names.ts";
export { linkedChildOutcome } from "./status.ts";
export { hubLink, type HubLink, type HubLinkInput, type RootRefusal } from "./hub-link.ts";

export { DEFAULT_PORT, onlineVersions, PROTOCOL_VERSION } from "./version.ts";

/** HTTP JSON envelope limit, shared by the accepting daemon and input preflight. */
export const MAX_HTTP_JSON_BYTES = 1024 * 1024;

export const MAX_TIMER_MS = 2_147_483_647;
/** Keep the update drain's response allowance within the timer budget too. */
export const DRAIN_RESPONSE_ALLOWANCE_MS = 5_000;
export const MAX_DRAIN_MS = MAX_TIMER_MS - DRAIN_RESPONSE_ALLOWANCE_MS;

/** Reject lossy numeric coercion before testing integer bounds at text ingress. */
export function parseUnsignedInteger(raw: string, min: number, max = Number.MAX_SAFE_INTEGER): number | undefined {
  if (!/^\+?[0-9]+$/.test(raw.trim())) return undefined;
  const value = Number(raw);
  return Number.isSafeInteger(value) && value >= min && value <= max ? value : undefined;
}

/** Delivery deadlines (ms). See GLOSSARY: Order lifecycle. */
export const ACK_TIMEOUT_MS = 30_000;
/** Duty matching is case/whitespace insensitive everywhere (v4-13 §7); `.cafe` normalizes on read,
 * but ad-hoc teams and hand-built records must not have a second, exact-match rule (#116). */
export function isOrchestratorDuty(duty: string | undefined): boolean {
  return (duty ?? "").trim().toLowerCase() === "orchestrator";
}

/** The roster fields that decide a member's access (v4-24). */
export interface AccessMember { name: string; mode?: "headless" | "tui"; dir?: string; duty?: string; observer?: boolean; access?: "read-only" | "write"; gitTree?: boolean }
export type MemberAccess =
  | { access: "host-managed"; why: "terminal" }
  | { access: "read-only" | "write"; why: "explicit" }
  | { access: "read-only"; why: "observer" | "front-door" }
  | { access: "read-only"; why: "shared"; with: string }
  | { access: "write"; why: "own-directory" };

/** A roster-relative directory as path segments, resolved lexically against a deep virtual root. */
export function rosterDirSegments(dir: string | undefined): string[] {
  const out = ["\0r0", "\0r1", "\0r2", "\0r3", "\0r4", "\0r5", "\0r6", "\0r7"];
  for (const part of (dir ?? ".").split(/[\\/]+/)) {
    if (!part || part === ".") continue;
    if (part === "..") out.pop();
    else out.push(part);
  }
  return out;
}
function rosterDirsOverlap(a: string | undefined, b: string | undefined): boolean {
  const [x, y] = [rosterDirSegments(a), rosterDirSegments(b)];
  const n = Math.min(x.length, y.length);
  for (let i = 0; i < n; i++) if (x[i] !== y[i]) return false;
  return true;
}
/** The normalised roster root (`.`, `sub/..`). */
export function isRosterRoot(dir: string | undefined): boolean {
  const x = rosterDirSegments(dir);
  return x.length === 8 && x[7] === "\0r7";
}
/**
 * v4-27 (#288): two overlapping members are separate when their normalised dirs differ and the deeper
 * one is its own git tree (`gitTree`, computed from the disk where the roster file is parsed).
 */
function separateTrees(a: AccessMember, b: AccessMember): boolean {
  const [x, y] = [rosterDirSegments(a.dir), rosterDirSegments(b.dir)];
  if (x.length === y.length) return false;
  return !!(x.length > y.length ? a : b).gitTree;
}
/** A working member: headless, no explicit access, not the front door, not an observer. */
function defaultWorker(m: AccessMember): boolean {
  return (m.mode ?? "headless") !== "tui" && m.access === undefined && !m.observer && !isOrchestratorDuty(m.duty);
}

/**
 * v4-24 (#282): what a team member may do. A working member whose directory is its own can run
 * commands and change files by default; the front door and observers read; a terminal is the
 * person's. A default never conflicts: a working member whose directory (lexically) is the same as
 * or nested with a terminal's, an explicit writer's or another working member's stays read-only, so
 * an upgrade never makes a roster fail its write-scope check. An explicit `access` always wins.
 */
export function memberAccess(member: AccessMember, roster: readonly AccessMember[]): MemberAccess {
  if ((member.mode ?? "headless") === "tui") return { access: "host-managed", why: "terminal" };
  if (member.access) return { access: member.access, why: "explicit" };
  if (member.observer) return { access: "read-only", why: "observer" };
  if (isOrchestratorDuty(member.duty)) return { access: "read-only", why: "front-door" };
  const other = roster.find((o) => o.name !== member.name &&
    ((o.mode ?? "headless") === "tui" || o.access === "write" || defaultWorker(o)) &&
    rosterDirsOverlap(member.dir, o.dir) && !separateTrees(member, o));
  return other ? { access: "read-only", why: "shared", with: other.name } : { access: "write", why: "own-directory" };
}
export const HEARTBEAT_INTERVAL_MS = 30_000;
export const HEARTBEAT_MISSES = 3;
export const BROADCAST_DEADLINE_MS = 120_000;
export const MAX_ORDER_DEPTH = 4;
/** Events a Thread read returns when the caller gives no page size (#31). */
export const DEFAULT_THREAD_PAGE = 200;

/** Bound each history excerpt while retaining the conclusion of long messages (#129). */
export function compactHistoryText(text: string): string {
  const limit = 1500;
  if (text.length <= limit) return text;
  const marker = "\n…[truncated]…\n";
  const content = limit - marker.length;
  const tail = Math.floor(content / 2);
  return text.slice(0, content - tail).replace(/[\uD800-\uDBFF]$/, "") + marker + text.slice(-tail).replace(/^[\uDC00-\uDFFF]/, "");
}

/** Public status of a connector installed on the daemon serving the page. */
export interface ConnectorStatusRow {
  name: string;
  state: "connecting" | "connected" | "disconnected" | "running" | "stopped" | "crashed";
}

// ---------------------------------------------------------------------------
// Identity
// ---------------------------------------------------------------------------

export const AgentRole = z.enum(["barista", "customer"]);
export type AgentRole = z.infer<typeof AgentRole>;

export const AgentMode = z.enum(["tui", "headless", "cli", "web"]);
export type AgentMode = z.infer<typeof AgentMode>;

/** A message scope (v4-11). `default` is implicit; channels are not security boundaries. */
export const ChannelName = z.string().regex(new RegExp(`^${CHANNEL_NAME_SOURCE}$`), "channel names use a-z, 0-9, _ and -, at most 64 chars");
export type ChannelName = z.infer<typeof ChannelName>;
export const DEFAULT_CHANNEL = "default";

const DutyAliases = z.array(z.string().trim().min(1).max(64)).max(8);

/** One roster entry in a `.cafe` team block (v4-11). */
export const TeamMember = z.object({
  name: z.string().min(1).regex(/^[a-zA-Z0-9_.-]+$/, "member name may only contain [a-zA-Z0-9_.-]"),
  duty: z.string().min(1).max(64).optional(),
  dutyAliases: DutyAliases.optional(),
  description: z.string().default(""),
  tags: z.array(z.string()).default([]),
  scope: z.array(z.string()).default([]),
  mode: z.enum(["headless", "tui"]).default("headless"),
  dir: z.string().min(1, "member directory path must not be empty").refine((value) => !value.includes("\0"), "member directory path must not contain NUL").refine((value) => !value.startsWith("/") && !value.startsWith("\\") && !/^[a-zA-Z]:[\\\\/]/.test(value), "member directory path must be relative to the roster root").default("."),
  channels: z.array(ChannelName).optional(),
  observer: z.boolean().optional(),
  agent: z.string().optional(),
  bin: z.string().optional(),
  access: z.enum(["read-only", "write"]).optional(),
  /** v4-27: computed when the roster file is read (own dir has `.git`); not a field of the file. */
  gitTree: z.literal(true).optional(),
});
export type TeamMember = z.infer<typeof TeamMember>;

export const TeamSpec = z.object({
  name: z.string().min(1).regex(/^[a-zA-Z0-9_.-]+$/, "team name may only contain [a-zA-Z0-9_.-]").optional(),
  channel: ChannelName.optional(),
  agent: z.string().optional(),
  members: z.array(TeamMember).min(1),
});
export type TeamSpec = z.infer<typeof TeamSpec>;

/** How this Host is running a headless roster member. */
export type MemberRunState = "running" | "starting" | "stopped" | "held" | "terminal" | "failed";

/** A saved team could not restore these members. Only the local roster view carries this. */
export interface TeamRestoreFailure {
  code: "directory_unavailable" | "directory_changed" | "path_grant" | "terminal_reservation" | "see_log";
  blocker?: string;
  members: string[];
}

/** Observation of a fenced sync at startup. Local-only, not a roster or lifecycle transition. */
export type TeamSyncRecoveryState = { state: "waiting" } | { state: "blocked"; reason: Omit<TeamRestoreFailure, "members"> };
export type TeamSyncRecovery = TeamSyncRecoveryState & { members: string[] };

export const TeamAgent = z.enum(["pi", "omp", "codex", "claude"]);
const TeamBin = z.enum(["pi", "omp"]);

/** Local launch configuration. The replicated roster retains its backward-compatible shape. */
export const TeamLaunchSpec = TeamSpec.extend({
  agent: TeamAgent.optional(),
  members: z.array(TeamMember.extend({ agent: TeamAgent.optional(), bin: TeamBin.optional() })).min(1),
});

/** A roster replicated to the Root (v4-11; v4-13 adds the authoritative flag and content hash). */
export const TeamRecord = z.object({
  team: z.string(),
  host: z.string(),
  channel: ChannelName,
  members: z.array(TeamMember),
  revision: z.number().int().optional(),
  hostOnline: z.boolean().optional(),
  /** The roster came from a `.cafe` file: `teams()` must not grow it from live registrations. */
  authoritative: z.boolean().optional(),
  /** Hash of team/channel/members; an identical re-publish is a no-op (no revision bump, no push). */
  contentHash: z.string().optional(),
  /** Tombstone (v4-13): the roster was removed; keep it so a stale upsert loses. */
  removed: z.boolean().optional(),
});
export type TeamRecord = z.infer<typeof TeamRecord>;

/** One entry of a team's live roster (v4-13). */
export const TeamRosterEntry = z.object({
  name: z.string(),
  duty: z.string().optional(),
  dutyAliases: DutyAliases.optional(),
  online: z.boolean().default(false),
  /** #123: an observer receives digests and never takes an Order; its playbook says so. */
  observer: z.boolean().optional(),
  /** #115: this member is the team's front door (orchestrator). Derived, so a handover names the new one. */
  frontDoor: z.boolean().optional(),
  /**
   * #200: tool capabilities this member's running process declared at registration (delegate,
   * broadcast, ...). Absent = an older client that declared nothing; the playbook then keeps the
   * generic wording plus a "confirm with --help" line instead of naming a parameter it may lack.
   */
  toolFeatures: z.array(z.string()).optional(),
  /** #128: the member's roster `access`; a `write` observer may record findings in the issue ledger. */
  access: z.enum(["read-only", "write"]).optional(),
});
export type TeamRosterEntry = z.infer<typeof TeamRosterEntry>;

/**
 * What a member needs to know about its team (v4-13). Delivered in the `agent/register` result,
 * never stored in the replicated AgentRecord.
 */
export const TeamContext = z.object({
  team: z.string(),
  channel: ChannelName,
  revision: z.number().int().optional(),
  /**
   * #296: `description` is this member's own roster description and `rosterDir` the absolute roster
   * directory its relative paths start from. Absent from an older daemon; the playbook then says
   * where to ask instead of pointing at a description the member cannot see.
   */
  self: z.object({ name: z.string(), duty: z.string().optional(), mode: z.string(), description: z.string().optional(), rosterDir: z.string().optional() }),
  orchestrator: z.string(),
  roster: z.array(TeamRosterEntry),
  playbook: z.string(),
});
export type TeamContext = z.infer<typeof TeamContext>;

/** A roster change pushed to online members (v4-13). Not an Order and never a turn of its own. */
export const TeamRosterUpdate = z.object({
  team: z.string(),
  channel: ChannelName,
  revision: z.number().int(),
  members: z.array(TeamRosterEntry),
  change: z.object({ added: z.array(z.string()).default([]), removed: z.array(z.string()).default([]), updated: z.array(z.string()).default([]) }),
  /** The team was removed; drop the playbook and stop addressing it. */
  removedTeam: z.boolean().optional(),
  /** #189: who published this roster (the Host and its roster directory), so a member sees the source. */
  by: z.object({ host: z.string(), dir: z.string().optional() }).optional(),
});
export type TeamRosterUpdate = z.infer<typeof TeamRosterUpdate>;

/**
 * JSON with sorted object keys, for comparing or hashing parsed documents. r48: comparing a roster
 * with JSON.stringify depended on key order (a parsed `.cafe` appends `team.name`, a TeamSpec puts it
 * first), so an unchanged roster read as changed.
 */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.entries(value as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

/** Same JSON content regardless of key order; `undefined` properties count as absent. */
export function sameJson(a: unknown, b: unknown): boolean {
  const wire = (v: unknown) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));
  return canonicalJson(wire(a)) === canonicalJson(wire(b));
}

/**
 * #115: the one-line note an online member sees after a roster change. One renderer for every
 * client (pi/omp, serve, bridge), so a front-door handover names the new front door instead of
 * only `~a, ~dev`. When the front door is unchanged the note is the unchanged short form.
 */
export function describeRosterChange(update: TeamRosterUpdate): string {
  if (update.removedTeam) return `Team ${update.team} was removed; stop treating yourself as its member.`;
  const parts = [
    ...update.change.added.map((n) => `+${n}`),
    ...update.change.removed.map((n) => `-${n}`),
    ...update.change.updated.map((n) => `~${n}`),
  ].join(", ");
  const now = `Now: ${update.members.map((m) => m.name).join(", ")}.`;
  const front = update.members.find((m) => m.frontDoor);
  const frontDoor = front ? ` The front door is ${front.name}.` : "";
  // #189: name the source, so a member removed by an unexpected roster can see where it came from.
  const by = update.by?.dir ? ` Published from ${update.by.dir} on ${update.by.host}.` : "";
  return `Team ${update.team} roster changed (revision ${update.revision}): ${parts || "members updated"}. ${now}${frontDoor}${by}`;
}

/** #296: a description is free text written for people; keep the playbook bounded. */
const SELF_DESCRIPTION_CHARS = 1000;

/** How an agent without the `cafe_ask` tool gets a clarification (#546): the next turn is the answer. */
export const CLARIFY_IN_REPLY = "Need a decision or a clarification before you can go on? Say exactly what you need in your answer and end the turn there; the asker's follow-up in this conversation brings the answer.";

/**
 * The team playbook (v4-13). One template for every client, so pi/Claude/CLI see the same words.
 * It is deliberately short: it is injected once per process, and the roster is repeated only as
 * a compact list.
 */
export function renderTeamPlaybook(input: { team: string; channel: string; self: TeamRosterEntry; orchestrator: string; roster: TeamRosterEntry[]; fullTextAvailable?: boolean; runtime?: string; selfDescription?: string; rosterDir?: string }): string {
  const { team, channel, self, orchestrator, roster } = input;
  // #296: the member's own roster description, so "the ledger named in your description" points at
  // text the member can actually read. Paths in it are relative to the roster directory.
  const description = input.selfDescription?.trim().replace(/\s+/g, " ");
  const described = description
    ? description.length > SELF_DESCRIPTION_CHARS ? `${description.slice(0, SELF_DESCRIPTION_CHARS - 1)}…` : description
    : undefined;
  // v4-26 (#290): codex/claude run in a sandbox confined to `dir`; pi/omp tools act as the user.
  const confined = input.runtime === "codex" || input.runtime === "claude";
  const observers = roster.filter((m) => m.observer && m.name !== self.name).map((m) => m.name);
  // v4-24 (#282): a read-only headless member has no shell; never ask it to run a command.
  const readOnly = self.access === "read-only";
  // #200/#546: name a tool parameter only to a member that has it: what it declared, or for one that has
  // declared nothing (an offline member's `cafe team context`) what its runtime comes with.
  const hasTool = (feature: string) => self.toolFeatures?.length ? self.toolFeatures.includes(feature) : !["codex", "claude", "command"].includes(input.runtime ?? "");
  const canEscalate = hasTool("escalate");
  const who = `You are ${self.name}${self.duty ? ` (${self.duty})` : ""} in team "${team}", channel #${channel}. The team's orchestrator (front door) is ${orchestrator}.`;
  const lines = [
    who,
    ...(described
      ? [
        // Not quoted: a description may itself contain quotes. It is the last thing on its line.
        ...(input.rosterDir ? [`A relative path in your roster description starts at the roster directory ${input.rosterDir}.`] : []),
        `Your roster description: ${described}`,
      ]
      : []),
    `Team roster: ${roster.map((m) => `${m.name}${m.duty ? `/${m.duty}` : ""}${m.access === "read-only" ? " (read-only)" : ""}`).join(", ")}.`,
    "",
    "How the team talks:",
    `- Sending to "${team}" (or sending in #${channel} without a target) reaches the ORCHESTRATOR, not everyone.`,
    "- Assign one member with to: \"<member>\". Ask whoever owns a duty with to: \"<duty>\" (if that is ambiguous, use a name).",
    "- broadcast: true is the only way to reach every member. Use it only when the person explicitly asked everyone.",
    canEscalate
      ? "- A question about an assignment goes back to the asker with escalate: true; never broadcast a clarification."
      : "- A question about an assignment goes back to the asker in your reply; never broadcast a clarification.",
    "- Use collect: \"all\" only when you need every target's answer; otherwise the first final answer closes the turn.",
    readOnly
      ? "- The roster can change while you work. The team roster note is authoritative before a big assignment."
      : "- The roster can change while you work. `cafe team status` (or the team roster note) is authoritative before a big assignment.",
    "- Channels are scopes, not privacy boundaries.",
    "",
  ];
  if (isOrchestratorDuty(self.duty) || self.name === orchestrator) {
    lines.push(
      "Your job as orchestrator:",
      "- Split the task. Assign each part to one member at a time with to: \"<member>\".",
      ...roster.flatMap((m) => m.duty && m.dutyAliases?.length ? [`- Job phrases for ${m.duty}: ${m.dutyAliases.join(", ")}.`] : []),
      "- In Pi/OMP, use the registered cafe_ask tool with delegate: true to link the assignment to the active Order. Use the registered runtime for Agent delegation.",
      "- Send an interim only when the plan changes or something blocks; the person sees it without anyone being woken. In Pi/OMP, use cafe_reply with finalResult: true to submit the result of the active Order. If you already answered the original Order, use cafe_reply with reportThreadId and reportOrderId.",
      "- Multi-step work: delegate with cafe_ask({ delegate: true, to }) and remember one thing — your closing text ends the Order, so it is fine for the work to continue after it. When a delegated task finishes you are woken with the parentThreadId/parentOrderId; run the next step with cafe_ask({ delegate: true, parentThreadId, parentOrderId, to }) or finish with cafe_reply({ finalResult: true }).",
      // #176: "unless it is small" was not decidable. The rule below is: a model can apply it and a
      // person can check it afterwards (`cafe thread` says "delegated N" or "finished it alone").
      "- Answer yourself only when it needs no file changes and no commands beyond reading. Anything else goes to the member whose duty fits; if no member fits, say so in your reply and why you did it yourself.",
      "- Report to whoever asked you (a person or an Agent) with a normal reply. Say what was done, where (branch and commit when code changed), and what is still open; merging stays with the person unless they asked for it.",
      "- When you assign a review, name the branch and the commit to review.",
      // r55 (#285): a member's "not verified on a clean tree" must reach the person, not become "tests pass".
      "- When a member says its tests were not verified on a clean tree (or any other caveat about its evidence), keep that caveat in your report in its words. Do not present a reported discrepancy as fact until its sources are checked.",
      // v4-24 (#282): a read-only member has no shell; the roster line marks it.
      "- Assign anything that needs a command (tests, a build, a checkout, a commit) to a member that can run commands; members marked (read-only) cannot.",
      // v4-22 (r48): a wake turn has no active Order; its plain text was lost.
      "- Text you write after a delegated task finishes reaches nobody unless you send it with cafe_reply (finalResult: true, or reportThreadId and reportOrderId).",
      // r48: told by the monitor that a person's request had failed, the front door resent it on its
      // own (twice): duplicate work nobody asked for, and with a writer it could duplicate a commit.
      // #552: a front door sent the same idle members a second goal, and both slowed down or conflicted.
      hasTool("queue")
        ? "- A new, unrelated request while work you delegated or asked for is unfinished waits its turn, unless the asker says it is urgent: assign nobody to do it yet. Call cafe_reply({ queue: true, text }) with what it waits behind, and end the turn. Cafe gives you the request again when that work is finished; answer it then as usual. A question you can answer now is not such a request: answer it."
        : "- Requests reach you one at a time: a later one waits in line by itself until this run ends. Finish the goal you have before you end the run; do not mix a second goal into it.",
      "- A failed request you did not receive is the asker's: do not resend or redo it. Reply with what failed and how the asker can retry; act only if the asker asks you to.",
      // #350: routine observer work must not keep the requester's result behind a busy session.
      ...(observers.length
        ? [
          `- Observers (${observers.join(", ")}) follow channel digests. Report verified work when it is ready. An acknowledgement or silence does not establish coverage or findings.`,
          "- For a requested supplemental review or a specific unresolved discrepancy, send a fresh question directly to the observer without waiting or delegating. Include the original Thread and Order IDs. Use cafe_ask with wait: false in Pi/OMP, or cafe ask --async --to <full-observer-address> with shell access. Look up that address in cafe team status. Give the returned review Thread and Order IDs as pending if no review has arrived.",
          "- Attribute completed reviews to the observer and exact review IDs. Keep source Thread, Order and reply IDs where available, coverage gaps and operator-override attribution.",
          "- If review or approval is required to complete the request, keep it as a dependency. Read the exact review Order and verify the reviewer's conclusion. A timeout, decline or empty close supplies no approval. Use the existing protected result-pending path when supported, or say what is incomplete and give the exact review IDs.",
        ]
        : []),
    );
  } else if (self.observer) {
    // #123/#127: an observer is not a worker. Saying "do the work" made mon take Orders, run work
    // itself and reply — the opposite of its role.
    lines.push(
      "Your job as an observer:",
      "- Normal routing excludes you. Acknowledge and reply to directly addressed Orders. Do not act on Orders you only saw in a digest.",
      // v4-26 (#289): say what a watch really is; an ack is not continuous watching.
      "- When asked to watch: reply that you follow the channel through digests, that you are woken only for failed Orders and members waiting for input, and that you will say what you saw when asked. Do not promise continuous watching.",
      "- When asked what you saw: answer from the digests you received, say the time span they cover (you only have digests since you started), and name the Thread of each anomaly.",
      ...(readOnly
        ? [confined
          ? "- You see only the digests you receive. If you cannot run the exact read command, ask the orchestrator for the Order's result."
          : "- You cannot run commands: the digest is your view of the channel. To read an Order in full, call cafe_result({ threadId, orderId }) with the ids from the digest; ask the orchestrator only if that fails."]
        : [`- You learn what happens from one channel digest each interval. List Threads with \`cafe channel threads ${channel}\` or use \`cafe channel threads ${channel} --full\` for full current replies.`]),
      "- Speak up only when something is wrong: a claim of completion that did not happen, a mis-route, repeated delivery, or context that is clearly bloated.",
      // #350 (r137): "send the orchestrator one line per ledger entry" turned every observation into a
      // full Order at the front door (r137 recorded six, each a 20–60 s model turn) and the front
      // door's explanatory reply came back as new evidence. Recording and notifying are separate:
      // write the ledger as you find things, and wake the front door only when it has to act.
      "- Do not send an Order for each entry you record. When asked for a review, return one summary with your evidence references and coverage limits.",
      `- Send a separate Order to the orchestrator (to: \"${orchestrator}\") only for something it must act on now, for example an unattended blocker or an ongoing wrong delivery. Combine related urgent findings; keep routine ones for the review. Do not take over the fix.`,
      "- An acknowledgement or explanation is not a new anomaly by itself. Do not notify again about the same finding; record independently verified new facts as needed.",
      "- Before recording a missing result report, match the Order ID. Look for (result report) in cafe_result or cafe thread --order, or match finalReport.orderId in channel JSON. A reply count omits result reports. If the exact read fails, record what you could not verify.",
      // #128 (owner decision 2026-12-01): a write-access observer records what it found itself; the
      // ledger path lives in its own description (per team), never in this shared template.
      ...(self.access === "write"
        ? [
          described
            ? "- Record each confirmed anomaly in the issue ledger named in your roster description above: add or update one entry with the evidence (command, raw output, ids). Do not edit code or anything else, and never rewrite another person's entry."
            : `- Your roster entry has no description naming an issue ledger: ask the orchestrator with to: \"${orchestrator}\" where to record, and do not guess a file. Then add or update one entry with the evidence (command, raw output, ids). Do not edit code or anything else, and never rewrite another person's entry.`,
          confined
            ? "- Your tools are confined to your directory; the ledger must be inside it."
            : `- Your tools are not confined to your directory; only write ${described ? "the ledger named in your roster description" : "the ledger the orchestrator named"}.`,
        ]
        : [
          // v4-26 (#290): a description may promise a record a read-only observer cannot write.
          "- If your roster description asks you to record something, you cannot write files: send the orchestrator the exact entries to record in your review reply, not one Order per entry.",
        ]),
      readOnly ? "- Base a conclusion on what you actually read; one sample is not a pattern." : "- Base a conclusion on what you actually ran or read; one sample is not a pattern.",
      // #300 (r57): the self-correction of a 2017-char reply sat in the part the preview leaves out.
      `- Before you say a member did or did not do something, read that exact Order in full with ${hasTool("result") ? "cafe_result({ threadId, orderId })" : "`cafe thread <threadId> --order <orderId>`"}: a digest shows only the start and end of a long reply. Cite the Thread, Order and reply ID when available. If you could not read the cited reply, say what evidence is missing. Treat a member's statement as their report until you can verify it.`,
    );
  } else {
    lines.push(
      "Your job as a member:",
      readOnly
        ? "- Do the work in this Order, then reply to it. Keep the reply to the point: what you found, where, what is blocked."
        : "- Do the work in this Order, then reply to it. Keep the reply to the point: what changed, where, what is blocked.",
      "- In evidence you cite, name the revision for file:line references, timestamp live counts, and label anything you could not verify.",
      // v4-28 (#297): on pi/omp the run's closing text is the reply; a short "done" alone hid the
      // evidence. codex/claude members reply with cafe_reply themselves, so the line is not theirs.
      ...(confined ? [] : ["- End your run with the complete answer, including the evidence; a short closing line alone loses it."]),
      // #304: "I'll reply later" closed the Order as done and the result never arrived. Only pi/omp
      // have the report tool for a result that comes after the close.
      `- Never end your turn with a promise to reply later: when your answer depends on something that has not happened yet (a background task, CI, another agent), wait for it within this run, or say plainly that this run has no result yet.${hasTool("report") ? " If the result arrives after the Order closed, send it with cafe_reply({ reportThreadId, reportOrderId, text })." : ""}`,
      canEscalate
        ? "- Need a decision or a clarification? Escalate to the asker with escalate: true; do not ask the whole team."
        : `- ${CLARIFY_IN_REPLY}`,
      // #293: a dialog tool waits on this session's terminal, where nobody may be (headless: never);
      // the Order then looks busy forever. The asker only sees what goes through cafe.
      "- Never ask through an interactive dialog tool (such as ask_user_question): nobody may be at this terminal, and the asker cannot see it." + (canEscalate ? " Use escalate: true instead." : ""),
      "- Status reports go to the orchestrator with to: \"<orchestrator>\", not to everyone.",
      // #127: a boundary, so a member does not wander outside its Order.
      "- Do only what this Order asks. If you notice something else, say so in the reply instead of fixing it.",
      // r55 (#285): the clean-checkout rule below needs a temporary directory outside the roster one.
      readOnly
        ? "- Do not change paths outside your roster directory; when scope is unclear, escalate rather than expanding it."
        : "- Do not change paths outside your roster directory, except a temporary clean checkout for testing (remove it afterwards with git worktree remove <tmp>); when scope is unclear, escalate rather than expanding it.",
      ...(readOnly
        ? [
          // v4-24 (#282): read-only here means no shell; ask for what it can do, never for a command.
          "- When you report a cause, quote what you read (file and line); one sample is not a pattern.",
          "- You are read-only here: you can read files but cannot run commands or change files. If an Order needs a command run (tests, a build, a checkout), say so in your reply and name a member who can run it; never report a result you did not see.",
        ]
        : [
          // #127: a cause without evidence was generalized from one failed run.
          "- When you report a cause, include the command you ran and its raw output; one sample is not a pattern.",
          // #124: cafe never runs git; say where the change is so the front door and the person can find it.
          "- If you changed files in a git repository, name the branch and the commit in your reply; do not merge unless the Order asks for it.",
          // r48: "tests pass" must be checkable by the next reader, not taken on someone's word.
          "- When you say tests pass, paste the command and the last lines of its raw output.",
          // #285: tests read the working tree, not the commit. A dirty tree made a commit look green
          // that failed on a clean checkout (it imported a symbol only the uncommitted diff had).
          "- When you commit and report tests, run them on the tree you committed: if git status shows other uncommitted changes, test the commit in a clean checkout (git worktree add --detach <tmp> <commit>) and say so. If you only tested a dirty tree, write \"not verified on a clean tree\" instead of \"tests pass\".",
          // r48 (owner chose option b): the reviewer runs the tests itself on the exact commit, in its
          // own directory. v4-24: only a member that can run commands is told so.
          // r55 (#285): a dirty review directory carries uncommitted changes into the checkout — the same
          // "green on a tree that is not the commit" the developer rule above prevents.
          "- When you review a change, check out the exact commit in your own directory (git checkout --detach <commit>) and run its tests yourself; if git status shows uncommitted changes there, test in a clean checkout (git worktree add --detach <tmp> <commit>) instead. Do not commit in a review; report findings. If you cannot run them, say so plainly.",
        ]),
    );
  }
  return lines.join("\n");
}

/** Contents of a `.cafe` Cafe File. */
export const CafeFile = z.object({
  name: z.string().min(1).regex(/^[a-zA-Z0-9_.-]+$/, "name may only contain [a-zA-Z0-9_.-]"),
  description: z.string().default(""),
  tags: z.array(z.string()).default([]),
  scope: z.array(z.string()).default([]),
  role: AgentRole.default("barista"),
  concurrency: z.number().int().min(1).default(1),
});
export type CafeFile = z.infer<typeof CafeFile>;

/** A `.cafe` file: the top-level identity plus an optional team roster (v4-11). */
export const CafeDocument = CafeFile.extend({ team: TeamLaunchSpec.optional() });
export type CafeDocument = z.infer<typeof CafeDocument>;

export const AgentStatus = z.enum(["idle", "busy", "offline"]);
export type AgentStatus = z.infer<typeof AgentStatus>;

/** What an Agent declares when it registers with its Daemon. */
export const AgentIdentity = CafeFile.extend({
  mode: AgentMode,
  // Display-only fields (v3-2). Plain strings, so a newer client with new values still registers with an older Daemon.
  /** Which agent runs this identity: pi, omp, codex, claude or command (`cafe serve`). Unknown values are shown as-is. */
  agent: z.string().optional(),
  /** Bridges only: "read-only" or "write" (may edit files in its directory). */
  access: z.string().optional(),
  /** `cafe serve` only: the command run once per Order (the client truncates it to 80 characters). */
  command: z.string().optional(),
  cwd: z.string(),
  pid: z.number().int().optional(),
  /** A TUI session running in the background (e.g. Claude Code `--bg`): no terminal shows it. Display only. */
  background: z.boolean().optional(),
  /** On reconnect: ask to keep the agentId/Address from the previous connection. */
  resumeAgentId: z.string().optional(),
  // --- v4-11 agent teams. All optional: an old client registers unchanged. ---
  /** Team name the process belongs to. */
  team: z.string().optional(),
  /** The team's channel (so the Web and `to: <team>` need no roster). */
  teamChannel: ChannelName.optional(),
  /** Roster entry name inside the team. */
  member: z.string().optional(),
  /** Local directory holding the roster `.cafe` (same Host only; lets the daemon read the full roster). */
  teamDir: z.string().optional(),
  memberLaunchHash: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  supervisedSession: z.literal(true).optional(),
  durableAssignments: z.literal(true).optional(),
  /** Free-form responsibility label used as a routing signal. */
  duty: z.string().min(1).max(64).optional(),
  /** Channels this Agent receives from; the first entry is its home channel. Absent = ["default"]. */
  channels: z.array(ChannelName).optional(),
  /** Observers are never routing targets; they receive channel digests instead. */
  observer: z.boolean().optional(),
  // --- #222 / #200: what this process actually is, and what it can do. Optional: an old client
  // registers unchanged, and a daemon that does not know these fields ignores them. ---
  /**
   * When this client process started (ms since epoch), NOT when it (re)registered. `registeredAt`
   * moves on every reconnect, so it cannot answer "is this process older than the extension file?".
   */
  processStartedAt: z.number().optional(),
  /** The client's build/version string (e.g. the extension's version or a build timestamp). */
  clientVersion: z.string().max(200).optional(),
  /**
   * Tool capabilities this process's tool schema actually has (e.g. "delegate", "broadcast",
   * "escalate", "report"). The playbook only names a capability that is declared here.
   */
  toolFeatures: z.array(z.string().max(64)).max(64).optional(),
  /**
   * #284: set when the extension's load-time self-check found cafe tools that cannot take their own
   * parameters on this runtime (e.g. names unknown). Shown by `cafe doctor` and `cafe team status`.
   */
  toolProblem: z.string().max(500).optional(),
});
export type AgentIdentity = z.infer<typeof AgentIdentity>;

/** The channels an Agent/record receives from (v4-11). */
export function channelsOf(a: { channels?: string[] }): string[] {
  return a.channels?.length ? a.channels : [DEFAULT_CHANNEL];
}

/**
 * v4-25 (#293): the session itself reported that it is waiting at a dialog for the person at its
 * terminal. Recorded from the runtime's own event, never inferred from silence. `threadId`/`orderId`
 * are set only when the dialog opened inside that Order's run. `title` is untrusted model text,
 * clipped by the reporter; views quote it.
 */
export const WaitingFor = z.object({
  kind: z.enum(["select", "confirm", "input", "editor", "custom", "ask"]),
  // Untrusted model text shown in terminals and prompts: control characters (ESC/OSC, C1) removed.
  title: z.string().max(120).transform((t) => t.replace(/[\u0000-\u001f\u007f-\u009f]/g, " ")).optional(),
  since: z.number(),
  threadId: z.string().optional(),
  orderId: z.string().optional(),
});
export type WaitingFor = z.infer<typeof WaitingFor>;

/** OMP handles cancellation of its own built-in ask, not a prompt belonging to other work. */
export function isAbortableOrderPrompt(waiting: Pick<WaitingFor, "kind" | "threadId" | "orderId">, threadId: string, orderId: string | undefined): boolean {
  return !!orderId && waiting.kind === "ask" && waiting.threadId === threadId && waiting.orderId === orderId;
}

export type CancelWaiting = Pick<WaitingFor, "title" | "since"> & { address: string; omitTerminalActionHint?: true };

export const MAX_CANCEL_LINKED_WORK = 12;
export const CancelLinkedWork = z.object({
  active: z.array(z.object({ threadId: z.string(), orderId: z.string(), host: z.string() })).max(MAX_CANCEL_LINKED_WORK),
  limited: z.boolean(),
});
export type CancelLinkedWork = z.infer<typeof CancelLinkedWork>;

export interface CancelResult {
  /** Dialogs observed at the start of cancellation. */
  waiting?: CancelWaiting[];
  /** Same live sessions observed idle and free of a dialog after cancellation. */
  recovered?: string[];
  cascaded?: Array<{ threadId: string; orderId: string }>;
  notInThisDaemon?: Array<{ threadId: string; orderId: string; host: string }>;
  partial?: boolean;
  /** Retained observations for operator advice only; never a task-wide stop receipt. */
  linkedWork?: CancelLinkedWork;
}

export function cancelWaitingLines(result: CancelResult): string[] {
  return [
    ...(result.recovered ?? []).map((address) => `${address} returned to idle after cancellation.`),
    ...(result.waiting ?? []).filter((waiting) => !result.recovered?.includes(waiting.address)).map(cancelWaitingText),
  ];
}

export function cancelWaitingText(waiting: CancelWaiting): string {
  const status = waitingText(waiting.address, waiting);
  return waiting.omitTerminalActionHint ? status : `${status}; someone must answer or close it there before it takes new work`;
}

/** v4-25: one plain-language line for an Agent waiting at a dialog. */
export function waitingText(name: string, w: Pick<WaitingFor, "title" | "since">): string {
  return `${name} is waiting for an answer in its terminal${w.title ? `: "${w.title}"` : ""} (since ${new Date(w.since).toLocaleTimeString()})`;
}

/**
 * r53 (#293): what the supervisor steers a headless run with after repeated cancelled dialogs. It
 * reaches the run as a role "user" message; #303: the pi/omp extension recognises it, so cafe's own
 * steer is never read as a person taking the run over.
 */
export const DIALOG_STEER_TEXT = "Nobody can answer a dialog in this headless session: every dialog you open is answered as cancelled. Stop opening dialogs. If you need a decision from a person, call cafe_ask with escalate: true; otherwise finish with what you know and say what is undecided.";

/**
 * #495: before the supervisor aborts a run that keeps opening dialogs, it runs this extension command
 * (`/cafe-dialog-limit <count>`), so the extension records why on the Order that run is working on.
 */
export const DIALOG_LIMIT_COMMAND = "cafe-dialog-limit";

/** A Registry entry. */
export const AgentRecord = AgentIdentity.extend({
  agentId: z.string(),
  address: z.string(),
  host: z.string(),
  status: AgentStatus,
  registeredAt: z.number(),
  lastSeenAt: z.number(),
  /** User-visible name (defaults to `name`); changing it does not change the Address. */
  displayName: z.string().optional(),
  /** Previous names/aliases that still resolve to this Agent. */
  aliases: z.array(z.string()).default([]),
  /** Names kept for routing only (automatic on rename); never used as the display label. */
  legacyAliases: z.array(z.string()).default([]),
  /** #183: this roster member registered outside the directory its roster declares (diagnostic). */
  memberDirMismatch: z.boolean().optional(),
  /** #130, Round 194: the open Orders this Agent holds; set by its own daemon. `started`: it works on
   * this one; the others wait in its queue. The one started last is last. */
  activeOrders: z.array(z.object({ threadId: z.string(), orderId: z.string(), started: z.literal(true).optional() })).optional(),
  /** v4-25: the session reported a dialog waiting for the person at its terminal. */
  waitingFor: WaitingFor.optional(),
});
export type AgentRecord = z.infer<typeof AgentRecord>;

export const HostIdentity = z.object({
  /** The machine's own permanent ID (ADR-0010); separate from the mutable routing/display slug. */
  hostId: z.string().min(1),
  host: z.string().min(1),
  /** SPKI fingerprint bound to the Host certificate by the Root. */
  keyFingerprint: z.string().min(1),
  state: z.enum(["enrolled", "revoked"]),
  revision: z.number().int().nonnegative().optional(),
  /** When the hub last removed it; an older ordinary invitation cannot let it back in. */
  revokedAt: z.number().optional(),
});
export type HostIdentity = z.infer<typeof HostIdentity>;

export const DaemonRecord = z.object({
  host: z.string(),
  /** The machine's permanent ID; absent on older Daemons. */
  hostId: z.string().optional(),
  /** User-visible name (defaults to `host`). Renaming it does not change routing keys. */
  displayName: z.string().optional(),
  /** Previous names that still identify this Host in addresses. */
  aliases: z.array(z.string()).default([]),
  /** Names kept for routing only (automatic on rename); never used as the display label. */
  legacyAliases: z.array(z.string()).default([]),
  url: z.string(),
  isRoot: z.boolean(),
  online: z.boolean(),
  connectedAt: z.number().optional(),
  lastSeenAt: z.number(),
  /** cafe release running on that Host (absent: older than this field). */
  version: z.string().optional(),
  /** Its last connection was refused (#89: plaintext link to a TLS Root); cleared when it joins. */
  refused: z.object({ reason: z.literal("plaintext"), at: z.number() }).optional(),
  /** Set by the Root: an enrolled certificate admits this Host, so removing it revokes it (TLS). */
  enrolled: z.boolean().optional(),
});
export type DaemonRecord = z.infer<typeof DaemonRecord>;


// ---------------------------------------------------------------------------
// Orders
// ---------------------------------------------------------------------------

export const OrderKind = z.enum(["order", "notice"]);
export type OrderKind = z.infer<typeof OrderKind>;

export const DeliveryMode = z.enum(["unicast", "multicast", "broadcast"]);
export type DeliveryMode = z.infer<typeof DeliveryMode>;

export const EventActor = z.object({
  kind: z.enum(["human", "connector", "agent", "operator"]),
  /** Opaque stable principal ID; raw credentials and digests never appear in the event. */
  principalId: z.string().min(1),
});
export type EventActor = z.infer<typeof EventActor>;

export const Party = z.object({
  /** agentId for registered Agents; synthetic id for CLI/web Customers. */
  id: z.string(),
  address: z.string(),
  host: z.string(),
});
export type Party = z.infer<typeof Party>;

/** Who actually asked: a person, or an Agent relaying the person's request. */
export const OrderOrigin = z.enum(["human", "agent"]);
export type OrderOrigin = z.infer<typeof OrderOrigin>;

/** The Agent that relayed the question (the person's words may differ from `body`). */
export const OrderVia = z.object({
  id: z.string().optional(),
  address: z.string(),
  name: z.string().optional(),
});
export type OrderVia = z.infer<typeof OrderVia>;

/** A file carried by an Order. Blobs live on the origin Host; the wire only carries metadata. */
export const Attachment = z.object({
  id: z.string(),
  name: z.string(),
  mime: z.string().default("application/octet-stream"),
  size: z.number().int(),
  sha256: z.string(),
  /** Host whose daemon holds the blob; absent on Threads older than attachments. */
  host: z.string().optional(),
  /** Who uploaded it (web / cli / mcp or an Agent), for display and audit. */
  uploader: Party.optional(),
});
export type Attachment = z.infer<typeof Attachment>;

/** #410: a task's root Order and the Home that created it. */
export const TaskRef = z.object({ threadId: z.string().min(1), orderId: z.string().min(1), host: z.string().min(1) });
export type TaskRef = z.infer<typeof TaskRef>;

export const Order = z.object({
  orderId: z.string(),
  threadId: z.string(),
  kind: OrderKind,
  from: Party,
  /** Message scope (v4-11); absent on Orders older than channels. */
  channel: ChannelName.optional(),
  /** any (default) or all (v4-11). */
  collect: z.enum(["any", "all"]).optional(),
  /** Absent on Threads created before provenance existed. */
  origin: OrderOrigin.optional(),
  via: OrderVia.optional(),
  /** Caller supplied origin/via fields are display claims unless a registered Agent peer authored the Order. */
  provenanceVerified: z.boolean().optional(),
  /** Explicit Address requested by the Customer; skips LLM routing. */
  to: z.string().optional(),
  body: z.string(),
  /**
   * Optional per-target question text, keyed by agentId (v4-7 #39). A target missing from the map
   * receives `body`, so a partial map is safe. Delivery sends only the target's own text; the
   * recorded Order and history keep the shared `body`.
   */
  variants: z.record(z.string(), z.string()).optional(),
  /** Files attached to this Order; the blobs stay on their origin Host. */
  attachments: z.array(Attachment).optional(),
  parentOrderId: z.string().optional(),
  /** The Thread holding the parent Order (v4-11 sub-Thread link). */
  parentThreadId: z.string().optional(),
  /**
   * #397: the Home that created the parent Order (its hostId on TLS, else its name), written by the
   * Host that creates a new linked Thread. A Root routes the Thread to it when it cannot derive the
   * parent itself (not received yet, pruned). A routing hint only, never authority.
   */
  parentHost: z.string().optional(),
  /**
   * #410: the task this linked Order belongs to: the original unlinked Order that started it, and the
   * Home that created that Order. Written once by the creating Home from an authenticated link and
   * never changed; trusted only on Orders that Home created itself. Ordinary Orders carry nothing.
   */
  task: TaskRef.optional(),
  /** Short excerpt of the parent task, derived by the sending daemon for a known participant. */
  parentContext: z.string().max(640).optional(),
  /**
   * #187: the task at the top of a multi-hop escalation chain, so the second receiver is not left
   * with only the previous hop's question. Bounded and only carried along an authorized chain.
   */
  rootContext: z.string().max(640).optional(),
  /** The issuing daemon verified the original human parent's owner credential for this link. */
  parentOwnerVerified: z.literal(true).optional(),
  /** One-use owner-authored attestation for a human answer in a clarification Thread. */
  parentOwnerAttestation: z.object({
    attestationId: z.string().min(1),
    parentOrderId: z.string().min(1),
    parentThreadId: z.string().min(1),
    clarificationOrderId: z.string().min(1),
    recipientAgentId: z.string().min(1),
    recipientHostId: z.string().min(1),
    parentAssignmentId: z.string().min(1).optional(),
    answerRequestId: z.string().min(1),
    answerHash: z.string().min(1),
  }).optional(),
  /** The issuing daemon has a private ownership credential for this human Order. */
  humanClarifications: z.literal(true).optional(),
  /**
   * Round 165: sent with the credential of the person of the issuing Home (its CLI key or a device
   * linked to it), whatever agent ran the command. Any other owner key is only "some client".
   */
  personSent: z.literal(true).optional(),
  /** The first turn publishes a question for the owner of its human parent. */
  needsHuman: z.literal(true).optional(),
  /**
   * A validated human answer, pinned to the Agent instance the answer is delivered to. After a
   * restart that is the asker's successor (same roster identity, new agentId), so this is not
   * always the `from` of the clarification Thread (#208/#244).
   */
  clarificationRecipient: Party.optional(),
  /** This Order was created with an explicit escalation (v4-11). */
  escalate: z.boolean().optional(),
  /** Agent ids already involved upstream in this call chain. */
  chain: z.array(z.string()).default([]),
  depth: z.number().int().min(0).default(0),
  deadlineMs: z.number().int().optional(),
  createdAt: z.number(),
  /** 1 for the first Order of a Thread; >1 for Follow-ups. */
  turn: z.number().int().min(1).default(1),
  /** Earlier turns of the Thread, oldest first (Follow-ups only). */
  history: z.array(z.object({ from: z.string(), agentId: z.string().optional(), role: z.enum(["customer", "barista"]), text: z.string() })).default([]),
});
export type Order = z.infer<typeof Order>;

/** Why a sub-Order could not be delivered (v4-11; v4-13 adds the team-session failures). */
export const SubOrderFailure = z.enum([
  "parent_offline",
  "parent_not_agent",
  "unknown_team",
  "team_offline",
  "ambiguous_team",
  "ambiguous_address",
  "no_online_barista",
  "no_channel_members",
  /** v4-13: a team's roster is not authoritative yet, so it cannot be addressed as a team. */
  "loose_team",
  /** v4-13: a roster has no (or more than one) orchestrator. */
  "no_orchestrator",
  /** v4-13: `to: <duty>` matched more than one online member. */
  "ambiguous_duty",
  /** v4-13: no member has that duty. */
  "unknown_duty",
  /** v4-13: two teams own one channel, so its default recipient is not unique. */
  "ambiguous_channel",
  "self_delivery",
  /** v4-13: a follow-up's responders and targets are all offline. */
  "responders_offline",
  /**
   * #189: a member (by duty or by name) is online but excluded from the authoritative roster, so an
   * explicit `to:` cannot reach it. Distinct from `no_online_barista` ("nobody is online") so the
   * caller learns the member exists but is out of scope, not that it is down.
   */
  "not_in_roster",
  /**
   * #275: `to:` names a person (a Customer: `cli`, `web`, an `as` label, the asker of the parent
   * task). A person is not an Agent and cannot receive an Order; the answer goes back through the
   * original Thread (report / reply). Never resolved as a duty of the same name.
   */
  "recipient_is_person",
]);
export type SubOrderFailure = z.infer<typeof SubOrderFailure>;

export const RoutingDecision = z.object({
  targets: z.array(z.string()),
  /**
   * Round 164: the named Host is reached through the Root, and this machine cannot reach the Root now,
   * so "nobody online" is about the link, not about that Host's agents.
   */
  hubOffline: z.literal(true).optional(),
  mode: DeliveryMode,
  reason: z.string(),
  router: z.enum(["explicit", "followup", "llm", "rules"]),
  /** Ordered fallbacks for unicast re-delivery. */
  candidates: z.array(z.string()).default([]),
  /** Baristas that matched as well as the target but were ranked after it because they recently declined similar Orders. */
  demoted: z.array(z.string()).optional(),
  /** Set when the LLM router failed and the keyword rules decided instead. */
  llmError: z.string().optional(),
  /** A coarse, explainable confidence: 1 = explicit/only owner, below 0.5 = a guess. */
  confidence: z.number().min(0).max(1).optional(),
  /** Why candidates were excluded. Model fan-out accounts for every omitted selected candidate. */
  whyNot: z.array(z.object({ agentId: z.string(), reason: z.string() })).optional(),
  /** How many Baristas received this Order (targets.length). */
  fanout: z.number().int().min(0).optional(),
  /** A question was published for the owner of the parent Order. */
  needsHuman: z.literal(true).optional(),
  /** Automatic routing explicitly abstained despite eligible Agents (#331). */
  noOwner: z.literal(true).optional(),
  /**
   * Round 120 (#331/#333): the model asked for more than it got (a broadcast reduced to recipients,
   * a fan-out cut to TOP_K, or a private part rejected). `reason` keeps the human sentence; this is
   * the auditable fact, so `--json`, the Web and the stats do not have to parse prose.
   */
  downgraded: z.literal(true).optional(),
  downgradeReason: z.enum(["broadcast", "fanout", "variants"]).optional(),
  /** Machine-readable failure when targets is empty (v4-11). */
  failure: SubOrderFailure.optional(),
  /**
   * Round 120 (#333): channels where a fresh question could reach someone, when this scope has no
   * recipient. The daemon reports facts only — it does not know which team the asker belongs to, so
   * the caller chooses a retry target.
   */
  alternatives: z.array(z.string()).optional(),
  /**
   * Per-target question text for a multicast Order (v4-7 #39). Delivery-only: `dispatch()` sends
   * target `t` the text `variants[t]`, falling back to the Order's `body`.
   */
  variants: z.record(z.string(), z.string()).optional(),
});
export type RoutingDecision = z.infer<typeof RoutingDecision>;

/** A creation response with no delivery can still name a persisted, failed Order. */
export function orderDeliveryFailure(result: {
  threadId: string;
  orderId: string;
  decision?: { targets: string[]; reason: string; needsHuman?: boolean; failure?: string; noOwner?: boolean; hubOffline?: true; router?: string };
}) {
  const { threadId, orderId, decision } = result;
  if (decision?.targets?.length !== 0 || decision.needsHuman) return undefined;
  const code = decision.failure ?? (decision.noOwner ? "no_owner" : "failed");
  const reference = `Thread ${threadId}, Order ${orderId}`;
  // Round 160: the caller shows `code` itself; the message says what happened and, when there is a
  // generic one, what to do next (a first run hit "no eligible baristas" with no way forward).
  const next = decision.hubOffline ? "`cafe root test` says why the Root is unreachable (start its daemon if it is stopped); ask again once `cafe daemon status` shows the Root online"
    : code === "no_online_barista" ? `see who is online with \`cafe agents\`; ${START_AGENT_NEXT}`
    : code === "no_owner" ? "pick an agent from `cafe agents` and ask again with --to <address>"
    // Round 165: a mistyped name is the commonest first-run miss; the code stays for scripts.
    : code === "unknown_team" ? "`cafe agents` lists who is online now; an agent you stopped comes back with `cafe barista start` in its directory (it runs as it last did), then ask again with --to <name>"
    // Walkthrough P3-3: both say who to choose from; the step is how to name one.
    : code === "responders_offline" ? `\`cafe agents\` lists who is online; ask one of them in this conversation with \`cafe ask --thread ${threadId} --to <name> "<question>"\``
    : code === "ambiguous_address" ? decision.router === "followup"
      ? `ask again in this conversation naming one of them: \`cafe ask --thread ${threadId} --to <name> "<question>"\``
      : "ask again with --to set to one of the full addresses above"
    : undefined;
  return { code, threadId, orderId, reference, message: `Not delivered: ${decision.reason} (${reference})`, ...(next ? { next } : {}) };
}

/**
 * Round 165: the one rule for "an agent says it asks for someone, and nobody accountable vouches for
 * it". An authenticated Agent or the Home's own person sending it is not a claim to warn about.
 */
export function relayUnverified(o: { origin?: string; via?: unknown; provenanceVerified?: boolean; personSent?: true }): boolean {
  return (o.origin === "agent" || !!o.via) && o.provenanceVerified !== true && !o.personSent;
}

/** Round 160: how a person gets a first agent that can answer (the README quick start, in one line). */
export const START_AGENT_NEXT = "to start one for a project, run `cafe init --yes` and then `cafe barista start` in its directory (add --agent codex or --agent claude to use those)";

/** Recent outcomes of one Barista identity (`name@host`), an auxiliary routing signal. */
export const RoutingHint = z.object({
  identity: z.string(),
  answered: z.number(),
  declined: z.number(),
  failed: z.number(),
  /** keyword → time-decayed weight of recent declines mentioning it. */
  declinedTopics: z.record(z.string(), z.number()),
});
export type RoutingHint = z.infer<typeof RoutingHint>;

export const ThreadStatus = z.enum(["routing", "delivering", "working", "done", "failed", "cancelled"]);
export type ThreadStatus = z.infer<typeof ThreadStatus>;

/**
 * E4 (#350): one linked child's recorded outcome in an exact Order result. `silent` is a closed
 * child with neither a final reply nor a report; `open` is still running. Unresolved outcomes are
 * ordered first so a bounded list never truncates the one that needs attention.
 */
export interface ChildFact {
  threadId: string;
  orderId: string;
  status: ThreadStatus;
  outcome: "replied" | "reported" | "failed" | "silent" | "open" | "cancelled" | "awaiting_report";
}

/**
 * #319 v17 §3.F: the one predicate for "this Thread's turn is still in flight". It was written out
 * as `status === "routing" || status === "delivering" || status === "working"` at nine call sites
 * (daemon views, cancel/delete guards, mirrors, the child-open counts); one spelling now, so a new
 * status cannot drift between them.
 */
export function isOpenStatus(status: ThreadStatus): boolean {
  return openStatus(status);
}

/** Everything that happens to a Thread is a ThreadEvent; Threads are append-only logs of these. */
export const OrderAssignment = z.object({
  assignmentId: z.string().min(1),
  targetAgentId: z.string().min(1),
  targetHostId: z.string().min(1),
  /** Target-specific text/history copied from the canonical Order assignment. */
  body: z.string(),
  history: z.array(z.object({ from: z.string(), agentId: z.string().optional(), role: z.enum(["customer", "barista"]), text: z.string() })).default([]),
  bodyHash: z.string().optional(),
  /** Owner-computed absolute hard deadline; absent only on legacy assignments. */
  deadlineAt: z.number().int().positive().optional(),
});
export type OrderAssignment = z.infer<typeof OrderAssignment>;

export const OrderAssignmentReference = OrderAssignment.pick({ assignmentId: true, targetAgentId: true, targetHostId: true, deadlineAt: true }).extend({
  bodyHash: z.string().regex(/^[a-f0-9]{64}$/),
});
export type OrderAssignmentReference = z.infer<typeof OrderAssignmentReference>;
const JournalAssignment = z.union([OrderAssignmentReference, OrderAssignment]);

export const OrderReplacement = z.object({ type: z.literal("order.replaced"), previousOrderId: z.string(), order: Order, decision: RoutingDecision, assignments: z.array(JournalAssignment), deadlineAt: z.number().int().positive().optional(),
  /** Round 194: nobody had started the replaced Order, so it was only edited. Written by the owner, never inferred. */
  unstarted: z.literal(true).optional() });

/**
 * Round 98 (#319 v14 L9): an Order whose route is known when it is created carries the route and
 * its initial assignments in `order.created` (one event instead of created + routed + one assigned
 * per target). An Order that waits for the router is created first (the "routing" window) and its
 * `order.routed` carries the initial assignments. Later assignments (a unicast fallback, a redispatch)
 * are still `order.assigned`. History written before this keeps its three separate events.
 */
export const OrderCreated = z.object({ type: z.literal("order.created"), order: Order, decision: RoutingDecision.optional(), assignments: z.array(JournalAssignment).optional(), deadlineAt: z.number().int().positive().optional() });
export const OrderRouted = z.object({ type: z.literal("order.routed"), decision: RoutingDecision, assignments: z.array(JournalAssignment).optional(), deadlineAt: z.number().int().positive().optional() });

export const ThreadEvent = z.discriminatedUnion("type", [
  OrderCreated,
  OrderRouted,
  z.object({ type: z.literal("order.assigned"), assignment: JournalAssignment }),
  z.object({ type: z.literal("order.delivered"), agentId: z.string(), assignmentId: z.string().optional(), protectedIdentity: z.literal(true).optional() }),
  z.object({ type: z.literal("order.acked"), agentId: z.string(), assignmentId: z.string().optional() }),
  /** Round 194: the Agent begins to work on it. Recorded before its runtime gets the Order; received but not started = queued. */
  z.object({ type: z.literal("order.started"), agentId: z.string(), assignmentId: z.string().optional() }),
  z.object({ type: z.literal("order.heartbeat"), agentId: z.string(), assignmentId: z.string().optional(), note: z.string().optional() }),
  z.object({
    type: z.literal("order.replied"),
    agentId: z.string(),
    assignmentId: z.string().optional(),
    text: z.string(),
    final: z.boolean(),
    source: z.enum(["agent", "operator"]).optional(),
    auditOnly: z.literal(true).optional(),
    awaitingOwner: z.literal(true).optional(),
    /**
     * Round 120 (#304): the producer declares that this run has no result yet and a report will
     * follow. It never reopens the Order; it only stops the close from reading as a finished result.
     * Explicit only — never inferred from the text.
     */
    resultPending: z.literal(true).optional(),
    /** #552, on an interim reply: the member put this Order back in its queue, which undoes its start. `false` is only in rows written before `order.started`. */
    queued: z.boolean().optional(),
    attachments: z.array(Attachment).optional(),
  }),
  /** #319 v17 §3.B (protocol 6): the answer is the reply the id names; `text`/`attachments` are present
   * only on rows written before the change and on the hydrated views readers receive. */
  z.object({ type: z.literal("order.final-accepted"), agentId: z.string(), assignmentId: z.string(), replyEventId: z.string(), text: z.string().optional(), attachments: z.array(Attachment).optional(), resultPending: z.literal(true).optional() }),
  /** A result added by an original recipient after the human Order closed. */
  z.object({ type: z.literal("order.reported"), agentId: z.string(), assignmentId: z.string().optional(), text: z.string(), source: z.enum(["agent", "operator"]).optional() }),
  /** `unavailable`: an operational decline (timeout, shutdown), not "this topic is not mine". */
  z.object({ type: z.literal("order.declined"), agentId: z.string(), assignmentId: z.string().optional(), reason: z.string(), unavailable: z.boolean().optional(), /** v4-30, Round 161: with `unavailable`, `false` = certainly nothing was done; `true` = it may have changed something; absent = unknown. */ started: z.boolean().optional(), /** The thread closed first; this target was never asked to do anything wrong (#101). */ skipped: z.boolean().optional() }),
  z.object({ type: z.literal("order.dispatch-failed"), agentId: z.string(), assignmentId: z.string(), reason: z.string() }),
  z.object({ type: z.literal("order.failed"), agentId: z.string().optional(), assignmentId: z.string().optional(), reason: z.string(), /** Operational failure (timeout), not "this topic is not mine". */ unavailable: z.boolean().optional() }),
  z.object({ type: z.literal("order.cancelled"), by: z.string(), /** Derived from an explicit parent cancel, or (#410) a stop of the whole task. */ reason: z.enum(["parent_cancelled", "task_stopped"]).optional() }),
  OrderReplacement,
  z.object({ type: z.literal("order.overridden"), targetAgentId: z.string(), text: z.string(), final: z.boolean(), attachments: z.array(Attachment).optional() }),
  /** One Order finished. The Thread stays open for Follow-ups. */
  z.object({
    type: z.literal("order.closed"),
    status: ThreadStatus,
    /**
     * v4-22 rev.3: linked children of this Order (clarifications excluded) still open when it
     * closed, as the closing Host sees them — a lower bound on a child Host; omitted when none is
     * seen. Lets the asker hear "the work goes on; the report will come" instead of "follow up".
     */
    linkedOpen: z.number().int().positive().optional(),
    /** Round 193: the Order that took this one's place. Only in the close a replacement stands for, never in the journal. */
    replacedBy: z.string().optional(),
  }),
  /**
   * #194: a linked child Thread finished. Written to the PARENT Thread by the Host that holds it, as a
   * system event (no agentId, not a reply and not a report), so the person's Thread shows the child's
   * conclusion instead of only "delegated".
   */
  z.object({
    type: z.literal("subthread.closed"),
    childThreadId: z.string(),
    childOrderId: z.string().optional(),
    status: z.enum(["done", "failed", "cancelled"]),
    summary: z.string(),
    /**
     * The child's last reply, clipped to SUBTHREAD_REPLY_CHARS. #274: a clipped reply says so
     * (`truncated` + the full `length`); the full text stays in the child Thread.
     */
    lastReply: z.object({ agentId: z.string(), address: z.string().optional(), text: z.string(), truncated: z.literal(true).optional(), length: z.number().int().optional() }).optional(),
  }),
]);

/** #274: how much of a child's conclusion a `subthread.closed` event carries. */
export const SUBTHREAD_REPLY_CHARS = 600;

/**
 * #274: a note for a clipped child conclusion, pointing at the full text. Events written before the
 * marker existed carry exactly SUBTHREAD_REPLY_CHARS characters and no flag: they "may" be clipped.
 */
export function subthreadReplyNote(reply: { text: string; truncated?: true; length?: number }, childThreadId: string): string | undefined {
  if (reply.truncated) return `… ${reply.length !== undefined ? `${reply.length - reply.text.length} more characters` : "truncated"} — full result: cafe thread ${childThreadId}`;
  if (reply.text.length === SUBTHREAD_REPLY_CHARS) return `… may be truncated — full result: cafe thread ${childThreadId}`;
  return undefined;
}
export type ThreadEventBody = z.infer<typeof ThreadEvent>;

/**
 * #294: replies and result reports that arrived after their Order was cancelled. The daemon still
 * records a late final reply (the member's work is not thrown away), but nobody is waiting for it
 * any more; views mark these so a cancelled task does not read as answered. Derived, never stored.
 */
export function afterCancelEventIds(
  events: readonly ThreadEnvelope[],
  /** r53: the Thread's latest Order was cancelled at `at` (meta). A page that starts after the cancel
   * does not hold the `order.closed`; a reply on it is still late when it was written after `at`. */
  cancelledLatest?: { orderId: string; at: number },
): Set<string> {
  const cancelled = new Set<string>();
  const late = new Set<string>();
  for (const env of events) {
    const ev = env.event;
    if (ev.type === "order.closed" && ev.status === "cancelled") cancelled.add(env.orderId);
    else if (ev.type === "order.replied" || ev.type === "order.reported" || ev.type === "order.final-accepted") {
      if (cancelled.has(env.orderId) || (cancelledLatest && env.orderId === cancelledLatest.orderId && env.at > cancelledLatest.at)) late.add(env.eventId);
    }
  }
  return late;
}

/** An acceptance decision does not supply displayable text until its reference is resolved. */
export function unresolvedAcceptedReply(event: ThreadEventBody): boolean {
  return event.type === "order.final-accepted" && typeof event.text !== "string";
}

export function orderReplyView(event: ThreadEventBody): Extract<ThreadEventBody, { type: "order.replied" }> | undefined {
  if (event.type === "order.replied") return event.auditOnly || event.awaitingOwner ? undefined : event;
  // #319 v17 §3.B: a stored `order.final-accepted` may name its answer instead of copying it; readers
  // are handed the hydrated event (`Store.hydrate`), so `text` is present wherever this view is kept.
  if (event.type === "order.final-accepted") return { type: "order.replied", agentId: event.agentId, assignmentId: event.assignmentId, final: true, text: event.text ?? "", attachments: event.attachments, ...(event.resultPending ? { resultPending: true as const } : {}) };
  if (event.type !== "order.overridden") return undefined;
  return { type: "order.replied", agentId: event.targetAgentId, text: event.text, final: event.final, source: "operator", attachments: event.attachments };
}

export const ThreadEnvelope = z.object({
  eventId: z.string(),
  threadId: z.string(),
  orderId: z.string(),
  /** Host whose Daemon emitted the event; absent on legacy entries. */
  host: z.string(),
  /** Immutable authenticated source Host ID; absent only on legacy/unverified entries. */
  eventHostId: z.string().min(1).optional(),
  /**
   * Round 86 (#319 Phase 2): the emitter's replication position for this Thread. Assigned once, on
   * the Host that created the event, and carried unchanged by every relay: a receiver applies it at
   * that position, so two Hosts cannot number one Thread independently. Absent on legacy rows.
   */
  originHost: z.string().min(1).optional(),
  originSeq: z.number().int().positive().optional(),
  /** Authenticated caller principal; legacy entries may omit it. */
  actor: EventActor.optional(),
  at: z.number(),
  event: ThreadEvent,
});
export type ThreadEnvelope = z.infer<typeof ThreadEnvelope>;

/** A committed report on this Home. Pending means eligible for replication, not confirmed upstream. */
export const ReportReceipt = z.object({
  threadId: z.string().min(1), orderId: z.string().min(1), eventId: z.string().min(1),
  reported: z.boolean(), sync: z.enum(["local", "pending"]),
});
export type ReportReceipt = z.infer<typeof ReportReceipt>;

/** Bounded failure evidence from the HTTP exact Order result, not a peer event schema. */
export type OrderFailureEvent = Extract<ThreadEnvelope["event"], { type: "order.failed" | "order.declined" }>;
export type OrderFailureEvidence = OrderFailureEvent & Pick<ThreadEnvelope, "eventId" | "at">;
export interface OrderFailurePreview {
  failures?: OrderFailureEvidence[];
  failuresPartial?: true;
}

// #319 v16 §4 (protocol 5): log shipping between a child Host and its Root. Each direction of a link
// is the sender's `events` table in rowid order; the receiver holds the position (`after`/`upTo` are
// sender rowids) and pages from it (`log/page`), then follows commit frames (`log/append`).

/** §4.1: which relevance rule the sender applies on a link, seen from the direction of the log. */
export const LogMode = z.enum(["fromRoot", "fromChildTls", "fromChildPlain"]);
export type LogMode = z.infer<typeof LogMode>;
/** §3.1: one opening of the sender's log; compatible iff the sender's `log_epochs[n].run` is `run`. */
export const LogEpoch = z.object({ n: z.number().int().nonnegative(), run: z.string().min(1) });
export type LogEpoch = z.infer<typeof LogEpoch>;
/** §4.3: one event row of the sender's log; origin and position from its columns, not its JSON. */
export const LogEntry = z.object({
  pos: z.number().int().positive(),
  originHost: z.string(),
  originSeq: z.number().int().positive().nullable(),
  env: z.unknown(),
});
export type LogEntry = { pos: number; originHost: string; originSeq: number | null; env: ThreadEnvelope };
/**
 * §4.5: the history of a Thread that became relevant to the receiver inside the range — its rows before
 * the join (`since`), in the sender's `seq` order; `joinAt` is the joining event's time, which decides
 * whether a receiver's tombstone of the Thread judges these rows (§3.5 rev.7 I3).
 */
export type LogPriorBlock = { threadId: string; joinAt: number; entries: LogEntry[] };
/** §4.4 (rev.8 I-4): `gen` is the receiver's generation of its position record, echoed back. */
export const LogPageParams = z.object({
  mode: LogMode,
  gen: z.number().int().nonnegative(),
  id: z.string().min(1).optional(),
  epoch: LogEpoch.optional(),
  after: z.number().int().nonnegative(),
  priorCursor: z.string().optional(),
  includeOwnOrigin: z.literal(true).optional(),
});
export type LogPageParams = z.infer<typeof LogPageParams>;
/**
 * §4.5 (rev.8): an orphan repair — every row of `threadId` below rowid `before` in the sender's log, in
 * its `seq` order, after `cursor` (the last `seq` of the previous piece).
 */
export const LogPriorParams = z.object({
  mode: LogMode,
  gen: z.number().int().nonnegative(),
  id: z.string().min(1).nullable().optional(),
  epoch: LogEpoch.optional(),
  threadId: z.string().min(1),
  before: z.number().int().nonnegative(),
  cursor: z.string().optional(),
});
export type LogPriorParams = z.infer<typeof LogPriorParams>;
/**
 * §4.5: a piece of a Thread's history (≤ 1 MiB, at least one row unless empty). `none` (rev.9 final
 * MINOR): the sender holds no (more) row of the Thread there; `mismatch`: `id` is not this log.
 */
export type LogPriorResult =
  | { gen: number; threadId: string; entries: LogEntry[]; cursor?: string; done: boolean; none?: true; mismatch?: true }
  | { gen: number; error: "mode_mismatch" };
/**
 * §4.4: a page. `epoch` is absent while the sender has never opened one (rev.7 I1); `mismatch` says the
 * request's identity is not a prefix of this log (the receiver starts again from 0). `upTo` is the last
 * rowid scanned, also with no entries. `{ error: "mode_mismatch" }` (rev.8 M-11) closes the link.
 */
export type LogPageResult =
  | { gen: number; id: string; epoch?: LogEpoch; mismatch?: true; after: number; upTo: number; entries: LogEntry[]; prior?: LogPriorBlock[]; priorCursor?: string; done: boolean }
  | { gen: number; error: "mode_mismatch" };
/**
 * §4.3: the entries of one commit for a live receiver, applied only when `after` is its position and
 * the identity is the one it holds; no entries with `catchup: true` sends it back to paging, and no
 * entries otherwise only moves the position (rev.7 I5).
 */
export const LogAppend = z.object({
  id: z.string().min(1),
  epoch: LogEpoch,
  after: z.number().int().nonnegative().optional(),
  upTo: z.number().int().nonnegative().optional(),
  entries: z.array(LogEntry).optional(),
  prior: z.array(z.object({ threadId: z.string().min(1), joinAt: z.number(), entries: z.array(LogEntry) })).optional(),
  catchup: z.literal(true).optional(),
});
export type LogAppend = { id: string; epoch: LogEpoch; after?: number; upTo?: number; entries?: LogEntry[]; prior?: LogPriorBlock[]; catchup?: true };

export const OrderAssignmentDelivery = z.object({
  assignment: OrderAssignmentReference,
  ownerHostId: z.string().min(1),
  orderCreatedEventId: z.string().min(1),
  assignmentEventId: z.string().min(1),
  predecessors: z.array(ThreadEnvelope.extend({ event: z.union([OrderCreated, OrderReplacement]) })).max(64).optional(),
  creation: ThreadEnvelope.extend({ event: z.union([OrderCreated, OrderReplacement]) }),
  /** The event that names this assignment: `order.assigned`, or a created/routed/replaced event that carries it (v14 L9). */
  assignmentEvent: ThreadEnvelope.extend({ event: z.union([z.object({ type: z.literal("order.assigned"), assignment: OrderAssignmentReference }), OrderCreated, OrderRouted, OrderReplacement]) }),
});
export type OrderAssignmentDelivery = z.infer<typeof OrderAssignmentDelivery>;

/**
 * #319 v18 §3.F (protocol 7): one relay target for a Root-mediated link, by reference. The receiver
 * already holds the creation and assignment rows through the v16 log (`log/append`/`log/page`), so
 * the frame names them and carries only what the log cannot reconstruct: the per-target `body` and
 * `history` when they differ from the canonical Order. Direct links (Root offline) keep the full
 * `order/relay` frame — they have no log and the frame is the only carrier.
 */
export const RelayRefItem = z.object({
  threadId: z.string().min(1),
  orderId: z.string().min(1),
  agentId: z.string().min(1),
  assignmentId: z.string().min(1),
  targetHostId: z.string().min(1),
  deadlineAt: z.number().int().positive().optional(),
  orderCreatedEventId: z.string().min(1),
  assignmentEventId: z.string().min(1),
  ownerHostId: z.string().min(1),
  /** The target's own text, only when it differs from the creation's body (v4-7 #39 variants). */
  body: z.string().optional(),
  /** The target's filtered history, only when it differs from the creation's. */
  history: z.array(z.object({ from: z.string(), agentId: z.string().optional(), role: z.enum(["customer", "barista"]), text: z.string() })).optional(),
});
export type RelayRefItem = z.infer<typeof RelayRefItem>;

/** One `order/relay-ref` frame: the items for one receiving Host, in the order they were dispatched. */
export const RelayRefFrame = z.object({ items: z.array(RelayRefItem).min(1).max(1000) });
export type RelayRefFrame = z.infer<typeof RelayRefFrame>;

type JournalAssignmentT = z.infer<typeof JournalAssignment>;

/**
 * Round 98 (#319 v14 L9): the route an event carries, whichever event carries it — `order.routed`,
 * `order.replaced`, or an `order.created` whose route was known at creation. The one place readers
 * ask, so a new carrier is added here and nowhere else.
 */
export function eventRoute(event: ThreadEventBody): { decision: RoutingDecision; deadlineAt?: number } | undefined {
  if ((event.type === "order.routed" || event.type === "order.replaced" || event.type === "order.created") && event.decision) {
    return { decision: event.decision, ...(event.deadlineAt !== undefined ? { deadlineAt: event.deadlineAt } : {}) };
  }
  return undefined;
}

/** The assignments an event names (`order.assigned`, or a created/routed/replaced event that carries the initial ones). */
export function eventAssignments(event: ThreadEventBody): JournalAssignmentT[] {
  if (event.type === "order.assigned") return [event.assignment];
  if (event.type === "order.created" || event.type === "order.routed" || event.type === "order.replaced") return event.assignments ?? [];
  return [];
}

export const TaskStatus = z.enum(["working", "awaiting_report", "done", "failed", "cancelled", "unknown"]);
export type TaskStatus = z.infer<typeof TaskStatus>;

/** `unanswered` (Round 170, #332): acknowledged, and had not answered when the turn closed `done`; a late answer turns it into `replied`. */
export const TargetState = z.enum(["pending", "acked", "replied", "declined", "failed", "skipped", "overridden", "unanswered"]);
export type TargetState = z.infer<typeof TargetState>;

/**
 * #255: every Agent that took part in a Thread — who asked, who was targeted, who replied or
 * declined. Pure and derived, so the store's participant index and the Web filter agree.
 */
export function threadParticipants(meta: Pick<ThreadMeta, "from" | "replies" | "declines">): string[] {
  const ids = new Set<string>();
  if (meta.from?.id) ids.add(meta.from.id);
  // A target is only a routing candidate; it may never have answered. Participation means the
  // Agent actually replied or declined (the issue's "initiated or replied, including decline").
  for (const reply of meta.replies ?? []) if (reply.agentId) ids.add(reply.agentId);
  for (const decline of meta.declines ?? []) if (decline.agentId) ids.add(decline.agentId);
  return [...ids];
}

/**
 * #255: participants of a whole Thread across every turn. `ThreadMeta.replies`/`declines` describe
 * the latest Order only, so the index is rebuilt from the journal: each turn's asker plus who
 * replied or declined in that turn. Bounded by `caps` so a pathological Thread cannot flood the set.
 */
export function threadParticipantsFromEvents(events: readonly { event: unknown }[], caps = { replies: 500, declines: 500 }): string[] {
  const ids = new Set<string>();
  let replies = 0;
  let declines = 0;
  for (const { event } of events) {
    const ev = event as { type?: string; order?: { from?: { id?: string } }; agentId?: string };
    if (ev.type === "order.created" || ev.type === "order.replaced") {
      const from = ev.order?.from?.id;
      if (from) ids.add(from);
    } else if (ev.type === "order.replied" || ev.type === "order.reported" || ev.type === "order.final-accepted") {
      if (replies++ >= caps.replies) continue;
      if (ev.agentId) ids.add(ev.agentId);
    } else if (ev.type === "order.declined") {
      if (declines++ >= caps.declines) continue;
      if (ev.agentId) ids.add(ev.agentId);
    }
  }
  return [...ids];
}

export const ThreadMeta = z.object({
  threadId: z.string(),
  orderId: z.string(),
  kind: OrderKind,
  /** Message scope (v4-11); absent on Threads older than channels. */
  channel: ChannelName.optional(),
  /** Set when this Thread is a clarification/escalation of another Thread (v4-11). */
  parentThreadId: z.string().optional(),
  parentOrderId: z.string().optional(),
  /** #410: the current turn's task affiliation (see `Order.task`). */
  task: TaskRef.optional(),
  /** Set only after the parent Human Order owner credential was verified. */
  parentOwnerVerified: z.literal(true).optional(),
  /**
   * #244: a clarification's answerability, derived at read time from whether the asker still
   * resolves to a live instance (`awaiting`), an answer is journaled (`accepted`), or neither
   * (`expired`). It is never stored: a member that comes back flips `expired` to `awaiting`.
   * Absent on Threads from a daemon that predates v4-16, which the client reads as today.
   */
  clarification: z.object({
    orderId: z.string(),
    question: z.string(),
    acknowledged: z.boolean().optional(),
    state: z.enum(["awaiting", "accepted", "expired"]).optional(),
    /**
     * #294: why an `expired` clarification cannot be answered. `parent_cancelled` is final (the
     * task it belongs to was cancelled); `asker_offline` (or absent) clears when the asker returns.
     */
    expiredReason: z.enum(["asker_offline", "parent_cancelled", "parent_deleted"]).optional(),
  }).optional(),
  from: Party,
  /** Provenance of the first question; absent on older Threads. */
  origin: OrderOrigin.optional(),
  via: OrderVia.optional(),
  /** Whether origin/via are authenticated actor provenance rather than display claims. */
  provenanceVerified: z.boolean().optional(),
  /** Round 165: the current turn's `Order.personSent` (see `relayUnverified`). */
  personSent: z.literal(true).optional(),
  /**
   * #123: set on a Thread returned by `channel threads --full`; its `replies` carry the latest
   * reply's complete text instead of the list preview. Not persisted and not replicated.
   */
  repliesFull: z.boolean().optional(),
  targets: z.array(z.string()),
  mode: DeliveryMode.optional(),
  status: ThreadStatus,
  summary: z.string(),
  /** Turn (question) the summary shows; the title stays on the first question. */
  summaryTurn: z.number().int().default(1),
  createdAt: z.number(),
  /** First answer or progress note of the latest Order. */
  firstReplyAt: z.number().optional(),
  closedAt: z.number().optional(),
  file: z.string(),
  /** Number of Orders (first + Follow-ups). */
  turns: z.number().int().default(1),
  /** When the latest Order (turn) was created. */
  turnStartedAt: z.number().optional(),
  /** Files on every turn (first seen first, deduplicated), so list views can show "2 attachments". */
  attachments: z.array(Attachment).optional(),
  /** Routing Decision of the latest Order. */
  reason: z.string().optional(),
  router: z.enum(["explicit", "followup", "llm", "rules"]).optional(),
  /** Walkthrough P3-2: the address the latest Order was sent to (`to:`), so a list names who was asked even when nobody got it. */
  to: z.string().optional(),
  /** Round 120 (#331): the delivered decision was cut down from what the model asked for. */
  routingDowngraded: z.literal(true).optional(),
  /**
   * Round 120 (#304): the latest final reply declared that its result is still to come
   * (`resultPending` on `order.replied`). A matching `order.reported` clears it.
   */
  resultPending: z.literal(true).optional(),
  /** Round 193: Orders that were replaced before anybody started them; see `shownTurns`. */
  editedTurns: z.number().int().positive().optional(),
  lastActivityAt: z.number().optional(),
  /**
   * #261: when the Thread's *content* last changed (created, delivered, acked, replied, declined,
   * closed, reported). `lastActivityAt` moves on any event including a heartbeat; the observer
   * digest uses this one, so a working Order that only renews its lease does not re-enter every
   * digest. Absent on Threads written before this field existed (it falls back to lastActivityAt).
   */
  contentActivityAt: z.number().optional(),
  /**
   * Final replies of the latest Order (text truncated), for list views. `late`: recorded after this
   * turn closed (Round 96), so not one of the turn's responders.
   */
  replies: z.array(z.object({ agentId: z.string(), address: z.string().optional(), text: z.string(), at: z.number(), source: z.enum(["agent", "operator"]).optional(), late: z.boolean().optional() })).default([]),
  /** Declines of the latest Order. */
  declines: z.array(z.object({ agentId: z.string(), address: z.string().optional(), reason: z.string(), at: z.number(), unavailable: z.boolean().optional(), started: z.boolean().optional() })).default([]),
  /** #212: this list view clipped at least one reply text (open the Thread for the full answer). */
  repliesTruncated: z.boolean().optional(),
  /** #212: replies beyond the few this list view keeps. */
  repliesOmitted: z.number().int().nonnegative().optional(),
  /** Derived in Thread detail: visible child Orders of this turn that still need work. */
  pendingChildren: z.number().int().nonnegative().optional(),
  /**
   * #397: derived on read by the Home that holds this Thread: linked clarifications this Home can
   * answer now. Attention, not work: it never changes `taskStatus`. A lower bound on a partial view.
   */
  openQuestions: z.number().int().positive().optional(),
  /** #410: derived on read: this Thread's task was stopped, and how far the stop got. */
  taskStop: z.lazy(() => TaskStopView).optional(),
  /** #176: linked child Threads of this Thread (any turn), from a complete view. Lets a person see
   * whether a front door delegated work or finished it alone. Undefined when the view is partial. */
  delegatedChildren: z.number().int().nonnegative().optional(),
  /** #176: when this Order went to a team front door, whether that front door delegated work
   * ("delegated") or finished alone ("self"). Absent for non-front-door Threads or a partial view. */
  delegationTarget: z.enum(["self", "delegated"]).optional(),
  /**
   * v4-20 (#154 step 2), derived on read, never stored: this Host holds a copy of an open Order another
   * Host owns, and that Host has not been heard from for a long time (`waiting`) or a person set the
   * copy aside here (`set_aside`). Readers do not count it as in progress. The owner's own events
   * always win: a newer event makes the copy live again.
   */
  mirror: z.object({
    owner: z.string(),
    state: z.enum(["waiting", "set_aside"]),
    /** Last news from the owner about this Order (the copy's last activity). */
    since: z.number(),
    forgotten: z.boolean().optional(),
    setAsideAt: z.number().optional(),
  }).optional(),
  /** v4-20: the Host that owns the latest Order (a follow-up may come from another Host than `from`). */
  orderHost: z.string().optional(),
  /** Latest parent Order with a persisted result report; used to project task state. */
  reportedOrderId: z.string().optional(),
  /**
   * #292: the latest result report (`order.reported`), kept apart from `replies` (progress and
   * answers): a front door's real conclusion is the report, not its last interim reply. `orderId`
   * names the Order it reports on; list views clip `text` and set `truncated` with the full `length`.
   */
  finalReport: z.object({
    orderId: z.string(),
    agentId: z.string(),
    address: z.string().optional(),
    text: z.string(),
    at: z.number(),
    truncated: z.boolean().optional(),
    length: z.number().optional(),
    /** #294: the report arrived after its Order was cancelled; it is kept but not the conclusion. */
    afterCancel: z.boolean().optional(),
  }).optional(),
  /** #237: when the latest Order's last final reply was written; a reply after all child work counts as a report. */
  finalReplyAt: z.number().optional(),
  /**
   * Round 97: child Thread IDs whose `subthread.closed` this turn recorded, in event order, and the
   * ones recorded before the latest final reply. They decide "answered after the child work" by
   * event order, which the millisecond cannot (`taskReported`). Absent on old rows. Bounded.
   */
  closedChildren: z.array(z.string()).optional(),
  finalReplyChildren: z.array(z.string()).optional(),
  /** Derived task lifecycle, kept separate from this Thread's Order status. */
  taskStatus: TaskStatus.optional(),
  /** True when the parent projection could not query all relevant Hosts. */
  childrenPartial: z.boolean().optional(),
  /** Per-target state of the latest Order (v4-11); absent on old rows.
   *  r56: `address` is recorded when the target is first set, so a member later removed from the
   *  roster (gone from the registry) still reads by name, not as an id fragment. */
  targetStates: z.array(z.object({ agentId: z.string(), state: TargetState, address: z.string().optional(), /** Round 194: when it began (its latest `order.started`); absent while it waits. */ startedAt: z.number().optional() })).optional(),
  /** r57: addresses recorded in earlier turns of this Thread (targets, repliers, decliners), kept when
   *  a new turn resets the per-turn lists, so a member removed later still reads by name. Bounded. */
  earlierAddresses: z.array(z.object({ agentId: z.string(), address: z.string() })).optional(),
  /** Historical answer shown when this exact latest follow-up failed before delivery. */
  followupOutcome: z.object({
    orderId: z.string(),
    answer: z.object({
      orderId: z.string(), turn: z.number().int().positive(), agentId: z.string(),
      address: z.string().optional(), source: z.enum(["agent", "operator"]).optional(), text: z.string(), truncated: z.boolean(),
    }),
  }).optional(),
});
export type ThreadMeta = z.infer<typeof ThreadMeta>;

const working = (t: { state: TargetState; startedAt?: number }) => t.state === "acked" && t.startedAt !== undefined;

/** Round 194: somebody works on the latest Order, or has answered it. A candidate that gave up does not count. */
export function hasStarted(meta: Pick<ThreadMeta, "targetStates">): boolean {
  return (meta.targetStates ?? []).some((t) => working(t) || t.state === "replied" || t.state === "overridden");
}

/**
 * Round 194: the latest Order waits in its member's queue and starts by itself. The one rule, for every
 * runtime. Only an Order for one member: a fan-out or a Notice ends after a short window, started or not.
 */
export function isQueued(meta: Pick<ThreadMeta, "status" | "kind" | "mode" | "targetStates">): boolean {
  return isOpenStatus(meta.status) && meta.kind !== "notice" && meta.mode === "unicast" &&
    !!meta.targetStates?.some((t) => t.state === "acked") && !hasStarted(meta);
}

/** Round 194: when work on the latest Order began (the one at work now, else whoever answered). */
export function workStartedAt(meta: Pick<ThreadMeta, "targetStates">): number | undefined {
  const at = (meta.targetStates ?? []).filter((t) => t.startedAt !== undefined && t.state !== "declined" && t.state !== "failed").map((t) => t.startedAt!);
  return at.length ? Math.min(...at) : undefined;
}

/** Round 194: the turns a reader sees; a request that was edited before it started is one, not two. */
export function shownTurns(meta: Pick<ThreadMeta, "turns" | "editedTurns">): number {
  return meta.turns - (meta.editedTurns ?? 0);
}

/** A committed answer can be visible before the Thread's turn counter catches up. */
export function clarificationProgress(t: Pick<ThreadMeta, "clarification"> & Partial<Pick<ThreadMeta, "turns">>): "awaiting" | "accepted" | "expired" | undefined {
  const q = t.clarification;
  if (!q) return undefined;
  if (q.state === "accepted" || (t.turns ?? 1) > 1) return "accepted";
  return q.state ?? "awaiting";
}

/**
 * v4-31 (#301): how a roster's `.cafe` file differs from the running team (the last `cafe team sync`).
 * Computed by the daemon that runs the team; a `matches` drift has empty lists.
 */
export interface RosterDrift {
  state: "matches" | "differs" | "missing" | "unreadable";
  /** #411: `missing` because the roster directory itself is gone (not only its `.cafe` file). */
  dirGone?: true;
  error?: string;
  onlyInFile: string[];
  onlyRunning: string[];
  changed: Array<{ member: string; fields: Array<{ field: string; running?: string; file?: string }> }>;
  team?: Array<{ field: string; running?: string; file?: string }>;
}

/** v4-31: one line per difference, narrowings first, in words a person can act on. */
export function rosterDriftLines(drift: RosterDrift): string[] {
  if (drift.state === "matches") return [];
  if (drift.state === "missing") return [drift.dirGone ? "the roster directory no longer exists" : "the .cafe file is missing"];
  if (drift.state === "unreadable") return [`the .cafe file cannot be read: ${drift.error ?? "unknown error"}`];
  const field = (f: { field: string; running?: string; file?: string }) =>
    f.field === "description" || (f.running === undefined && f.file === undefined) ? `${f.field} changed in the file` : `${f.field} ${f.running ?? "(none)"} → ${f.file ?? "(none)"} in the file`;
  const narrowing = (c: RosterDrift["changed"][number]) => c.fields.some((f) => f.field === "access" && f.file === "read-only") ? 0 : 1;
  return [
    ...(drift.team ?? []).map((f) => f.field === "other settings" ? "other settings changed in the file" : `team ${field(f)}`),
    ...drift.onlyRunning.map((name) => `${name}: running, not in the file (sync would stop it)`),
    ...[...drift.changed].sort((a, b) => narrowing(a) - narrowing(b)).map((c) => `${c.member}: ${c.fields.map(field).join("; ")}`),
    ...drift.onlyInFile.map((name) => `${name}: only in the file (sync adds it)`),
  ];
}

/** v4-31: the one-line form for a log line or a doctor check. */
export function rosterDriftSummary(drift: RosterDrift): string {
  return rosterDriftLines(drift).join("; ");
}

/**
 * v4-30: what an operational decline means for the next step, for text read by people and models.
 * Empty for a topic decline or when the decliner did not say. Round 161: `false` is the one strong claim
 * (nothing was done); `true` only says it may have acted.
 */
export function declineStartedNote(d: { unavailable?: boolean; started?: boolean }): string {
  if (!d.unavailable) return "";
  if (d.started === false) return " (nothing was done: send it again or to someone else)";
  if (d.started === true) return " (it may have made changes before it stopped: review the thread before sending it again)";
  return "";
}

/** r57: at most this many earlier-turn addresses are kept on a Thread. */
export const MAX_EARLIER_ADDRESSES = 32;

/**
 * r56: every Agent address a Thread recorded (target states, replies, declines, a follow-up's answer,
 * r57: and earlier turns), by Agent ID. Display code falls back to it when the Agent is no longer in the registry.
 */
export function recordedAddresses(meta: Pick<ThreadMeta, "replies" | "declines"> & Partial<Pick<ThreadMeta, "targetStates" | "followupOutcome" | "earlierAddresses">>): Map<string, string> {
  const out = new Map<string, string>();
  const put = (id: string | undefined, address: string | undefined) => { if (id && address && !out.has(id)) out.set(id, address); };
  for (const s of meta.targetStates ?? []) put(s.agentId, s.address);
  for (const r of meta.replies ?? []) put(r.agentId, r.address);
  for (const d of meta.declines ?? []) put(d.agentId, d.address);
  if (meta.followupOutcome) put(meta.followupOutcome.answer.agentId, meta.followupOutcome.answer.address);
  for (const e of meta.earlierAddresses ?? []) put(e.agentId, e.address);
  return out;
}

/**
 * #451: the one rule for naming an agent on a Thread: its live address when it is online, else the
 * address the Thread recorded for it (`recordedAddresses`), else nothing. The recorded map is built
 * once per lookup function, on first need.
 */
export function addressOn(
  meta: Parameters<typeof recordedAddresses>[0],
  live: (agentId: string) => string | undefined,
): (agentId: string) => string | undefined {
  let recorded: Map<string, string> | undefined;
  return (agentId) => live(agentId) ?? (recorded ??= recordedAddresses(meta)).get(agentId);
}

/** Round 97: at most this many closed children are remembered per turn. */
export const MAX_CLOSED_CHILDREN = 64;

/**
 * #237/#120: a front door can report by writing the whole result as its final reply *after* the child
 * work finished. An explicit `order.reported` still counts too. A partial child view is never "reported".
 * Round 97: when the parent Thread recorded the child's `subthread.closed`, the order of events decides
 * (the front door often answers in the close's millisecond). Without that record (a child on another
 * Host, an old row) the time decides, a tie counting as reported.
 */
function taskReported(parent: ThreadMeta, linked: ThreadMeta[], partial: boolean): boolean {
  if (parent.reportedOrderId === parent.orderId) return true;
  if (parent.resultPending || partial || parent.finalReplyAt === undefined || linked.length === 0) return false;
  return linked.every((c) => {
    if (c.closedAt === undefined) return false;
    if (parent.finalReplyChildren?.includes(c.threadId)) return true;
    if (parent.closedChildren?.includes(c.threadId)) return false;
    return c.closedAt <= parent.finalReplyAt!;
  });
}

/** Derive whole-task status from one parent Order and its authenticated linked children. */
export function projectTaskStatus(parent: ThreadMeta, children: ThreadMeta[], partial = false): TaskStatus | undefined {
  const linked = children.filter((child) => child.parentThreadId === parent.threadId && child.parentOrderId === parent.orderId && (!child.clarification || child.turns > 1));
  if (!linked.length) return parent.resultPending && parent.status === "done" ? "awaiting_report" : undefined;
  const terminal = parent.status === "failed" || parent.status === "cancelled";
  const openChild = linked.some((child) => (!terminal || !child.clarification) && isOpenStatus(child.status));
  if (openChild) return "working";
  if (terminal && linked.some((child) => child.clarification)) return parent.status === "failed" ? "failed" : "cancelled";
  if (partial) return "unknown";
  if (parent.status === "failed" || parent.status === "cancelled") return parent.status;
  if (parent.status !== "done") return "working";
  if (taskReported(parent, linked, partial)) return "done";
  // Round 120 (#304): the producer itself said this run has no result yet. That is an explicit
  // declaration, never inferred from wording, and it reads as waiting rather than finished.
  if (parent.resultPending) return "awaiting_report";
  // v4-22 rev.3 (r49): any asker waits for the report, a person or an Agent. Human-only made sense
  // while a report could only reach a person; since v4-22 it reaches an Agent too.
  const agentCreatedWork = linked.some((child) => child.origin === "agent" || !child.from.id.startsWith("cli:"));
  return agentCreatedWork ? "awaiting_report" : "done";
}

/**
 * Thread-scoped task status (#219/#220). Open linked work from any turn keeps the Thread
 * `working`; the latest turn decides `awaiting_report` versus `done`. A historical Order uses
 * `projectTaskStatus` instead, so its result never inherits a later turn.
 */
export function projectThreadTaskStatus(parent: ThreadMeta, children: ThreadMeta[], partial = false): TaskStatus | undefined {
  const linked = children.filter((child) => child.parentThreadId === parent.threadId && (!child.clarification || child.turns > 1));
  const open = linked.some((child) => isOpenStatus(child.status));
  if (open) return "working";
  if (parent.status === "failed" || parent.status === "cancelled") return parent.status;
  if (partial) return "unknown";
  if (!linked.length) return parent.resultPending && parent.status === "done" ? "awaiting_report" : undefined;
  if (parent.status !== "done") return "working";
  // `finalReplyAt` belongs to the LATEST turn, so the timestamp rule only considers that turn's
  // children. A completed follow-up with no child work of its own closes the Thread projection;
  // an unanswered follow-up keeps the earlier unreported work visible.
  const latestTurn = linked.filter((child) => child.parentOrderId === parent.orderId);
  if (taskReported(parent, latestTurn, partial)) return "done";
  // Round 120 (#304): the producer declared that this run has no result yet.
  if (parent.resultPending) return "awaiting_report";
  // v4-22 rev.3: the same for any asker (see projectTaskStatus).
  const isAgentCreatedWork = (child: ThreadMeta) => child.origin === "agent" || !child.from.id.startsWith("cli:");
  const latestAgentCreatedWork = latestTurn.some(isAgentCreatedWork);
  const earlierUnreportedWork = parent.finalReplyAt === undefined && linked.some((child) => child.parentOrderId !== parent.orderId && isAgentCreatedWork(child));
  return latestAgentCreatedWork || earlierUnreportedWork ? "awaiting_report" : "done";
}

const HeadlessDialogCancellation = z.object({
  team: z.string(), member: z.string(), at: z.number(), count: z.number().int().positive(), launchId: z.string(),
});
export type HeadlessDialogCancellation = z.infer<typeof HeadlessDialogCancellation>;

/** This describes the supervisor's response, not the outcome of an Order. */
export function headlessDialogCancellationText(who: string, count: number): string {
  return `${who}: answered ${count} ${count === 1 ? "dialog" : "dialogs"} as cancelled; nobody can answer here`;
}

/** A channel digest for an observer (v4-11): one summary, not an Order. */
export const ChannelDigest = z.object({
  /** `<host>:<seq>` (v4-13); a number is accepted for an older publisher. */
  digestId: z.union([z.string(), z.number().int()]),
  channel: ChannelName,
  since: z.number(),
  threads: z.array(
    z.object({
      threadId: z.string(),
      orderId: z.string().optional(),
      status: z.string(),
      from: z.object({ id: z.string(), address: z.string(), host: z.string() }),
      summary: z.string(),
      targets: z.array(z.string()).default([]),
      replies: z.number().int().default(0),
      declined: z.number().int().default(0),
      closedAt: z.number().optional(),
      parentThreadId: z.string().optional(),
      /** A newly observed child closure on this exact parent Order (#388). */
      lastChildClosed: z.object({
        childThreadId: z.string(), childOrderId: z.string(), status: z.enum(["done", "failed", "cancelled"]), eventId: z.string(), at: z.number(),
      }).optional(),
      /** The structured reply is useful context but should not be re-quoted as new activity. */
      lastReplyIsContext: z.literal(true).optional(),
      /** #123: the latest reply, so an observer can tell a real answer from a silent close. */
      lastReplier: z.string().optional(),
      lastReplierAddress: z.string().optional(),
      lastReplyAt: z.number().optional(),
      lastReplyEventId: z.string().optional(),
      lastReplySource: z.literal("operator").optional(),
      /**
       * A preview: a reply over 400 chars keeps its first 120 and last 280 chars joined by " … "
       * (v4-26; before, the first 200). `lastReplyTruncated` marks a preview, `lastReplyLength` the whole.
       */
      lastReplyText: z.string().optional(),
      lastReplyTruncated: z.boolean().optional(),
      lastReplyLength: z.number().int().optional(),
    }),
  ),
  omitted: z.number().int().default(0),
  /**
   * #132: the Threads the visible 20-thread cap cut from this batch, so an observer can go straight
   * to them (`cafe thread <id>`) instead of only knowing how many it missed.
   */
  omittedThreadIds: z.array(z.string()).optional(),
  /** Terminal failures past the visible 20-thread cap, within the bounded query window. */
  omittedFailures: z.array(z.object({
    threadId: z.string(),
    orderId: z.string(),
    status: z.literal("failed"),
    summary: z.string(),
    closedAt: z.number(),
  })).optional(),
  partial: z.boolean().optional(),
  /**
   * v4-25: Agents in this channel waiting at a dialog right now, read from the Registry when the
   * digest is built. Independent of the Thread cursor (#261): a dialog is not Thread content.
   */
  waiting: z.array(WaitingFor.extend({ agentId: z.string(), address: z.string() })).optional(),
  headlessDialogCancellations: z.array(HeadlessDialogCancellation).max(20).optional(),
});
export type ChannelDigest = z.infer<typeof ChannelDigest>;

/** Render the same evidence references in each observer runtime. */
export function digestThreadLine(thread: ChannelDigest["threads"][number], readCommand: string, address?: string): string {
  const showReply = !thread.lastReplyIsContext;
  const source = `thread ${thread.threadId}${thread.orderId ? `; order ${thread.orderId}` : ""}${showReply && thread.lastReplyEventId ? `; reply ${thread.lastReplyEventId}` : ""}`;
  const child = thread.lastChildClosed;
  const change = child ? `\n    child ${child.childThreadId} (order ${child.childOrderId}): ${child.status}` : "";
  const line = `- ${thread.status} ${thread.summary.slice(0, 120)} (${thread.replies} replies, ${thread.declined} declined)${thread.closedAt ? " closed" : ""} [${source}]${change}`;
  if (!showReply || !thread.lastReplier) return line;
  const who = thread.lastReplierAddress ?? address ?? thread.lastReplier;
  const author = thread.lastReplySource === "operator" ? `operator override for ${who}` : `last from ${who}`;
  const time = thread.lastReplyAt ? ` at ${new Date(thread.lastReplyAt).toISOString()}` : "";
  const omission = thread.lastReplyLength ? `${thread.lastReplyLength} chars; the middle is not shown` : "preview may be incomplete";
  const evidence = !thread.orderId ? `${readCommand} reads the current Order; a follow-up may have replaced the Order shown`
    : thread.lastReplyTruncated ? `read it with ${readCommand}` : undefined;
  return `${line}\n    ${author}${time}: ${thread.lastReplyText ?? ""}${evidence ? ` (${thread.lastReplyTruncated ? `${omission} — ` : ""}${evidence})` : ""}`;
}

// ---------------------------------------------------------------------------
// Wire frames (codex app-server style: id+method requests, id-only responses,
// method-only notifications; no "jsonrpc" field).
// ---------------------------------------------------------------------------

export type Request<M extends string = string, P = unknown> = { id: number | string; method: M; params: P };
export type Notification<M extends string = string, P = unknown> = { method: M; params: P };
export type Response<R = unknown> =
  | { id: number | string; result: R }
  /** #391: `issues` optionally carries structured validation detail (ignored by older readers). */
  | { id: number | string; error: { code: string; message: string; issues?: unknown } };
export type Frame = Request | Notification | Response;

/** `peer`: another Daemon connecting directly while the Root is offline (ADR-0004). */
export const ClientKind = z.enum(["agent", "daemon", "ui", "peer"]);
export type ClientKind = z.infer<typeof ClientKind>;

export const InitializeParams = z.object({
  protocolVersion: z.number().int(),
  kind: ClientKind,
  token: z.string().optional(),
  /** For kind=agent: when refused for its protocol, this client loads the new code by itself. */
  replacesItself: z.boolean().optional(),
  /** For kind=daemon: the connecting Daemon's host and reachable URL. */
  host: z.string().optional(),
  /** The machine's permanent ID, authenticated by the TLS peer certificate. */
  hostId: z.string().optional(),
  /** Version of the Host certificate identity protocol; a Host hello without 1 is refused (`host_auth_required`). */
  hostAuthVersion: z.number().int().optional(),
  /** The Root identity a child has pinned locally for this network. */
  rootHostId: z.string().optional(),
  /** Display name and aliases of the connecting Daemon (rename does not change `host`). */
  displayName: z.string().optional(),
  aliases: z.array(z.string()).optional(),
  legacyAliases: z.array(z.string()).optional(),
  url: z.string().optional(),
  registryVersion: z.number().int().optional(),
  /** cafe release of the connecting side, for mismatch messages and the Network view. */
  cafeVersion: z.string().optional(),
});
export type InitializeParams = z.infer<typeof InitializeParams>;

const NotBlank = z.string().refine((value) => !!value.trim(), "must not be blank");

/** What a caller may send to create an Order, over HTTP and agent RPC alike: an unknown field is refused. */
export const CreateOrderParams = z.strictObject({
  /** Blank text is refused where the Order is created (`empty_body`), with a next step. */
  body: z.string(),
  kind: OrderKind.default("order"),
  /** Message scope (v4-11). Explicit wins for a fresh Order; follow-ups/sub-Threads inherit. A leading `#`, as lists print it, is dropped. */
  channel: z.string().transform(channelWithoutHash).pipe(ChannelName).optional(),
  /** any (default): first final answer wins; all: wait for every target or the deadline. */
  collect: z.enum(["any", "all"]).optional(),
  to: NotBlank.optional(),
  parentOrderId: NotBlank.optional(),
  /** The Thread holding the parent Order (v4-11); used when it is no longer in the daemon's memory. */
  parentThreadId: NotBlank.optional(),
  /**
   * Explicit escalation (v4-11): requires parentOrderId and creates a sub-Thread whose target is
   * the parent Order's sender. Without this flag, parentOrderId keeps its provenance meaning.
   */
  escalate: z.boolean().optional(),
  /**
   * #410: the Order the asking Agent is working on, so an independent ask joins that task. Used only
   * for task affiliation (never routing, depth or context), and only when the authenticated Agent
   * was delivered that Order.
   */
  taskProvenance: z.strictObject({ threadId: z.string().min(1), orderId: z.string().min(1) }).optional(),
  /** Follow-up: continue this Thread (default targets: Baristas that replied in it). */
  threadId: NotBlank.optional(),
  deadlineMs: z.number().int().min(1).max(2_147_483_647).optional(),
  /** Customer identity for callers that are not registered Agents (CLI, web). */
  as: z.string().optional(),
  /** `agent` when an Agent relays the person's request; defaults to `human`. */
  origin: OrderOrigin.optional(),
  via: OrderVia.extend({ address: NotBlank }).strict().optional(),
  /** Already-uploaded files to attach (ids from POST /api/artifacts on the same daemon). */
  attachments: z.array(Attachment.strict()).optional(),
  /** Ask every eligible Barista, bypassing routing (only when the customer explicitly wants it). */
  broadcast: z.boolean().optional(),
  /** Follow-up only: replace this exact still-open Order after owner authorization. */
  replaceOrderId: z.string().min(1).optional(),
  /** Round 193, with `replaceOrderId`: only while its member has not started it (`order_started` otherwise). */
  replaceQueuedOnly: z.boolean().optional(),
  /**
   * Customer-side dedupe key (a platform event id for connectors). A repeated
   * request inside the Daemon's short window returns the first Order/Thread
   * instead of creating a new Thread. Optional: callers without it guarantee
   * idempotency themselves.
   */
  idempotencyKey: z.string().min(1).max(256).optional(),
});
export type CreateOrderParams = z.infer<typeof CreateOrderParams>;

export const RegistryDelta = z.object({
  version: z.number().int(),
  upsert: z.array(AgentRecord).default([]),
  remove: z.array(z.string()).default([]),
});
export type RegistryDelta = z.infer<typeof RegistryDelta>;

/** #410: a managed session that asks before every start and wake (daemon feature and tool feature). */
export const ORDER_START_FEATURE = "order-start";

/** #410: one start or wake a managed session asks for. */
export const TaskGrant = z.object({ grantId: z.string().min(1).max(64), threadId: z.string().min(1), orderId: z.string().min(1) });
export type TaskGrant = z.infer<typeof TaskGrant>;

/**
 * #410: what a stop of a whole task has achieved. `stopped`: nothing of it is open and nothing can be
 * running; `stopping`: still being confirmed; `unconfirmed`: Cafe cannot confirm it from here, see
 * `reasons` (plain language).
 */
export const TaskStopReason = z.object({
  code: z.enum(["finishing", "disconnected", "not_reconnected", "cancelling", "elsewhere", "outside", "partial"]),
  /** The Agent's address, for the per-Agent reasons. */
  who: z.string().optional(),
  /** The Host, for `elsewhere`. */
  host: z.string().optional(),
  count: z.number().int().nonnegative().optional(),
});
export type TaskStopReason = z.infer<typeof TaskStopReason>;

export const TaskStopView = z.object({
  threadId: z.string(),
  orderId: z.string(),
  requestedAt: z.number(),
  state: z.enum(["stopping", "stopped", "unconfirmed"]),
  reasons: z.array(TaskStopReason),
});
export type TaskStopView = z.infer<typeof TaskStopView>;

/** #410: another Home's answer to `task/stop-forward`: its own part, and the other Homes it saw work on. */
export const TaskStopReport = z.object({
  state: z.enum(["stopping", "stopped", "unconfirmed"]),
  reasons: z.array(TaskStopReason),
  hosts: z.array(z.string()).max(64),
});
export type TaskStopReport = z.infer<typeof TaskStopReport>;

/** #410: one stop reason in plain English (the CLI; the Web has its own zh/en copy). */
export function taskStopReasonText(r: TaskStopReason): string {
  switch (r.code) {
    case "finishing": return `${r.who} is still finishing ${r.count === 1 ? "a run" : `${r.count} runs`} of this task`;
    case "disconnected": return `${r.who} disconnected while working on this task`;
    case "not_reconnected": return `${r.who} has not reconnected since Cafe restarted`;
    case "cancelling": return `${r.count} Order${r.count === 1 ? " is" : "s are"} still being cancelled`;
    case "elsewhere": return `work on Host ${r.host} cannot be confirmed from here`;
    case "outside": return `${r.who} cannot confirm it stopped (an older Cafe extension or another kind of agent)`;
    case "partial": return "the task is larger than Cafe checks at once";
  }
}

/**
 * Method catalogue. Direction: A = agent, D = daemon (local), R = root, U = web UI.
 *
 * A→D  initialize, agent/register, agent/status, order/create, order/ack,
 *      order/heartbeat, order/reply, order/decline, order/cancel, agents/list,
 *      agent/session/get, agent/session/set
 * D→A  order/deliver (notification), thread/event (notification, to Customers)
 * D→R  initialize(kind=daemon), registry/upsert, registry/remove, order/relay,
 *      thread/event, route/decide
 * R→D  registry/snapshot, registry/delta, order/relay, thread/event, root/moved
 * D→U  snapshot (HTTP), thread/event, registry/delta, daemons/changed
 */
export const Methods = {
  initialize: "initialize",
  agentRegister: "agent/register",
  agentStatus: "agent/status",
  agentsList: "agents/list",
  /** #276: a client's liveness check after a quiet spell; any answer proves the link. */
  ping: "cafe/ping",
  agentSessionGet: "agent/session/get",
  agentSessionSet: "agent/session/set",
  /** Root → owning Daemon: change an Agent's display name (Address stays stable). */
  agentRename: "agent/rename",
  /** Child → Root: this Host's display name / aliases changed. */
  hostIdentity: "host/identity",
  hostReady: "host/ready",
  hostBindings: "host/bindings",
  orderCreate: "order/create",
  orderDeliver: "order/deliver",
  /** D→A: an Order you were working on was cancelled by its Customer. */
  orderCancelled: "order/cancelled",
  orderAck: "order/ack",
  orderReceive: "order/receive",
  assignmentStatus: "order/assignment-status",
  orderHeartbeat: "order/heartbeat",
  /** Round 194: this Agent begins the Order now (`order.started`). Refused once the Order ended. `order/start` below is about the task's right to a model run. */
  orderBegin: "order/begin",
  orderReply: "order/reply",
  /** Round 120: declare that an accepted Order has no result yet. Separate from reply so an older
   * daemon refuses the method instead of silently closing it as a finished answer. */
  orderDefer: "order/defer",
  orderDecline: "order/decline",
  orderCancel: "order/cancel",
  orderCancelExact: "order/cancel-exact",
  /**
   * #410 (feature `order-start`): A→D before a managed session injects an Order or wakes for a Cafe
   * event. `{grantId, threadId, orderId}` → `{granted, reason?}`; refused once the task is stopped.
   */
  orderStart: "order/start",
  /** #410: A→D, the runs holding these grants settled (or never started). `{grantIds}`. */
  orderSettled: "order/settled",
  /** #410: A→D after (re)registering, the session's unsettled grants. `{grants}` → `{stopped}` grant IDs. */
  taskGrants: "task/grants",
  /** #410: stop a whole task. `{threadId, orderId}` → TaskStopView (one stop per task; a repeat reads it back). */
  taskStop: "task/stop",
  /** #410: D→A, abort runs holding these grants and start nothing more of this task. */
  taskStopped: "task/stopped",
  /**
   * #410 Host ↔ Host: the task's Home tells another Home to stop the task's work there.
   * `{task, requestedAt, operationId, to?, origin?}` → TaskStopReport. Relayed by the Root (`to`), which
   * sets `origin` to the sending child; accepted only when the origin is `task.host`.
   */
  taskStopForward: "task/stop-forward",
  /**
   * #401 Host ↔ Host: the creator Home deleted these Orders; refuse new linked work under them.
   * `{threadId, orderIds, to?, origin?}` → `{}`. Same relay and origin rule as `task/stop-forward`.
   */
  orderWithdrawn: "order/withdrawn",
  orderReport: "order/report",
  orderResult: "order/result",
  orderResumeResults: "order/resume-results",
  orderRelay: "order/relay",
  /** Host ↔ Host (protocol 7, #319 v18 §3.F): Root-mediated relay by reference, batched per Host. */
  orderRelayRef: "order/relay-ref",
  threadEvent: "thread/event",
  /**
   * Host ↔ Host (protocol 4, #319 v14 §3.C′): batched events `{events}`. Protocol 5 (#319 v16 §3.2,
   * §4.11): live-only events only (heartbeats; a direct link's best-effort push) — stored events
   * travel the log (`log/append`, `log/page`).
   */
  threadEvents: "thread/events",
  /** Host ↔ Host (protocol 5, #319 v16 §4.4): the receiver asks the sender for one page of its log. */
  logPage: "log/page",
  /** Host ↔ Host (protocol 5, #319 v16 §4.3): one commit's entries of the sender's log, to a live receiver. */
  logAppend: "log/append",
  /** Host ↔ Host (protocol 5, #319 v16 §4.5): the receiver fetches an orphan Thread's history. */
  logPrior: "log/prior",
  /** Child → Root: batch task-state projection for one visible list page. */
  threadTaskStatuses: "thread/task-statuses",
  registrySnapshot: "registry/snapshot",
  registrySync: "registry/sync",
  registryDelta: "registry/delta",
  registryUpsert: "registry/upsert",
  registryRemove: "registry/remove",
  routeDecide: "route/decide",
  /** Root→Daemon: latest routing hints (not versioned; replaces the previous set). */
  hintsUpdate: "hints/update",
  rootMoved: "root/moved",
  /** Daemon → Web: a previously local-only daemon now has a Root address. */
  rootExpected: "root/expected",
  /** Daemon → Web: the hub refused this machine, or stopped refusing it (`{ refusal? }`). */
  rootRefusal: "root/refusal",
  daemonsChanged: "daemons/changed",
  /** v4-11: a daemon publishes a full team roster (revision-guarded) to the Root / children. */
  teamUpsert: "team/upsert",
  teamRemove: "team/remove",
  /** v4-13: Daemon→Agent, a changed roster (not an Order; never triggers a turn). */
  teamRoster: "team/roster",
  /** v4-11: a channel digest for an observer (not an Order). */
  channelDigest: "channel/digest",
  /** Root→children: a Host was forgotten (v4-8); drop its address, link and pins. */
  hostForgotten: "cafe/hostForgotten",
} as const;

export function isRequest(f: Frame): f is Request {
  return "method" in f && "id" in f;
}
export function isNotification(f: Frame): f is Notification {
  return "method" in f && !("id" in f);
}
export function isResponse(f: Frame): f is Response {
  return !("method" in f) && "id" in f;
}

/** Format an Address: `name#n@host`. */
export function formatAddress(name: string, n: number, host: string): string {
  return `${name}#${n}@${host}`;
}

const ADDRESS = new RegExp(`^(${ADDRESS_LABEL_SOURCE})(?:#(\\d+))?(?:@(${ADDRESS_LABEL_SOURCE}))?$`);

/** Parse an Address; `n` is undefined for group addresses (`name@host`). Host may be omitted (`name`). */
export function parseAddress(addr: string): { name: string; n?: number; host?: string } | undefined {
  const m = ADDRESS.exec(addr.trim());
  if (!m) return undefined;
  return { name: m[1]!, n: m[2] ? Number(m[2]) : undefined, host: m[3] };
}
