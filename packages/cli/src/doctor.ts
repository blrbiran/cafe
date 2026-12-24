import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { spawnSync } from "node:child_process";
import { CafeFileError, loadIdentity, tuiAccessNotice } from "@cafe/protocol/cafe-file";
import { protocolAdvice } from "@cafe/protocol/protocol-advice";
import { isLoopbackAddr } from "@cafe/protocol/urls";
import { hubLink, PROTOCOL_VERSION, rosterDriftSummary, type RosterDrift } from "@cafe/protocol";
import { cafeHome, foreignDaemonStep, homeId, loadConfig, stoppedMarker, unknownConfigKeys, usesHub } from "../../daemon/src/config.ts";
import { describeFetchError } from "../../daemon/src/net-errors.ts";
import { parseSavedRootAddress, ROOT_ADDRESS_REQUIREMENT } from "../../daemon/src/net/addresses.ts";
import { codexHookState } from "./codex-hook.ts";
import { defaultExtensionPath } from "../../daemon/src/paths.ts";
import { configKeysCheck, rootCheck, routerCheck } from "../../daemon/src/health.ts";
import { CLOSED_HISTORY, type RefusalSummary } from "../../daemon/src/replication-refusals.ts";
import type { ClosedHistoryStatus } from "../../daemon/src/closed-history.ts";
import type { LeftoverProcess } from "@cafe/protocol/views";
import { leftoverText } from "./leftover.ts";
import { drainAdvice, updateCheck } from "./update-line.ts";
import { describePiInstall, extensionFreshness, freshnessAdvice, loadsExtension, ompExtensionState, piExtensionState, toolProblemNote, type OmpExtensionState, type PiExtensionState } from "./extension.ts";
import { claudeCommandState } from "./commands.ts";
import { agentHostProblems, hostRunner, type Runner } from "./agent-hosts.ts";
import { HUB_OPTION_ADVICE } from "./init.ts";
import { quoteShellArg } from "@cafe/protocol/shell";
import { copyOfSyncedRoot, discoverTeamRoster, rosterDriftNext, teamRestoreNotes, unboundRosterDetail, unboundRosterMatcher, unboundRosterNext, type SyncedRoster } from "./team-roster.ts";

/**
 * #106: cafe dials the Root directly and ignores the system proxy (node fetch and ws do not read
 * http_proxy). When the Root is unreachable and a proxy is configured, say so: otherwise the person
 * concludes the address is fine (the browser works) and looks elsewhere.
 */
export function proxyHint(env: Record<string, string | undefined> = process.env, rootReachable = false): string | undefined {
  if (rootReachable) return undefined;
  const names = ["http_proxy", "https_proxy", "all_proxy", "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY"];
  const set = names.filter((k) => !!env[k]);
  if (!set.length) return undefined;
  return `cafe does not use a system proxy (${set.join(", ")} is set), so it dials the Root directly; if the Root is only reachable through the proxy, cafe cannot connect`;
}
/**
 * Round 169: events other machines sent that this daemon refused are history this Home does not
 * have. The daemon keeps them across restarts (`replication.refusals` in /api/health) until the same
 * event is stored after all; nothing to say when there are none.
 */
export function replicationCheck(replication: { refusals?: RefusalSummary; closedHistory?: ClosedHistoryStatus } | undefined): DoctorCheck | undefined {
  const refusals = replication?.refusals;
  const history = replication?.closedHistory;
  if (!refusals?.count && !history?.count) return undefined;
  const detail: string[] = [];
  if (refusals?.count) {
    const latest = refusals.recent.at(-1);
    const codes = Object.entries(refusals.byCode).map(([code, n]) => `${code} ${n}`).join(", ");
    const order = latest?.orderId ? ` for Order ${latest.orderId}` : "";
    const what = latest ? `; latest: ${latest.type ?? "an event"}${latest.from ? ` from ${latest.from}` : ""}${order}: ${latest.message}` : "";
    detail.push(`${refusals.count} ${refusals.count === 1 ? "event from another machine was" : "events from other machines were"} refused, so this Home is missing that history (${codes})${what}`);
  }
  if (history?.count) {
    const latest = history.recent.at(-1);
    const what = latest ? ` (${latest.orderId} in Thread ${latest.threadId}: ${latest.reason})` : "";
    detail.push(`could not verify the history of ${history.count} closed ${history.count === 1 ? "Order" : "Orders"}${what}`);
  }
  return {
    name: "replication",
    level: "warn",
    detail: detail.join(". "),
    next: history?.count || refusals?.byCode[CLOSED_HISTORY]
      ? "send cafe doctor --json to the cafe developers to check the named Order's history"
      : "run the same cafe version on every machine and restart their daemons; if this stays, send cafe doctor --json to the cafe developers",
  };
}

export interface DoctorCheck {
  name: string;
  level: "ok" | "warn" | "fail";
  detail: string;
  next?: string;
  /** An optional runtime that is not installed (`ok`, but not usable). */
  missing?: true;
}

export interface DoctorOptions {
  base: string;
  home: string;
  cwd: string;
  token?: string;
  userHome?: string;
  source?: string;
  fetchImpl?: typeof fetch;
  /** The Home the daemon at `base` must belong to. Unset for an explicit CAFE_DAEMON target (#382). */
  verifyHome?: string;
  /** Round 160: how host CLIs (codex) are run for the agent-host checks; defaults to `hostRunner(userHome)`. */
  run?: Runner;
  env?: Record<string, string | undefined>;
}

export async function runDoctor(opts: DoctorOptions): Promise<{ ok: boolean; checks: DoctorCheck[] }> {
  const checks: DoctorCheck[] = [];
  const get = opts.fetchImpl ?? fetch;
  const headers: Record<string, string> = opts.token ? { authorization: `Bearer ${opts.token}` } : {};
  let daemonInfo: any;
  let drain: ReturnType<typeof drainAdvice>;
  try {
    const res = await get(`${opts.base}/api/health`, { signal: AbortSignal.timeout(1500), headers });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    daemonInfo = await res.json();
    // #382: doctor talks to the daemon with its own fetch, so it needs the same ownership answer:
    // a daemon that belongs to another CAFE_HOME (or cannot say which) must not supply the rest.
    if (opts.verifyHome && daemonInfo?.homeId !== homeId(opts.verifyHome)) {
      checks.push({
        name: "daemon",
        level: "fail",
        detail: `the daemon at ${opts.base} belongs to another CAFE_HOME, not ${opts.verifyHome}`,
        next: foreignDaemonStep(opts.verifyHome),
      });
      return { ok: false, checks };
    }
    drain = drainAdvice(daemonInfo);
    checks.push({ name: "daemon", level: drain ? "warn" : "ok", detail: `${daemonInfo.host}${daemonInfo.isRoot ? " (root)" : ""} at ${opts.base}${daemonInfo.version ? `, cafe ${daemonInfo.version}` : ""}${drain ? ` — ${drain.detail}` : ""}`, ...(drain ? { next: drain.next } : {}) });
    // Round 94 (#319 v10 B1), Round 169: a Daemon of another protocol cannot work with this CLI at all;
    // say so and how to upgrade. One protocol per network: there is no feature list to compare.
    const mismatch = protocolAdvice(daemonInfo, isLoopbackAddr(opts.base));
    if (mismatch) {
      checks.push({ name: "protocol", level: "fail", detail: `protocol_mismatch: ${mismatch.message}`, next: mismatch.next });
    } else {
      checks.push({ name: "protocol", level: "ok", detail: `protocol ${PROTOCOL_VERSION}, the same as this CLI` });
    }
    const replication = replicationCheck(daemonInfo.replication);
    if (replication) checks.push(replication);
    const update = updateCheck(daemonInfo.update);
    if (update) checks.push(update);
  } catch (err) {
    // Round 166: a daemon this Home's person stopped is a state they chose, not a fault; one that is
    // simply not running is said plainly ("fetch failed" read like a crash).
    const local = !!opts.verifyHome && isLoopbackAddr(opts.base);
    const why = describeFetchError(err, opts.base);
    checks.push(
      local && why.code === "ECONNREFUSED" && existsSync(stoppedMarker(opts.verifyHome!))
        ? { name: "daemon", level: "warn", detail: "stopped (someone ran cafe daemon stop): agents do not answer and questions are not sent until it starts", next: "cafe daemon start" }
        : local && why.code === "ECONNREFUSED"
          ? { name: "daemon", level: "fail", detail: `not running (nothing listens on ${opts.base})`, next: "cafe daemon start" }
          : { name: "daemon", level: "fail", detail: `not reachable at ${opts.base}: ${why.error}`, next: "cafe daemon start" },
    );
  }

  // v4-31 (#301) / r58 (#302): this Host's running teams, for the identity check (a worktree's copy of
  // a roster is read at its root) and the team roster checks below.
  const rosters: Array<SyncedRoster & { team: string }> = daemonInfo
    ? await get(`${opts.base}/api/team-rosters`, { signal: AbortSignal.timeout(1500), headers })
      .then((r) => (r.ok ? r.json() : []))
      .then((x: unknown) => (Array.isArray(x) ? x : []))
      .catch(() => [])
    : [];
  let identityRosterDir: string | undefined;
  try {
    const ignored: string[] = [];
    let id = loadIdentity(opts.cwd, { onIgnoredTuiAccess: (member) => ignored.push(member) });
    let copyNote = "";
    if (id.file && id.document.team) {
      const root = copyOfSyncedRoot({ rosterDir: dirname(id.file), team: { name: id.document.team.name, channel: id.document.team.channel } }, rosters);
      if (root) {
        copyNote = `; ${id.file} is a copy (for example a git worktree), so the team roster at ${root.rosterDir} is checked`;
        ignored.length = 0;
        id = loadIdentity(root.rosterDir, { onIgnoredTuiAccess: (member) => ignored.push(member) });
      }
    }
    if (id.file && id.document.team) {
      const team = id.document.team;
      const count = team.members.length;
      const detail = `${id.file} (team ${team.name}, ${count} ${count === 1 ? "member" : "members"})${copyNote}`;
      identityRosterDir = dirname(id.file);
      checks.push({ name: "identity", level: ignored.length ? "warn" : "ok", detail: ignored.length ? `${detail}: ${tuiAccessNotice(ignored)}` : detail,
        next: `cafe team status --dir ${quoteShellArg(identityRosterDir)}` });
    } else if (id.file) checks.push({ name: "identity", level: "ok", detail: `${id.file} (${id.cafe.name}, ${id.cafe.role})` });
    // Asking without a .cafe is a normal way to use cafe (the multi-machine guide's laptop does it).
    else checks.push({ name: "identity", level: "ok", detail: `${opts.cwd} has no .cafe, so this session asks as an anonymous customer (optional: cafe init gives this directory a name)`, next: "cafe init" });
  } catch (err) {
    let roster = discoverTeamRoster(opts.cwd);
    const root = roster.rosterDir ? copyOfSyncedRoot({ rosterDir: roster.rosterDir, team: roster.team }, rosters) : undefined;
    if (root) roster = discoverTeamRoster(root.rosterDir);
    if (roster.rosterDir && roster.team) {
      identityRosterDir = roster.rosterDir;
      const file = join(roster.rosterDir, ".cafe");
      const fallback = roster.skipped.length ? `; ignored unreadable local roster(s): ${roster.skipped.join(" | ")}` : "";
      checks.push({
        name: "identity",
        level: "warn",
        detail: `${file} (team ${roster.team.name}, ${roster.team.members.length} members)${fallback}`,
        next: `cafe team status --dir ${quoteShellArg(roster.rosterDir)}`,
      });
    } else {
      const detail = roster.skipped.length ? roster.skipped.join("\n") : err instanceof CafeFileError ? err.detail : (err as Error).message;
      checks.push({ name: "identity", level: "fail", detail, next: "fix the reported .cafe in place, then run cafe doctor again" });
    }
  }

  const agents: unknown = daemonInfo
    ? await get(`${opts.base}/api/agents`, { signal: AbortSignal.timeout(1500), headers })
      .then((r) => (r.ok ? r.json() : []))
      .catch(() => [])
    : [];
  const registry: any[] = Array.isArray(agents) ? agents : [];
  // The runtimes this Host uses, never a warning when unused (Round 164): its registered Agents (TUI members
  // included) and its supervised Baristas, which stay listed when they fail, e.g. because codex is gone.
  const supervised: unknown = daemonInfo
    ? await get(`${opts.base}/api/baristas`, { signal: AbortSignal.timeout(1500), headers })
      .then((r) => (r.ok ? r.json() : []))
      .catch(() => [])
    : [];
  const runtimesHere = new Set([
    ...registry.filter((a) => a.host === daemonInfo?.host).map((a) => String(a.agent ?? "")),
    ...(Array.isArray(supervised) ? supervised.map((w: { agent?: unknown }) => String(w.agent ?? "")) : []),
  ]);
  const userHome = opts.userHome ?? homedir();
  const source = opts.source ?? defaultExtensionPath();
  checks.push(piExtensionCheck(piExtensionState(userHome, source), terminalMembers(rosters, "pi")));
  // omp creates ~/.omp/natives the first time anything runs it (this check included); only a real
  // omp session makes ~/.omp/agent. An unused omp is not asked at all: no process, no row.
  const ompNeeded = terminalMembers(rosters, "omp");
  const ompUsed = existsSync(join(userHome, ".omp", "agent")) || runtimesHere.has("omp") || ompNeeded.length > 0;
  const ompCheck = ompUsed ? ompExtensionCheck(ompExtensionState(source), ompNeeded) : undefined;
  if (ompCheck) checks.push(ompCheck);
  // #222: a terminal started before the current extension file behaves like the old build. The
  // status line already reports build time; the doctor must also flag a running member that is
  // older than the file, so "my member runs an old playbook" has a visible cause and a next step.
  if (daemonInfo) {
    const fresh = extensionFreshness(source);
    const baristas = registry.filter(loadsExtension);
    // #222/#268: the process start only; a missing one is "unknown", never registeredAt (a reconnect moves it).
    const advice = freshnessAdvice(fresh, baristas.map((a: { mode?: string; processStartedAt?: number }) => ({ mode: a.mode, startedAt: a.processStartedAt ?? undefined })));
    if (advice) checks.push({ name: "freshness", level: "warn", detail: advice, next: "restart that terminal, or leave it to the daemon respawn" });
    // #284: a member whose cafe tools failed the extension's load-time self-check cannot ask, reply
    // or report; never let it pass as an ordinary idle member.
    const tools = toolProblemCheck(registry);
    if (tools) checks.push(tools);
    // A loopback URL can be an explicit SSH forward; only interpret local paths for a verified Home.
    if (registry.length && opts.verifyHome && isLoopbackAddr(opts.base)) {
      const dirs = rosters.map((roster) => roster.rosterDir);
      if (identityRosterDir) dirs.push(identityRosterDir);
      const unbound = unboundRosterMatcher(dirs, daemonInfo.host)?.(registry);
      if (unbound?.length) checks.push({
        name: "team sessions", level: "warn",
        detail: `${unboundRosterDetail} ${unbound.map(({ address, cwd }) => `${address} (${cwd})`).join(", ")}`,
        next: unboundRosterNext,
      });
    }
    // v4-31 (#301): a running team whose .cafe file differs (often a git checkout) is said here, not
    // discovered at the next restart.
    checks.push(...teamRosterChecks(rosters));
    // #553: not a fault, but the answer to "what still holds that port?" after an agent has stopped.
    const leftover = await get(`${opts.base}/api/leftovers`, { signal: AbortSignal.timeout(1500), headers })
      .then(async (r) => (r.ok ? ((await r.json()) as { leftover?: LeftoverProcess[] } | undefined)?.leftover ?? [] : undefined))
      .catch(() => undefined);
    if (!leftover) checks.push({ name: "left running", level: "ok", detail: "could not check whether stopped background agents left programs running" });
    else if (leftover.length) checks.push({ name: "left running", level: "ok", detail: `started by background agents that have stopped since: ${leftover.map(leftoverText).join("; ")}` });
  }

  // Native Barista runtimes (optional unless you use --agent codex / claude).
  for (const [bin, flag] of [
    ["codex", "--agent codex"],
    ["claude", "--agent claude"],
  ] as const) {
    checks.push(runtimeVersionCheck(bin, flag, spawnSync(bin, ["--version"], { encoding: "utf8", timeout: 3000 }), runtimesHere.has(bin)));
  }
  // Answered `--version`: an optional runtime that is absent is `ok` too, so the level alone does not say it.
  const installed = (bin: string) => checks.some((c) => c.name === bin && c.level === "ok" && !c.missing);
  // Round 162: whether Codex sessions join cafe by themselves (optional), and whether the hook still runs.
  if (installed("codex")) {
    const hook = codexHookState(opts.home ?? cafeHome(), opts.env ?? process.env);
    checks.push({ name: "codex-join", level: hook.state === "broken" ? "warn" : "ok", detail: hook.detail, ...(hook.state === "installed" ? {} : { next: "cafe codex install" }) });
  }

  const skillLinks = [join(userHome, ".claude/skills/cafe"), join(userHome, ".agents/skills/cafe")].filter((p) => existsSync(p));
  // Walkthrough P2-5: the skill lets the Claude Code / Codex sessions a person opens ask through cafe;
  // headless Baristas answer without it. Missing is optional, like the pi extension.
  checks.push(
    skillLinks.length
      ? { name: "skill", level: "ok", detail: skillLinks.join(", ") }
      : { name: "skill", level: "ok", detail: "the cafe skill is not installed (optional: lets the Claude Code / Codex sessions you open ask through cafe)", next: "cafe skill install" },
  );
  // Round 160: agents use cafe through the CLI; the retired MCP registration and a missing Codex rule need `cafe skill install`.
  const env = opts.env ?? process.env;
  for (const problem of agentHostProblems({ userHome, env, run: opts.run ?? hostRunner(userHome, env) })) {
    checks.push({ name: problem.name, level: "warn", detail: problem.detail, next: "cafe skill install" });
  }

  const command = claudeCommandState(userHome);
  if (command.state === "ours") checks.push({ name: "command", level: "ok", detail: `/cafe (${command.path})` });
  else if (command.state === "foreign") {
    checks.push({ name: "command", level: "warn", detail: `/cafe at ${command.path} is not managed by cafe`, next: "cafe commands install --agent claude --force" });
  } else {
    checks.push({ name: "command", level: "ok", detail: "/cafe is not installed (optional; /cafe-barista comes from the Claude plugin)", next: "cafe commands install --agent claude" });
  }

  const cfg = loadConfig(opts.home);
  // A running daemon reports these itself.
  if (!daemonInfo) checks.push(...configKeysCheck(unknownConfigKeys(opts.home)));
  if (daemonInfo) {
    checks.push(routerCheck({ configured: cfg.router.model, loading: daemonInfo.routerLoading === true, runningName: daemonInfo.router, runningModel: daemonInfo.model, lastError: daemonInfo.error }));
  } else {
    checks.push(cfg.router.model
      ? { name: "router", level: "ok", detail: `llm (${cfg.router.model} configured; daemon not running)` }
      : routerCheck({ loading: false, runningName: "rules" }));
  }

  const configuredRoot = !daemonInfo && cfg.root ? parseSavedRootAddress(cfg.root) : undefined;
  if (daemonInfo) {
    const verifiedLocal = !!opts.verifyHome && isLoopbackAddr(opts.base);
    // #384: use the same explicit expectation as the Web. The absence of a configured address
    // cannot tell a standalone daemon from one that has lost a previously discovered hub.
    const local = verifiedLocal && !usesHub(cfg)
      ? cfg.mode === "root" ? "run `cafe daemon restart` to apply the saved hub mode" : HUB_OPTION_ADVICE
      : undefined;
    checks.push(rootCheck(hubLink(daemonInfo), { ...(local ? { local } : {}), ...(verifiedLocal && cfg.root ? { offline: "cafe root test" } : {}), configError: daemonInfo.rootConfigError }));
  } else if (cfg.mode === "root") {
    checks.push({ name: "root", level: "ok", detail: "configured as the hub; daemon not running" });
  } else if (!usesHub(cfg)) {
    // Round 166: nothing to check on a machine that uses no hub; "unknown" was jargon on a first run.
    checks.push({ name: "root", level: "ok", detail: "this machine only (no hub set)" });
  } else if (cfg.root && !configuredRoot) {
    checks.push(rootCheck(hubLink({ rootExpected: true }), { configError: ROOT_ADDRESS_REQUIREMENT }));
  } else if (cfg.security.mode !== "plaintext" || !configuredRoot) {
    // TLS invariant (v4-6 §10.3): the CLI never dials the Root in plaintext with the token.
    checks.push({ name: "root", level: "warn", detail: `${cfg.root ?? "the hub"}: cannot check the hub while the daemon is not running (it holds the encrypted link)`, next: "cafe daemon start" });
  } else {
    try {
      const res = await get(`http://${configuredRoot}/api/health`, { signal: AbortSignal.timeout(1500), headers });
      if (!res.ok) {
        throw new Error(
          res.status === 401
            ? cfg.token
              ? "unauthorized (token mismatch; compare `cafe config get token` on both hosts)"
              : "unauthorized (no token configured; run `cafe connect <root> --token <token>`)"
            : `HTTP ${res.status}`,
        );
      }
      const info: any = await res.json();
      checks.push({ name: "root", level: "ok", detail: `${cfg.root} online${info.version ? ` (cafe ${info.version})` : ""}` });
    } catch (err) {
      const msg = (err as Error).message;
      const next = msg.startsWith("unauthorized") && cfg.token ? "cafe config get token" : msg.startsWith("unauthorized") ? `cafe connect ${cfg.root} --token <token>` : `cafe root set ${cfg.root}`;
      checks.push({ name: "root", level: "fail", detail: `${cfg.root}: ${msg}`, next });
      // #106: a proxy-only path is a common reason a correct address still times out; say so.
      const proxy = proxyHint(process.env, false);
      if (proxy) checks.push({ name: "proxy", level: "warn", detail: proxy });
    }
  }

  // Transport and supervised-Barista state live in the daemon (v4-6 §10.3 #81A, #82): show its view.
  if (daemonInfo) {
    try {
      const res = await get(`${opts.base}/api/doctor`, { signal: AbortSignal.timeout(1500), headers });
      if (res.ok) {
        const remote = ((await res.json()) as { checks?: DoctorCheck[] }).checks ?? [];
        // #262: forward daemon checks, not a whitelist. Keep the more severe one when a name
        // exists on both sides: the daemon can see pending config and stale Web builds.
        const severity = { ok: 0, warn: 1, fail: 2 } as const;
        const at = new Map(checks.map((c, i) => [c.name, i]));
        for (const c of remote) {
          // Older daemon doctors report "hub offline" even when the daemon is standalone.
          // The live health check above is the source for this one line.
          if (c.name === "root") continue;
          const i = at.get(c.name);
          if (i === undefined) {
            checks.push(c);
            at.set(c.name, checks.length - 1);
            continue;
          }
          const local = checks[i]!;
          if (local.level !== "fail" && severity[c.level] > severity[local.level]) checks[i] = c;
        }
      }
    } catch {
      // Best effort: the daemon did not answer /api/doctor, so there is nothing more to add.
    }
  }

  // Other checks can recommend a restart for unrelated problems; defer that until the handover ends.
  if (drain?.handover) {
    for (const check of checks) {
      if (check.next?.includes("cafe daemon restart")) check.next = `after the update finishes, recheck with cafe doctor`;
    }
  }
  return { ok: checks.every((c) => c.level !== "fail"), checks };
}

/** A matching file is not a healthy team if startup stopped before restoring its workers. */
export function teamRosterChecks(rosters: Array<Pick<SyncedRoster, "rosterDir" | "team" | "stopped" | "desired" | "held" | "restoreFailures" | "syncRecovery"> & { wanted?: string[]; file?: RosterDrift }>): DoctorCheck[] {
  return rosters.flatMap((r): DoctorCheck[] => {
    const restore: DoctorCheck[] = teamRestoreNotes(r).map((note) => ({ name: "team restore", level: "warn", ...note }));
    const file = r.file;
    if (!file || (!r.wanted?.length && !r.desired && file.state === "matches")) return restore;
    // Keep independent drift and hold warnings, but don't also mark a blocked team green.
    if (file.state === "matches") {
      const stopped = r.stopped?.length ? `; stopped by you: ${r.stopped.join(", ")}` : "";
      if (restore.length && !r.held?.length) {
        restore[0]!.detail += stopped;
        return restore;
      }
      return [{
        name: "team roster", level: r.held?.length ? "warn" : "ok",
        detail: `${r.team ?? r.rosterDir}: the .cafe file matches the running team${stopped}${r.held?.length ? `; held after a safety stop: ${r.held.join(", ")}` : ""}`,
        ...(r.held?.length ? { next: `cafe team sync --dir ${quoteShellArg(r.rosterDir)}` } : r.stopped?.length ? { next: `cafe team start --dir ${quoteShellArg(r.rosterDir)} ${r.stopped.map(quoteShellArg).join(" ")}` } : {}),
      }, ...restore];
    }
    return [{
      name: "team roster", level: "warn",
      detail: `${r.team ?? r.rosterDir}: ${file.state === "differs" ? `the .cafe file differs from the running team (${rosterDriftSummary(file)})` : rosterDriftSummary(file)}${file.dirGone ? ` (${r.rosterDir})` : "; a daemon restart keeps the running team"}`,
      next: rosterDriftNext(r.rosterDir, file, r.team),
    }, ...restore];
  });
}

/**
 * Walkthrough P2-5: the daemon hands its headless pi/omp Baristas the extension itself (`-e`), so the
 * installed one only matters for sessions a person opens in a terminal. Missing is optional (`ok`),
 * unless a running team has terminal (`mode: tui`) members on that runtime: they cannot join without it.
 */
const OPTIONAL_EXTENSION = "optional: lets pi sessions you open in a terminal join cafe";

/** `team/member` for every terminal member of this Host's running teams that runs `runtime`. */
export function terminalMembers(rosters: Array<Pick<SyncedRoster, "team" | "rosterDir" | "agent" | "members">>, runtime: "pi" | "omp"): string[] {
  return rosters.flatMap((r) => r.members.filter((m) => {
    const agent = m.agent ?? r.agent ?? "pi";
    const runs = agent === "codex" || agent === "claude" ? agent : m.bin === "omp" || agent === "omp" ? "omp" : "pi";
    return m.mode === "tui" && runs === runtime;
  }).map((m) => `${r.team ?? r.rosterDir}/${m.name}`));
}

const neededBy = (members: string[]) => `; the terminal member${members.length === 1 ? "" : "s"} ${members.slice(0, 4).join(", ")}${members.length > 4 ? ", …" : ""} cannot join without it`;

/**
 * #314: pi loads cafe from `extensions[]` and/or `packages[]`; say which. #313: an install still
 * naming the old entry file (src/index.ts) is a warning with the command that migrates it.
 * `needed`: terminal members that run pi (see `terminalMembers`).
 */
export function piExtensionCheck(pi: PiExtensionState, needed: string[] = []): DoctorCheck {
  // Round 171 (code review I1): pi loads another installation's cafe; this daemon refuses those sessions.
  if (pi.otherEntry) return { name: "extension", level: "warn", detail: `pi sessions load another installation's cafe extension (${pi.otherEntry}), which this daemon refuses`, next: "cafe extension install --agent pi" };
  if (pi.installed && !pi.legacyEntry) return { name: "extension", level: "ok", detail: `pi: installed via ${pi.via.join(" and ")} in ${pi.settingsPath}` };
  if (pi.installed || pi.legacyEntry) return { name: "extension", level: "warn", detail: `pi: ${describePiInstall(pi)} (${pi.settingsPath})`, next: "cafe extension install --agent pi" };
  if (needed.length) return { name: "extension", level: "warn", detail: `the cafe extension for pi is not installed${neededBy(needed)}`, next: "cafe extension install --agent pi" };
  return { name: "extension", level: "ok", detail: `the cafe extension for pi is not installed (${OPTIONAL_EXTENSION})`, next: "cafe extension install --agent pi" };
}

/** The same rule for omp; asked only where omp is used, so an unused omp gets no row (Round 166). */
export function ompExtensionCheck(omp: OmpExtensionState, needed: string[] = []): DoctorCheck | undefined {
  if (!omp.available || omp.installed) return undefined;
  if (needed.length) return { name: "omp", level: "warn", detail: `the cafe extension for omp is not installed (${omp.detail})${neededBy(needed)}`, next: "cafe extension install --agent omp" };
  return { name: "omp", level: "ok", detail: `the cafe extension for omp is not installed (${OPTIONAL_EXTENSION.replace("pi sessions", "omp sessions")})`, next: "cafe extension install --agent omp" };
}

/** #284: one warning naming every online Agent whose cafe tools failed the load-time self-check. */
export function toolProblemCheck(agents: Array<{ status?: string; toolProblem?: string; address?: string; name?: string }>): DoctorCheck | undefined {
  const broken = agents.filter((a) => a.toolProblem && a.status !== "offline");
  if (!broken.length) return undefined;
  return {
    name: "tools",
    level: "warn",
    detail: broken.map((a) => `${a.address ?? a.name}: ${toolProblemNote(a.toolProblem!)}`).join("; "),
    next: "cafe extension install, then restart those members (cafe team sync for supervised ones)",
  };
}

/**
 * #267: the closing line must agree with the details. `ok` only means "no failures"; a warn is
 * still something to look at, so "all checks passed" is printed only when every check is ok.
 */
export function doctorSummary(checks: Array<{ level: string }>): string {
  const fails = checks.filter((c) => c.level === "fail").length;
  const warns = checks.filter((c) => c.level === "warn").length;
  const n = (k: number, word: string) => `${k} ${word}${k === 1 ? "" : "s"}`;
  if (fails) return warns ? `${n(fails, "failure")}, ${n(warns, "warning")}` : n(fails, "failure");
  return warns ? `${n(warns, "warning")}, no failures` : "all checks passed";
}

/**
 * One native runtime's doctor line. r48: under heavy load `claude --version` took longer than 3 s and
 * doctor said "claude not on PATH" — a wrong diagnosis. Only ENOENT means missing. `used`: this Host runs
 * an Agent on it, so a missing binary breaks it; otherwise a missing one is optional (Round 164).
 */
export function runtimeVersionCheck(bin: string, flag: string, r: { error?: Error; status: number | null; stdout?: string | null; stderr?: string | null }, used = true): DoctorCheck & { level: "ok" | "warn" } {
  const code = (r.error as NodeJS.ErrnoException | undefined)?.code;
  if (code === "ENOENT" && !used) return { name: bin, level: "ok", detail: `${bin} is not installed (optional: only for ${flag})`, next: `install ${bin} and sign in`, missing: true };
  if (code === "ENOENT") return { name: bin, level: "warn", detail: `${bin} not on PATH (an Agent here runs ${flag})`, next: `install ${bin} and sign in` };
  if (code === "ETIMEDOUT") return { name: bin, level: "warn", detail: `${bin} --version did not answer within 3 s (the machine may be busy)`, next: "run cafe doctor again" };
  if (r.error || r.status !== 0) return { name: bin, level: "warn", detail: `${bin} --version failed (${r.error?.message ?? `exit ${r.status}`})`, next: `run ${bin} --version to see why` };
  const line = (r.stdout || r.stderr || "").trim().split("\n")[0] ?? "";
  return { name: bin, level: "ok", detail: line.slice(0, 120) };
}
