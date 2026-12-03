import { isOrchestratorDuty } from "@cafe/protocol";
import { useEffect, useState } from "react";
import { api, type TeamView } from "../api.ts";
import { useT } from "../i18n.ts";
import { navigate, useRoute, withChannel, type TeamRef } from "../route.ts";
import { openComposer, routeChannel, setChannel, useStore } from "../store.ts";
import { Dot, Empty, ObserverBadge, PageHeader, Pill, WaitLine } from "../ui/bits.tsx";

/** Teams page (v4-11): one card per team, a roster drawer, and channel-scoped actions. */
export function TeamsPage() {
  const t = useT();
  const registryVersion = useStore((s) => s.registryVersion);
  const connected = useStore((s) => s.connected);
  const threads = useStore((s) => s.threads);
  const channels = useStore((s) => s.channels);
  const host = useStore((s) => s.host);
  const [teams, setTeams] = useState<TeamView[]>();
  const [unavailable, setUnavailable] = useState(false);
  // #141: a roster changes with the registry, not with an unrelated conversation. Depending on
  // thread activity refetched /api/teams for every event in every other Thread.
  // #309: the open drawer lives in the URL (#/teams?host=…&team=…&channel=…), so a link from the
  // Agents page opens it and refresh/back/forward restore it. Closing goes back to plain #/teams.
  const route = useRoute();
  const selected = route.page === "teams" ? route.team : undefined;
  const setSelected = (x: TeamRef | undefined) => {
    location.hash = withChannel(x ? { page: "teams", team: { host: x.host, team: x.team, channel: x.channel } } : { page: "teams" }, routeChannel());
  };

  useEffect(() => {
    let alive = true;
    api
      .teams()
      .then((list) => alive && (setTeams(list), setUnavailable(false)))
      .catch(() => alive && (setTeams([]), setUnavailable(true)));
    return () => {
      alive = false;
    };
  }, [registryVersion, connected]);

  const team = selected && teams?.find((x) => x.host === selected.host && x.team === selected.team && x.channel === selected.channel);
  const terminalOnline = team && team.roster.some((member) => (member.mode === "tui" || member.run === "terminal") && member.status && member.status !== "offline");

  useEffect(() => {
    if (!team) return;
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && setSelected(undefined);
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [team]);

  const openChannel = (x: TeamView) => {
    setChannel(x.channel);
    navigate({ page: "feed", filter: "all", channel: x.channel });
  };
  const askOrchestrator = (x: TeamView) => {
    const orch = x.roster.find((m) => isOrchestratorDuty(m.duty) && m.address);
    setChannel(x.channel);
    navigate({ page: "feed", filter: "all", channel: x.channel });
    openComposer(orch?.address ?? `${x.team}@${x.host}`);
  };
  // #252: a stale roster (old team, nobody online) had no way out of the Web UI.
  const [removing, setRemoving] = useState(false);
  const [removeError, setRemoveError] = useState<string>();
  const removeTeam = async (x: TeamView) => {
    if (!window.confirm(t.teamRemoveConfirm.replace("{team}", x.team))) return;
    setRemoving(true);
    setRemoveError(undefined);
    try {
      await api.removeTeam(x.team, x.host, x.channel);
      setTeams((prev) => prev?.filter((entry) => !(entry.team === x.team && entry.host === x.host && entry.channel === x.channel)));
      setSelected(undefined);
    } catch (err) {
      setRemoveError((err as Error).message);
    } finally {
      setRemoving(false);
    }
  };

  return (
    <>
      <PageHeader title={t.teamsTitle} sub={t.teamsSub} />
      {unavailable ? <Empty>{t.teamsUnavailable}</Empty> : teams && teams.length === 0 ? <Empty>{t.noTeams}</Empty> : null}
      {!teams && <div className="hint">{t.loading}</div>}
      <div className="grid gap-3 [grid-template-columns:repeat(auto-fill,minmax(270px,1fr))]">
        {teams?.map((x) => {
          const key = `${x.host}/${x.team}/${x.channel}`;
          return (
            <button
              key={key}
              type="button"
              className="card flex flex-col gap-2.5 p-4 text-left hover:border-line-strong"
              onClick={() => setSelected(x)}
            >
              <div className="flex items-center justify-between gap-2">
                <span className="flex items-center gap-2 text-base font-semibold text-fg-strong">
                  {x.team}
                  {x.roster.some((m) => isOrchestratorDuty(m.duty)) && (
                    <Pill tone="info" dot={false}>
                      {t.orchestrator}
                    </Pill>
                  )}
                </span>
                <span className="text-xs text-muted">
                  <Dot tone={x.online > 0 ? "ok" : "warn"} /> {x.online}/{x.total} {t.onlineOf}
                </span>
              </div>
              <div className="flex flex-wrap items-center gap-2 text-xs text-muted">
                <span className="mono">#{x.channel}</span>
                {channels.find((c) => c.name === x.channel)?.conflict && <span title={t.channelConflict}>⚠</span>}
                <span>{x.openThreads} {t.openThreads}</span>
                {!!x.failedThreads && <span className="text-danger">{t.failedThreads(x.failedThreads, x.channel)}</span>}
                {x.partial && <span>{t.partialTeam}</span>}
                {x.rosterFile && x.rosterFile.state !== "matches" && <span className="text-warn">⚠ {x.rosterFile.state === "differs" ? t.rosterFileDiffers : x.rosterFile.state === "missing" ? t.rosterFileMissing : t.rosterFileUnreadable}</span>}
              </div>
              <div className="flex flex-wrap gap-1.5">
                {x.roster.slice(0, 6).map((m) => (
                  <Pill key={m.name} tone={m.status && m.status !== "offline" ? (m.waitingFor ? "warn" : "info") : "warn"} dot={false}>
                    {m.name}
                    {m.waitingFor && m.status !== "offline" && ` · ${t.waiting}`}
                    {m.observer && <ObserverBadge />}
                  </Pill>
                ))}
                {x.roster.length > 6 && <span className="text-xs text-muted">+{x.roster.length - 6}</span>}
              </div>
            </button>
          );
        })}
      </div>

      {team && (
        <div className="fixed inset-0 z-40 flex justify-end" role="presentation">
          <div className="absolute inset-0 bg-black/35" onClick={() => setSelected(undefined)} />
          <section
            role="dialog"
            aria-modal="true"
            aria-label={team.team}
            className="relative z-10 flex h-full w-[min(620px,94vw)] flex-col gap-3 overflow-y-auto border-l border-line bg-card p-5 shadow-xl"
          >
            <div className="flex items-start justify-between gap-3">
              <div>
                <h2 className="m-0 text-xl text-fg-strong">{team.team}</h2>
                <div className="text-sm text-muted">
                  <span className="mono">#{team.channel}</span> · {team.online}/{team.total} {t.onlineOf} · {team.openThreads} {t.openThreads}
                  {!!team.failedThreads && <span className="text-danger"> · {t.failedThreads(team.failedThreads, team.channel)}</span>}
                  {team.partial ? ` · ${t.partialTeam}` : ""}
                  {team.revision ? ` · ${t.teamRevision} ${team.revision}` : ""}
                </div>
              </div>
              <button type="button" className="linkbtn" onClick={() => setSelected(undefined)} aria-label={t.cancel}>
                ✕
              </button>
            </div>
            <div className="flex flex-wrap gap-2">
              <button type="button" className="btn-primary" onClick={() => openChannel(team)}>
                {t.openChannel}
              </button>
              <button type="button" className="btn" onClick={() => askOrchestrator(team)}>
                {t.askOrchestrator}
              </button>
              {!terminalOnline && team.host === host && (
                <button type="button" className="btn-danger" disabled={removing} onClick={() => void removeTeam(team)}>
                  {t.teamRemove}
                </button>
              )}
            </div>
            {team.host !== host && <p className="m-0 text-xs text-muted">{t.teamRemoveRemote}</p>}
            {team.host === host && terminalOnline && <p className="m-0 text-xs text-muted">{t.teamRemoveOnline}</p>}
            {team.host === host && !terminalOnline && <p className="m-0 text-xs text-muted">{t.teamRemoveDesc}</p>}
            {removeError && <p role="alert" className="m-0 text-xs text-danger">{removeError}</p>}
            {team.rosterFile && team.rosterFile.state !== "matches" && <RosterFileNotice file={team.rosterFile} />}
            <div className="well overflow-x-auto">
              <table className="w-full text-left text-sm">
                <thead className="cap">
                  <tr>
                    <th className="py-1 pr-3">{t.member}</th>
                    <th className="py-1 pr-3">{t.duty}</th>
                    <th className="py-1 pr-3">{t.mode}</th>
                    <th className="py-1">status</th>
                  </tr>
                </thead>
                <tbody>
                  {team.roster.map((m) => (
                    <tr key={m.name} className="border-t border-line">
                      <td className="mono py-1.5 pr-3">
                        {m.name}
                        {m.observer && <ObserverBadge />}
                        {m.currentThread && <div className="text-[11px] text-muted">{t.currentThread}: {m.currentThread}</div>}
                      </td>
                      <td className="py-1.5 pr-3">{m.duty ?? "-"}</td>
                      <td className="py-1.5 pr-3">{m.mode === "tui" || m.run === "terminal" ? t.teamTerminal : t.teamBackground}</td>
                      <td className="py-1.5">
                        <span className="mono text-xs">{m.waitingFor && m.status !== "offline" ? t.waiting : (m.status ?? "offline")}</span>
                        {m.run && m.run !== "running" && <div className="text-[11px] text-muted">{t.teamRun[m.run]}</div>}
                        {m.address && <div className="mono text-[11px] text-muted">{m.address}</div>}
                        <div className="text-[11px] text-muted" title={m.dir}>{t.dir}: {m.dir}</div>
                      </td>
                    </tr>
                  )).flatMap((row, i) => {
                    const m = team.roster[i]!;
                    return m.waitingFor && m.status !== "offline"
                      ? [row, <tr key={`${m.name}-waiting`}><td colSpan={4} className="pb-2"><WaitLine waitingFor={m.waitingFor} hint={t.waitingHint(m.name)} /></td></tr>]
                      : [row];
                  })}
                </tbody>
              </table>
            </div>
          </section>
        </div>
      )}
    </>
  );
}
/** v4-31 (#301): what the .cafe file would change, said per member; the running team stays as shown. */
function RosterFileNotice({ file }: { file: NonNullable<TeamView["rosterFile"]> }) {
  const t = useT();
  const lines = [
    ...(file.team ?? []).map((field) => field.field === "other settings" ? t.rosterOtherSettings : t.rosterFieldChanged(t.teamsTitle, field.field, field.running, field.file)),
    ...file.onlyRunning.map((name) => t.rosterOnlyRunning(name)),
    ...file.changed.flatMap((c) => c.fields.map((f) => t.rosterFieldChanged(c.member, f.field, f.running, f.file))),
    ...file.onlyInFile.map((name) => t.rosterOnlyInFile(name)),
  ];
  return (
    <div role="status" className="well border-warn text-sm">
      <div className="font-medium text-warn">⚠ {file.state === "differs" ? t.rosterFileDiffers : file.state === "missing" ? t.rosterFileMissing : t.rosterFileUnreadable}</div>
      {file.state === "differs" && lines.length > 0 && (
        <ul className="m-0 mt-1 list-disc pl-5">
          {lines.map((line) => <li key={line}>{line}</li>)}
        </ul>
      )}
      <p className="m-0 mt-1 text-xs text-muted">{t.rosterFileHint}</p>
    </div>
  );
}
