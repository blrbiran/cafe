import { existsSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, resolve, sep } from "node:path";
import { Command } from "commander";
import { isOrchestratorDuty, waitingText, memberAccess, renderTeamPlaybook, type AgentRecord } from "@cafe/protocol";
import { defaultExtensionPath } from "../../../daemon/src/paths.ts";
import { existingDirectory } from "../../../daemon/src/path-errors.ts";
import { cafeFileIsGitTracked } from "../init.ts";
import { CafeFileError, readTeamRoster, tuiAccessNotice } from "@cafe/protocol/cafe-file";
import { threadOutcome } from "../team-status.ts";
import { copyOfSyncedRoot, defaultAccessNotice, discoverTeamRoster, memberAccessNote, rosterDriftBlock, skippedTeamRosterWarning, syncedRosterAt, teamRestoreNotes, teamRosterNotFound, unboundRosterDetail, unboundRosterMatcher, unboundRosterNext, type LocalTeamRoster, type SyncedRoster } from "../team-roster.ts";
import { extensionFreshness, memberFreshnessNote, toolProblemNote, ompExtensionState, piExtensionState } from "../extension.ts";
import { quoteShellArg, shellWord } from "@cafe/protocol/shell";
import { CliError, PlainCliError, splitNext } from "../errors.ts";
import { usageError } from "../usage.ts";
import { leftoverLines, readLeftover } from "../leftover.ts";

import type { SupervisedWorker } from "@cafe/protocol/views";
import { api, ensureDaemon, isLocalDaemon, jsonOut, localOperatorKey, out, requireProtocol, time, workerStartupText } from "../context.ts";

/** Round 92 (#319 v9 E2): the `team` commands, registered by main.ts in their original order. */
export function registerTeam(program: Command): void {

const rosterAt = (dir: string, teamDir?: string) => {
  const rosterDir = resolve(teamDir ?? dir);
  if (!existsSync(join(rosterDir, ".cafe"))) throw new PlainCliError("no_roster", `no team roster at ${join(rosterDir, ".cafe")}\nnext: name the directory that holds the team's .cafe`);
  const ignored: string[] = [];
  const { team } = readTeamRoster(rosterDir, { onIgnoredTuiAccess: (member) => ignored.push(member) });
  return { rosterDir, team, ignored };
};
const rosterAtFromCwd = (dir: string) => {
  const found = discoverTeamRoster(dir);
  if (!found.rosterDir || !found.team) throw teamRosterNotFound(dir, found.skipped, found.validationError, found.identity);
  const warning = skippedTeamRosterWarning(found.rosterDir, found.skipped);
  if (warning) console.error(warning);
  return { rosterDir: found.rosterDir, team: found.team, ignored: found.ignored };
};
/** v4-31: this Host's running teams, best effort (a stopped daemon gives none). */
const fetchSyncedRosters = () => api<SyncedRoster[]>("/api/team-rosters").then((r) => (Array.isArray(r) ? r : [])).catch(() => [] as SyncedRoster[]);
/**
 * v4-31 (#302): find the roster for a team command. An explicit --dir is used as given. Otherwise the
 * nearest .cafe upward, unless it is a copy of a running team's roster (a git worktree inside it): then
 * `read` uses the running roster with a note; the others refuse with both --dir choices. The synced
 * (running) team is returned too; only `change` and `sync` need a file they can read.
 *
 * #551: the first of `args` may name a team this Host synced, from any directory; `names` is the rest.
 */
async function locateRoster(o: { dir?: string; teamDir?: string }, purpose: Purpose, args: readonly string[] = []): Promise<LocatedRoster & { names: string[] }> {
  const synced = await fetchSyncedRosters();
  const current = (() => { try { return rosterHere(o, purpose, synced); } catch (error) { return error as Error; } })();
  const [first, ...rest] = args;
  // A member's name wins over a team's: `cafe team stop dev1` means this roster's dev1. A sync takes no member.
  const isMember = purpose !== "sync" && !(current instanceof Error) && [...(current.running?.members ?? []), ...current.team.members].some((member) => member.name === first);
  if (first !== undefined && !isMember) {
    const named = o.teamDir ?? o.dir ? [] : synced.filter((roster) => roster.team === first);
    // Another clone's file of the same name is not the running team.
    if (!(current instanceof Error) && current.team.name === first && (current.running || !named.length)) return { ...current, names: rest };
    if (named.length > 1) throw new PlainCliError("ambiguous_team", `team ${first} matches several rosters\nnext: name one with ${named.map((roster) => `--dir ${quoteShellArg(roster.rosterDir)}`).join(" or ")}`);
    if (named[0]) {
      console.error(`note: using team ${first} (roster ${named[0].rosterDir})`);
      return { ...rosterIn(named[0].rosterDir, purpose, synced), names: rest };
    }
  }
  if (current instanceof Error) {
    // #555: the person named something; "no roster in this directory" alone does not answer that.
    if (first === undefined || o.teamDir || o.dir || (current as CliError).code !== "no_roster") throw current;
    const known = synced.map((roster) => roster.team).join(", ");
    throw new PlainCliError("not_found", `no team ${first} was synced on this machine${purpose === "sync" ? "" : `, and there is no team roster here with a member ${first}`}${known ? `; known teams: ${known}` : ""}\nnext: cafe team status --all, or name the roster with --dir <roster directory>`);
  }
  return { ...current, names: [...args] };
}
type Purpose = "read" | "change" | "sync" | "stop";
type LocatedRoster = { rosterDir: string; team: LocalTeamRoster; ignored: string[]; running?: SyncedRoster };
/** The roster of a given directory. A stop needs only the running team, so it never reads the file. */
function rosterIn(dir: string, purpose: Purpose, synced: readonly SyncedRoster[]): LocatedRoster {
  const running = syncedRosterAt(dir, synced);
  const fromRunning = () => ({ rosterDir: resolve(dir), team: { name: running?.team, channel: running?.channel, agent: running?.agent, members: running?.members ?? [] } as LocalTeamRoster, ignored: [], ...(running ? { running } : {}) });
  if (purpose === "stop") return fromRunning();
  try {
    return { ...rosterAt(dir), running };
  } catch (error) {
    if (!running) throw error;
    if (purpose !== "read") throw teamKeepsRunning(error as Error, running.rosterDir);
    return fromRunning();
  }
}
/** The roster of `--dir`, or of the current directory. */
function rosterHere(o: { dir?: string; teamDir?: string }, purpose: Purpose, synced: readonly SyncedRoster[]): LocatedRoster {
  const explicit = o.teamDir ?? o.dir;
  if (explicit) return rosterIn(explicit, purpose, synced);
  const real = (dir: string) => { try { return realpathSync(dir); } catch { return resolve(dir); } };
  const found = discoverTeamRoster(process.cwd());
  // v4-31 (review): a running team's root at or above here wins over a file further up, even when
  // its own .cafe is missing or unreadable (that is exactly when the person needs to see it).
  const here = real(process.cwd());
  const nearestRunning = synced
    .map((r) => ({ r, root: real(r.rosterDir) }))
    .filter(({ root }) => here === root || here.startsWith(`${root}${sep}`))
    .sort((a, b) => b.root.length - a.root.length)[0];
  if (nearestRunning && (!found.rosterDir || nearestRunning.root.length > real(found.rosterDir).length)) {
    if (nearestRunning.r.file.state === "missing" || nearestRunning.r.file.state === "unreadable") return rosterIn(nearestRunning.r.rosterDir, purpose, synced);
  }
  const root = found.rosterDir ? copyOfSyncedRoot({ rosterDir: found.rosterDir, team: found.team }, synced) : undefined;
  if (root) {
    const copy = join(found.rosterDir!, ".cafe");
    if (purpose !== "read") throw new PlainCliError("roster_copy", `${copy} looks like a copy of the team roster at ${root.rosterDir} (for example a git worktree); pass --dir ${quoteShellArg(root.rosterDir)}, or --dir ${quoteShellArg(found.rosterDir!)} if this really is a separate roster`);
    console.error(`note: ${copy} is a copy (for example a git worktree); using the team roster at ${root.rosterDir}`);
    return rosterIn(root.rosterDir, purpose, synced);
  }
  const located = rosterAtFromCwd(process.cwd());
  return { ...located, running: syncedRosterAt(located.rosterDir, synced) };
}
/** The file was refused, nothing was applied: say so, with the way to stop the team at once. */
const teamKeepsRunning = (error: Error, rosterDir: string) => {
  const file = error instanceof CafeFileError ? error : undefined;
  const dir = quoteShellArg(rosterDir);
  return new PlainCliError(file?.code ?? (error instanceof CliError ? error.code : "bad_request"),
    `${file?.detail ?? splitNext(error.message).message}\nThe running team is unchanged: it keeps the roster of its last sync. To stop it now: cafe team stop --dir ${dir}\nnext: ${existsSync(join(rosterDir, ".cafe")) ? "fix" : "restore"} the file, then run cafe team sync --dir ${dir}`, file?.issues);
};
const trackedRosterWarning = (rosterDir: string) => cafeFileIsGitTracked(rosterDir)
  ? "warning: .cafe is tracked by git; a branch merge can rewrite this roster. Use `cafe init --gitignore`, then `git rm --cached .cafe`."
  : undefined;


const team = program.command("team").description("agent teams declared in .cafe");
team
  .command("trust-path <rosterDir> <member> <path>")
  .description("allow this team's member to use its declared external directory on this Host")
  .action(async (rosterDir: string, member: string, path: string) => {
    const key = localOperatorKey();
    const grant = await api<{ grantId: string; realPath: string }>("/api/team-paths", {
      method: "POST", headers: { "x-cafe-operator-key": key }, redirect: "error",
      body: JSON.stringify({ rosterDir: resolve(rosterDir), member, path }),
    });
    out(`allowed ${member} to use ${grant.realPath} (grant ${grant.grantId})`, grant);
  });
team
  .command("revoke-path <grantId>")
  .description("revoke a local team directory grant and stop its managed member")
  .action(async (grantId: string) => {
    const key = localOperatorKey();
    const revoked = await api<{ state: string; member: string; target: string }>(`/api/team-paths/${encodeURIComponent(grantId)}`, {
      method: "DELETE", headers: { "x-cafe-operator-key": key }, redirect: "error",
    });
    out(`${revoked.member}: ${revoked.target} (${revoked.state})`, revoked);
  });
team
  .command("release-tui <reservationId>")
  .description("release a stale directory reservation after closing its terminal")
  .requiredOption("--closed", "confirm the old terminal is closed")
  .action(async (reservationId: string) => {
    const key = localOperatorKey();
    const result = await api(`/api/team-tui-reservations/${encodeURIComponent(reservationId)}`, {
      method: "DELETE", headers: { "x-cafe-operator-key": key }, redirect: "error",
    });
    out(`released terminal reservation ${reservationId}`, result);
  });
team
  .command("paths [rosterDir]")
  .description("list this Host's external team directory grants")
  .option("--stale", "list stale terminal directory reservations")
  .action(async (rosterDir: string | undefined, options: { stale?: boolean }, command: Command) => {
    if (options.stale && rosterDir) throw usageError(command, "--stale lists every directory; drop <rosterDir>");
    const key = localOperatorKey();
    if (options.stale) {
      const reservations = await api<Array<{ reservationId: string; member: string; path: string }>>("/api/team-tui-reservations", {
        headers: { "x-cafe-operator-key": key },
      });
      return out(reservations.map((entry) => `${entry.member}: ${entry.path} (${entry.reservationId})`).join("\n") || "no stale terminal reservations", reservations);
    }
    const query = rosterDir ? `?rosterDir=${encodeURIComponent(resolve(rosterDir))}` : "";
    const grants = await api<Array<{ grantId: string; team: string; member: string; target: string; state: string }>>(`/api/team-paths${query}`, {
      headers: { "x-cafe-operator-key": key }, redirect: "error",
    });
    out(grants.map((grant) => `${grant.team}/${grant.member}: ${grant.target} (${grant.state}, ${grant.grantId})`).join("\n") || "no external team directory grants", grants);
  });
team
  .command("start")
  .argument("[members...]", "only these roster members; the first may be a team's name, to use that team from any directory")
  .option("--dir <dir>", "directory holding the roster .cafe")
  .option("--team-dir <dir>", "same as --dir (explicit roster)")
  .option("--dry-run", "print the plan")
  .option("--force", "start a headless member even if an unowned same-name agent is online")
  .action(async (args: string[], o) => {
    await ensureDaemon();
    await requireProtocol();
    const { rosterDir, team: spec, ignored, names } = await locateRoster(o, "change", args);
    const trackedWarning = trackedRosterWarning(rosterDir);
    if (trackedWarning) console.error(trackedWarning);
    if (ignored.length) console.error(tuiAccessNotice(ignored));
    const accessNotice = defaultAccessNotice(spec.members, rosterDir);
    if (accessNotice) console.error(accessNotice);
    const unknown = names.filter((n) => !spec.members.some((m) => m.name === n));
    if (unknown.length) throw new PlainCliError("not_found", `unknown member(s): ${unknown.join(", ")}; roster: ${spec.members.map((m) => m.name).join(", ")}`);
    const selected = names.length ? spec.members.filter((m) => names.includes(m.name)) : spec.members;
    const health = await api<{ host: string }>("/api/health");
    const agents = await api<AgentRecord[]>("/api/agents");
    const workers = await api<{ rosterDir?: string; member?: string; state?: string }[]>("/api/baristas");
    // Presence must be local: a same-named member on another Host is not this Host's process.
    const onlineAny = new Set(agents.filter((a) => a.team === spec.name && a.member).map((a) => a.member!));
    const onlineHere = new Set(agents.filter((a) => a.host === health.host && a.team === spec.name && a.member).map((a) => a.member!));
    // A failed worker is not present: `team start` is how the person retries it (v4-11 review).
    const canonicalRosterDir = realpathSync(rosterDir);
    const supervised = new Set(workers.filter((w) => w.rosterDir === canonicalRosterDir && w.member && w.state !== "failed").map((w) => w.member!));
    const missingHeadless = selected.filter((m) => m.mode !== "tui" && (o.force || (!onlineHere.has(m.name) && !supervised.has(m.name))));
    const missingTui = selected.filter((m) => m.mode === "tui" && !onlineHere.has(m.name));
    const plan = {
      rosterDir,
      team: spec.name,
      channel: spec.channel,
      present: selected.filter((m) => onlineAny.has(m.name) || supervised.has(m.name)).map((m) => m.name),
      start: missingHeadless.map((m) => m.name),
      tui: missingTui.map((m) => m.name),
    };
    if (o.dryRun) return out(JSON.stringify(plan, null, 2), plan);
    // The daemon publishes the roster from disk even when only TUI members remain, so a team that
    // has not registered yet still shows up (and `to: <team>` resolves) (v4-11 review).
    const publish = selected;
    const launched = publish.length ? await api<SupervisedWorker[]>("/api/team-start", { method: "POST", body: JSON.stringify({ rosterDir, members: publish.map((m) => m.name) }) }) : [];
    const requested = new Set(missingHeadless.map((m) => m.name));
    const states = Array.isArray(launched) ? launched.filter((w) => w.rosterDir === canonicalRosterDir && w.member && requested.has(w.member)) : [];
    const readiness = new Map<string, boolean>();
    const extensionReady = (kind: string): boolean => {
      if (kind !== "pi" && kind !== "omp") return false;
      if (!readiness.has(kind)) {
        let ok = false;
        try {
          const source = defaultExtensionPath();
          ok = kind === "pi" ? piExtensionState(homedir(), source).installed : ompExtensionState(source).installed;
        } catch { /* unknown: keep the hint */ }
        readiness.set(kind, ok);
      }
      return readiness.get(kind)!;
    };
    const lines = [
      `${spec.name} (#${spec.channel}) in ${rosterDir}`,
      ...(requested.size ? [`requested start for ${requested.size} headless member(s): ${[...requested].join(", ")}`] : []),
      ...states.map((w) => `${w.member}: ${workerStartupText(w)}${w.lastError && !w.running ? ` — ${w.lastError}` : ""}`),
      ...missingTui.map((m) => {
        const dir = resolve(rosterDir, m.dir);
        const agent = m.agent ?? spec.agent ?? "pi";
        const quote = (value: string) => `'${value.replaceAll("'", "'\"'\"'")}'`;
        if (agent === "codex") {
          return `start ${m.name}: cafe barista run --agent codex --tui --dir ${quote(dir)} --member ${m.name} --team-dir ${quote(rosterDir)}`;
        }
        const runner = agent === "claude" ? agent : m.bin ?? agent;
        const command = `cd ${quote(dir)} && CAFE_TEAM_MEMBER=${m.name} CAFE_TEAM_DIR=${quote(rosterDir)} ${runner}`;
        const prerequisite = runner === "claude" ? "cafe claude install" : "cafe extension install";
        // r55: say "first-time setup" only when it is still needed (the same check as cafe doctor),
        // once per runtime kind per command.
        const ready = extensionReady(runner === "claude" ? "claude" : basename(runner));
        return `start ${m.name}: ${command}${ready ? "" : `\n  First-time setup: ${prerequisite}`}`;
      }),
    ];
    out(lines.join("\n"), plan);
  });
team
  .command("status [team]")
  .description("show team status by published name or local roster")
  .option("--all", "list all published teams")
  .option("--host <host>", "narrow the lookup to this Host (requires <team>)")
  .option("--channel <channel>", "narrow the lookup to this channel (requires <team>)")
  .option("--dir <dir>", "directory holding the roster .cafe")
  .option("--team-dir <dir>", "same as --dir (explicit roster)")
  .action(async (name: string | undefined, o, command: Command) => {
    const explicitDir = o.teamDir ?? o.dir;
    if (!name && (o.host || o.channel)) {
      const requirement = o.host && o.channel ? "--host and --channel require" : `${o.host ? "--host" : "--channel"} requires`;
      throw new PlainCliError("missing_team", `${requirement} <team>; these options narrow a named team lookup.\nnext: run cafe team status --all to find the team name`);
    }
    if ((name && (o.all || explicitDir)) || (o.all && explicitDir)) {
      throw usageError(command, "use team status <team> [--host <host>] [--channel <channel>], team status --all, or team status [--dir <dir>]", "conflicting_options");
    }
    await ensureDaemon();
    await requireProtocol();
    const all = await api<any[]>("/api/teams");
    const published = all.filter((t) => t.authoritative);
    const heading = (t: typeof all[number]) =>
      `team ${t.team} (#${t.channel}) on ${t.host}: ${t.online}/${t.total} online, ${t.openThreads} open${threadOutcome(t)}${t.partial ? " (partial: this Host's view)" : ""}${t.revision ? ` · revision ${t.revision}` : ""}`;
    if (o.all) return out(published.map(heading).join("\n") || "(no published teams)", published);

    let t: typeof all[number];
    // #127: members whose `.cafe` access was dropped because they run in a terminal (TUI). Known when
    // the roster file is read here (--dir or the current directory), so status can say it per member.
    let ignoredAccess: string[] = [];
    // v4-24: what each member may do, judged from the roster on this Host's disk; a published roster
    // from another Host may be run differently (an older daemon), so it gets no access column.
    let localMembers: Array<import("@cafe/protocol").AccessMember & { agent?: string; bin?: string; description?: string }> | undefined;
    let localTeamAgent: string | undefined;
    let running: SyncedRoster | undefined;
    let statusRosterDir: string | undefined;
    const localHost = (await api<{ host: string }>("/api/health")).host;
    if (name) {
      const matches = published.filter((entry) => entry.team === name && (!o.host || entry.host === o.host) && (!o.channel || entry.channel === o.channel));
      if (!matches.length) {
        const known = [...new Set(published.map((entry) => entry.team))].sort();
        throw new PlainCliError("not_found", `team '${name}' is not published${o.host ? ` on ${o.host}` : ""}${known.length ? `; known teams: ${known.join(", ")}` : ""}\nnext: cafe team status --all`);
      }
      if (matches.length > 1) {
        const choices = matches.map((entry) => `${entry.host} (#${entry.channel})`).join(", ");
        throw new PlainCliError("ambiguous_team", `team '${name}' matches ${choices}\nnext: narrow the lookup with --host or --channel, or use --dir for a local roster`);
      }
      t = matches[0];
      // v4-31 (#301): a team that runs on this Host says how its file differs here too.
      if (t.host === localHost) {
        running = (await fetchSyncedRosters()).find((r) => r.team === t.team && r.channel === t.channel);
        statusRosterDir = running?.rosterDir;
      }
    } else {
      const found = await locateRoster(o, "read");
      const spec = found.team;
      ignoredAccess = found.ignored;
      // v4-31 (#301): a running team is described by its last sync, never by the file on disk; the
      // file's differences are listed instead of merged in.
      running = found.running;
      statusRosterDir = found.rosterDir;
      localMembers = running?.members ?? spec.members;
      localTeamAgent = running ? running.agent : spec.agent;
      const name = running?.team ?? spec.name;
      const channel = running?.channel ?? spec.channel;
      const matchingRoster = all.filter((entry) => entry.team === name && entry.channel === channel);
      t = matchingRoster.find((entry) => entry.host === localHost) ?? matchingRoster[0];
      if (!t) {
        const notes = running ? teamRestoreNotes(running) : [];
        const start = `cafe team start${statusRosterDir && statusRosterDir !== process.cwd() ? ` --dir ${shellWord(statusRosterDir)}` : ""}`;
        return out([
          `team ${name}: no roster published yet${notes.length ? "" : ` (run ${start})`}`,
          ...notes.map((note) => `${note.detail}\n  next: ${note.next}`),
        ].join("\n"), {
          team: name, channel, published: false, next: notes[0]?.next ?? start,
          ...(notes.length ? { restoreFailures: running?.restoreFailures, syncRecovery: running?.syncRecovery } : {}),
        });
      }
    }
    const accessFields = (memberName: string) => {
      const local = localMembers!.find((entry) => entry.name === memberName);
      if (!local) return {};
      const { access } = memberAccess(local, localMembers!);
      return access === "host-managed" ? {} : { access, accessNote: memberAccessNote(local, localMembers!, local.bin ?? local.agent ?? localTeamAgent ?? "pi") };
    };
    const localSync = t.host === localHost ? running?.syncRecovery : undefined;
    const fencedMembers = new Set(localSync?.members);
    const effectiveRun = (m: { name: string; run?: unknown }) => fencedMembers.has(m.name) ? running?.run?.[m.name] ?? m.run : m.run;
    const rows = t.roster.map((m: any) => ({
      member: m.name,
      duty: m.duty ?? "-",
      mode: m.run === "terminal" ? "tui" : m.mode,
      run: effectiveRun(m),
      dir: m.dir,
      status: m.status ?? "offline",
      address: m.address ?? "-",
      ...(m.observer ? { observer: true } : {}),
      ...(m.currentThread ? { currentThread: m.currentThread } : {}),
      ...(m.registeredAt ? { registeredAt: m.registeredAt } : {}),
      ...(m.processStartedAt ? { processStartedAt: m.processStartedAt } : {}),
      ...(m.agent ? { agent: m.agent } : {}),
      ...(m.toolProblem ? { toolProblem: m.toolProblem } : {}),
      ...(m.waitingFor ? { waitingFor: m.waitingFor } : {}),
      ...(m.mode === "tui" && ignoredAccess.includes(m.name) ? { accessIgnored: true } : {}),
      ...(localMembers && m.mode !== "tui" && m.run !== "terminal" ? accessFields(m.name) : {}),
      // #296 (r55): every member's playbook quotes its own description; status shows the same text.
      ...((d) => (d ? { description: d } : {}))(localMembers?.find((entry) => entry.name === m.name)?.description?.trim().replace(/\s+/g, " ")),
    }));
    // #200: show when each member's process registered, so a terminal started before the last
    // extension/CLI change is visible instead of guessed from behaviour. A member that started
    // before the extension file's mtime is running an older tool surface — label it stale.
    // #268: stale is judged by the PROCESS start only. `registeredAt` moves on every reconnect, so it
    // is shown as "connected", never compared with the extension; a client that does not report its
    // start is "unknown", never fresh.
    const extFresh = extensionFreshness(defaultExtensionPath());
    const started = (r: any) => (r.processStartedAt ? ` started ${time(r.processStartedAt)}` : r.registeredAt ? ` connected ${time(r.registeredAt)}` : "");
    const staleNote = (r: any) => memberFreshnessNote(r, extFresh?.missing ? undefined : extFresh?.mtime);
    const memberRunNotes: Partial<Record<import("@cafe/protocol").MemberRunState, string>> = {
      stopped: "stopped by you — cafe team start brings it back",
      held: "held after a safety stop — run cafe team sync",
      terminal: "returns to the background after the terminal closes if enabled",
      starting: "background worker is starting or waiting to retry",
      failed: "background worker could not start — retry with cafe team start",
    };
    const lines = rows.map((r: any) => `${r.status.padEnd(8)} ${r.member.padEnd(16)} ${r.duty.padEnd(14)} ${r.mode.padEnd(8)} ${r.address}${r.mode === "tui" ? (r.accessIgnored ? " (access in .cafe not enforced: this terminal's own permissions apply)" : " (permissions managed by terminal)") : ""}${r.accessNote ?? ""}${!fencedMembers.has(r.member) && memberRunNotes[r.run as keyof typeof memberRunNotes] ? ` (${memberRunNotes[r.run as keyof typeof memberRunNotes]})` : ""}${r.observer ? " (observer)" : ""}${r.currentThread ? `  thread ${r.currentThread}` : ""}${r.status !== "offline" ? started(r) : ""}${staleNote(r)}${r.status !== "offline" && r.toolProblem ? ` [${toolProblemNote(r.toolProblem)}]` : ""}${r.waitingFor ? `\n         ⏸ ${waitingText(r.member, r.waitingFor)}` : ""}${r.description ? `\n         description: ${r.description.length > 300 ? `${r.description.slice(0, 299)}… (whole text: cafe team context ${r.member}${explicitDir ? ` --dir ${quoteShellArg(resolve(explicitDir))}` : ""})` : r.description}` : ""}`);
    const drift = running && running.file.state !== "matches" ? running.file : undefined;
    // #341: a session resumed in this roster's directory without a member identity used to register
    // under the roster's document name (`teamlab#1`) and look healthy while receiving no team Orders.
    // Name those sessions instead of leaving `0/5` to be blamed on a worker still starting.
    const matchUnbound = statusRosterDir && t.host === localHost && isLocalDaemon()
      ? unboundRosterMatcher([statusRosterDir], localHost)
      : undefined;
    const agents = matchUnbound ? await api<AgentRecord[]>("/api/agents").catch(() => []) : [];
    const unaffiliated = matchUnbound && Array.isArray(agents) ? matchUnbound(agents) : [];
    const unaffiliatedBlock = unaffiliated.length
      ? [unboundRosterDetail,
        ...unaffiliated.map((agent) => `  ${agent.address} (${agent.cwd})`),
        `  next: ${unboundRosterNext}`]
      : [];
    const localRestore = t.host === localHost || !name ? running : undefined;
    const restoreNotes = localRestore ? teamRestoreNotes(localRestore) : [];
    const recovery = {
      ...(localRestore?.restoreFailures?.length ? { restoreFailures: localRestore.restoreFailures } : {}),
      ...(localRestore?.syncRecovery ? { syncRecovery: localRestore.syncRecovery } : {}),
    };
    const remoteFallback = t.host !== localHost && localRestore && restoreNotes.length > 0;
    const diagnostics = {
      ...(unaffiliated.length ? { unaffiliated } : {}),
      ...(remoteFallback ? { localRecovery: { host: localHost, rosterDir: localRestore.rosterDir, ...recovery } } : recovery),
    };
    out(
      [
        heading(t),
        ...(drift ? rosterDriftBlock(statusRosterDir!, drift, t.team) : []),
        ...unaffiliatedBlock,
        ...(remoteFallback ? [`Recovery on ${localHost}, roster ${quoteShellArg(localRestore.rosterDir)}:`] : []),
        ...restoreNotes.map((note) => `${note.detail}\n  next: ${note.next}`),
        ...lines,
      ].join("\n"),
      // v4-24: a local roster's members carry their effective access in JSON too.
      {
        ...t, ...(localMembers && running ? { rosterDrift: running.file } : {}), ...diagnostics,
        roster: t.roster.map((m: any) => {
          const { accessNote: _note, ...fields } = localMembers && m.mode !== "tui" && m.run !== "terminal" ? accessFields(m.name) as { access?: string; accessNote?: string } : {};
          return { ...m, ...fields, ...(fencedMembers.has(m.name) ? { run: effectiveRun(m) } : {}) };
        }),
      },
    );
  });
team
  .command("stop")
  .description("stop a team's background members until you start them again; the roster and terminal sessions stay")
  .argument("[members...]", "only these roster members; the first may be a team's name, to use that team from any directory")
  .option("--dir <dir>", "directory holding the roster .cafe (default: found from the current directory)")
  .option("--team-dir <dir>", "same as --dir (explicit roster)")
  .action(async (args: string[], o) => {
    await ensureDaemon();
    await requireProtocol();
    const { rosterDir, names } = await locateRoster(o, "stop", args);
    const r = await api<{ team?: string; stopped: number; members: string[]; stillOnline: string[] }>("/api/team-stop", {
      method: "POST", body: JSON.stringify({ rosterDir, ...(names.length ? { members: names } : {}) }),
    });
    const leftover = await readLeftover({ rosterDirs: [rosterDir] });
    out([
      `stopped ${r.stopped} background member(s)${r.team ? ` of ${r.team}` : ""}; ${r.members.length ? `${r.members.join(", ")} will not run again until you start them` : "no background member to stop"}`,
      ...(r.stillOnline.length ? [`still open in a terminal: ${r.stillOnline.join(", ")} (close it there)`] : []),
      ...leftoverLines(leftover),
    ].join("\n"), { ...(r.team ? { team: r.team } : {}), rosterDir, stopped: r.stopped, members: r.members, stillOnline: r.stillOnline, ...(leftover ? { leftover } : {}) });
  });
team
  .command("sync [team]")
  .description("apply the .cafe roster and start, restart or stop its headless members")
  .option("--dry-run", "show which members would start, restart or stop without applying the roster")
  .option("--dir <dir>", "directory holding the roster .cafe")
  .option("--team-dir <dir>", "same as --dir (explicit roster)")
  .action(async (name: string | undefined, o) => {
    if (!o.dryRun) await ensureDaemon();
    await requireProtocol();
    const { rosterDir, team: spec, ignored, running, names } = await locateRoster(o, "sync", name === undefined ? [] : [name]);
    if (names.length) throw new PlainCliError("not_found", `no team ${names[0]} was synced on this machine\nnext: run cafe team sync --dir <the directory with its .cafe>`);
    if (o.dryRun) {
      const plan = await api<{ stopped: string[]; restarted: string[]; started: string[]; staysStopped: string[] }>("/api/team-sync", {
        method: "POST", body: JSON.stringify({ rosterDir, dryRun: true }),
      });
      const lines = [
        ["would stop", plan.stopped], ["would restart", plan.restarted], ["would start", plan.started], ["stays stopped", plan.staysStopped],
      ].flatMap(([label, names]) => Array.isArray(names) && names.length ? [`${label}: ${names.join(", ")}`] : []);
      return out(lines.join("\n") || "no member process changes", plan);
    }
    const trackedWarning = trackedRosterWarning(rosterDir);
    if (trackedWarning) console.error(trackedWarning);
    if (ignored.length) console.error(tuiAccessNotice(ignored));
    // v4-31 (#301): say before applying which running members the file no longer names.
    const leaving = running?.file.state === "differs" ? running.file.onlyRunning : [];
    if (leaving.length) console.error(`this sync stops ${leaving.join(", ")}: not in the .cafe file`);
    const result = await api<{
      publishPending?: boolean; desired?: string[]; stopped?: string[]; restarted?: string[]; started?: string[]; notStarted?: Array<{ member: string; reason: string }>;
    }>("/api/team-sync", { method: "POST", body: JSON.stringify({ rosterDir }) });
    const desired = result.desired ? new Set(result.desired) : undefined;
    const accessNotice = defaultAccessNotice(spec.members, rosterDir, desired);
    if (accessNotice) console.error(accessNotice);
    const restarted = new Set(result.restarted ?? []);
    const stopped = (result.stopped ?? []).filter((name) => !restarted.has(name));
    const lines = [
      `roster ${spec.name} (#${spec.channel}) synced locally${result.publishPending ? "; Root publication pending" : ""} from ${rosterDir}`,
      ...(stopped.length ? [`stopped: ${stopped.join(", ")}`] : []),
      ...(restarted.size ? [`restarted (settings changed): ${[...restarted].join(", ")}`] : []),
      ...(result.started?.length ? [`started: ${result.started.join(", ")}`] : []),
      ...(result.notStarted ?? []).map((n) => `could not start ${n.member}: ${n.reason}`),
    ];
    // Only a sync that stopped someone can leave something new behind.
    const leftover = result.stopped?.length || result.restarted?.length ? await readLeftover({ rosterDirs: [rosterDir] }) : [];
    out([...lines, ...leftoverLines(leftover)].join("\n"), { ...result, ...(leftover ? { leftover } : {}) });
  });
team
  .command("relocate <oldRosterDir> <newRosterDir>")
  .description("move this Host's saved roster owner to another local roster directory")
  .option("--yes", "confirm the canonical source and destination")
  .action(async (oldRosterDir: string, newRosterDir: string, options: { yes?: boolean }) => {
    const source = existingDirectory(resolve(oldRosterDir));
    const destination = existingDirectory(resolve(newRosterDir));
    if (!options.yes) throw new PlainCliError("confirmation_required", `relocation stops managed workers and moves local ownership from ${source} to ${destination}\nnext: repeat with --yes to confirm`);
    const oldSpec = rosterAt(source).team;
    const newSpec = rosterAt(destination).team;
    if (oldSpec.name !== newSpec.name || oldSpec.channel !== newSpec.channel) throw new PlainCliError("bad_request", `the roster in ${destination} is for ${newSpec.name} (#${newSpec.channel}), not ${oldSpec.name} (#${oldSpec.channel})\nnext: give it the same team name and channel, then relocate again`);
    await ensureDaemon();
    await requireProtocol();
    const result = await api<{ relocated: boolean; pending: string[]; publishPending: boolean; staleTuiReservations: Array<{ reservationId: string; member: string; path: string }> }>("/api/team-relocate", {
      method: "POST", headers: { "x-cafe-operator-key": localOperatorKey() }, redirect: "error",
      body: JSON.stringify({ oldRosterDir: source, newRosterDir: destination }),
    });
    const lines = [`relocated ${oldSpec.name} (#${oldSpec.channel}) from ${source} to ${destination}`,
      ...(result.staleTuiReservations.length ? [`old terminal scopes remain reserved: ${result.staleTuiReservations.map((entry) => `${entry.member} ${entry.path} (${entry.reservationId})`).join(", ")}`] : []),
      ...(result.publishPending ? ["local relocation is complete; roster publication is pending"] : [])];
    const leftover = await readLeftover({ rosterDirs: [source] });
    out([...lines, ...leftoverLines(leftover)].join("\n"), { ...result, ...(leftover ? { leftover } : {}) });
  });
team
  .command("context")
  .argument("[member]", "roster member (default: CAFE_TEAM_MEMBER)")
  .description("print the playbook a team member receives at registration")
  .option("--dir <dir>", "directory holding the roster .cafe (default: found from the current directory)")
  .option("--team-dir <dir>", "same as --dir (explicit roster)")
  .action(async (memberArg: string | undefined, o) => {
    await ensureDaemon();
    await requireProtocol();
    // v4-31: the running team (last sync) is what the member was given; the file only when never synced.
    const located = await locateRoster(o, "read");
    const { rosterDir } = located;
    const spec = located.running
      ? { name: located.running.team, channel: located.running.channel, ...(located.running.agent ? { agent: located.running.agent } : {}), members: located.running.members } as typeof located.team
      : located.team;
    const name = memberArg ?? process.env.CAFE_TEAM_MEMBER;
    const self = name ? spec.members.find((m) => m.name === name) : undefined;
    if (!self) {
      throw new PlainCliError(name ? "not_found" : "bad_request", `${name ? `unknown member '${name}'` : "member is required (or set CAFE_TEAM_MEMBER)"}; roster: ${spec.members.map((m) => m.name).join(", ")}`);
    }
    const all = await api<any[]>("/api/teams");
    const local = (await api<{ host: string }>("/api/health")).host;
    const t = all.find((x) => x.team === spec.name && x.host === local) ?? all.find((x) => x.team === spec.name);
    // v4-24: access is judged from this roster on disk (the file the daemon launches from).
    const accessOf = (name: string) => {
      const local = spec.members.find((m) => m.name === name);
      const access = local ? memberAccess(local, spec.members).access : undefined;
      return access === "read-only" || access === "write" ? { access } : {};
    };
    const roster = (t?.roster ?? spec.members).map((m: any) => ({
      name: m.name,
      ...(m.duty ? { duty: m.duty } : {}),
      ...(m.dutyAliases?.length ? { dutyAliases: m.dutyAliases } : {}),
      online: m.status ? m.status !== "offline" : false,
      ...(m.observer ? { observer: true } : {}),
      ...accessOf(m.name),
    }));
    const orch = roster.find((m: any) => isOrchestratorDuty(m.duty));
    if (!orch) throw new PlainCliError("no_orchestrator", `team ${spec.name} has no orchestrator\nnext: give one member of the roster duty: orchestrator, then cafe team sync`);
    const selfEntry = roster.find((m: any) => m.name === self.name);
    const text = renderTeamPlaybook({
      team: spec.name!,
      channel: spec.channel!,
      self: { name: self.name, ...(self.duty ? { duty: self.duty } : {}), online: true, ...(selfEntry?.observer ? { observer: true } : {}), ...accessOf(self.name) },
      orchestrator: orch.name,
      roster,
      runtime: (self as { bin?: string }).bin ?? self.agent ?? spec.agent ?? "pi",
      // #296: the same description and roster directory the member receives at registration.
      ...(self.description?.trim() ? { selfDescription: self.description } : {}),
      rosterDir,
    });
    out(text, { team: spec.name, channel: spec.channel, member: self.name, ...(self.description?.trim() ? { description: self.description.trim() } : {}), rosterDir, roster });
  });
team
  .command("remove")
  .argument("<team>", "team name")
  .description("remove a roster from the network (stop its workers first)")
  .option("--host <host>", "Host whose roster to remove (default: this Host)")
  .action(async (name: string, o) => {
    await ensureDaemon();
    await requireProtocol();
    const host = o.host ?? (await api<{ host: string }>("/api/health")).host;
    const r = await api<{ removed?: number; stopped?: number; alreadyRemoved?: boolean; releasedPins?: number; rosterDirs?: string[] }>(`/api/teams?team=${encodeURIComponent(name)}&host=${encodeURIComponent(host)}`, { method: "DELETE" });
    // #264: deleting an already deleted team is a success, not an error.
    const leftover = r.stopped && r.rosterDirs?.length ? await readLeftover({ rosterDirs: r.rosterDirs }) : [];
    out([r.alreadyRemoved
      ? `team ${name} on ${host} was already removed${r.releasedPins ? `; released ${r.releasedPins} directory pin(s), so \`cafe team prune\` can clear it` : " (nothing to do)"}`
      : `removed team ${name} on ${host}${r.stopped ? `; stopped ${r.stopped} supervised member worker(s)` : ""}`, ...leftoverLines(leftover)].join("\n"), { ...r, ...(leftover ? { leftover } : {}) });
  });
team
  .command("prune")
  .description("forget removed teams that nothing uses any more")
  .option("--dry-run", "list what would be cleared without changing anything")
  // Round 90 (#319 v7 B6): no local --json here. A child option with the same long name as the
  // root's made Commander parse `--json` at the root, so `o.json` was undefined and this action
  // printed human lines after the JSON. Read the global jsonOut() setting instead.
  .action(async (o) => {
    await ensureDaemon();
    await requireProtocol();
    const r = await api<{ purged: string[]; wouldPurge: string[]; skipped: Array<{ team: string; channel: string; reason: string }> }>("/api/teams/prune", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ dryRun: !!o.dryRun }),
    });
    if (jsonOut()) return out("", r);
    const list = o.dryRun ? r.wouldPurge : r.purged;
    if (!list.length) console.log("no tombstones to clear");
    else for (const name of list) console.log(`${o.dryRun ? "would clear" : "cleared"} ${name}`);
    for (const skip of r.skipped) console.log(`kept ${skip.team} (#${skip.channel}): ${skip.reason}`);
    if (o.dryRun && list.length) console.log("run `cafe team prune` without --dry-run to clear them");
  });
}
