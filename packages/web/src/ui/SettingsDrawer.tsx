import { useEffect, useRef, useState, type ReactNode } from "react";
import { EncryptedAccess } from "./Security.tsx";
import { api, forgetToken, token, type BaristaInfo, type DoctorCheck, type RuntimeConfig } from "../api.ts";
import { agentAddressFormatter, agentLabel, removableAgentAliases, removableHostAliases } from "../display.ts";
import { useT } from "../i18n.ts";
import { joinCommands, joinCopyPlan } from "../join.ts";
import { refreshStore, unlinkBrowser, useStore } from "../store.ts";
import { settingsLayout, type SettingsSectionId } from "../settingsSections.ts";
import { Pill } from "./bits.tsx";
import { useBaristaRows } from "./useBaristaRows.ts";

function baristaKey(worker: BaristaInfo): string {
  return worker.instanceId ?? JSON.stringify([worker.rosterDir ?? worker.dir, worker.member, worker.slot]);
}

const show = (v: unknown, notSet: string) => (v === undefined ? notSet : typeof v === "string" ? v : JSON.stringify(v));

export function SettingsDrawer({ onClose, closing = false }: { onClose: () => void; closing?: boolean }) {
  const t = useT();
  const host = useStore((s) => s.host);
  const isRoot = useStore((s) => s.isRoot);
  const daemons = useStore((s) => s.daemons);
  const agents = useStore((s) => s.agents);
  const self = daemons.find((d) => d.host === host);

  const [name, setName] = useState(self?.displayName ?? host);
  const [alias, setAlias] = useState("");
  const hostAliases = removableHostAliases(self);
  const [models, setModels] = useState<string[]>();
  const [model, setModel] = useState("");
  const [router, setRouter] = useState<{ router: string; model?: string; error?: string }>();
  const baristas = useBaristaRows(closing);
  const [edits, setEdits] = useState<Record<string, string>>({});
  const [hostEdits, setHostEdits] = useState<Record<string, string>>({});
  const [remoteAliases, setRemoteAliases] = useState<Record<string, string>>({});
  const [dir, setDir] = useState("");
  const [agentKind, setAgentKind] = useState("pi");
  const [write, setWrite] = useState(false);
  const [conn, setConn] = useState<Awaited<ReturnType<typeof api.settings>>>();
  const [joinCopied, setJoinCopied] = useState<string | null>(null);
  const [joinCmd, setJoinCmd] = useState<import("../join.ts").JoinCommand>();
  const [rt, setRt] = useState<RuntimeConfig>();
  const [advertise, setAdvertise] = useState("");
  const [retention, setRetention] = useState("");
  const [checks, setChecks] = useState<DoctorCheck[]>();
  const [upd, setUpd] = useState<Awaited<ReturnType<typeof api.update>>>();
  const [busy, setBusy] = useState<string>();
  const [baristaBusy, setBaristaBusy] = useState<string>();
  const baristaAction = useRef(false);
  const [notice, setNotice] = useState<string>();
  const [error, setError] = useState<string>();

  useEffect(() => {
    setName(self?.displayName ?? host);
  }, [self?.displayName, host]);

  useEffect(() => {
    if (!rt) return;
    setAdvertise(rt.advertise ?? "");
    setRetention(rt.retention?.days ? String(rt.retention.days) : "");
  }, [rt?.advertise, rt?.retention?.days]);

  useEffect(() => {
    api
      .health()
      .then((h) => {
        setRouter(h);
        setModel(h.model ?? "");
      })
      .catch((e) => setError(t.settingsLoadFailed((e as Error).message)));
    api
      .routerModels()
      .then((r) => setModels(r.models))
      .catch(() => setModels([]));
    api
      .settings()
      .then((c) => {
        setConn(c);
        if (c.join && c.token) api.joinCommand().then(setJoinCmd).catch(() => setJoinCmd(undefined));
      })
      .catch(() => setConn(undefined));
    api
      .config()
      .then(setRt)
      .catch(() => setRt(undefined));
    api
      .doctor()
      .then((d) => setChecks(d.checks))
      .catch(() => setChecks(undefined));
    api
      .update()
      .then(setUpd)
      .catch(() => setUpd(undefined));
  }, []);

  const run = async (key: string, fn: () => Promise<string | void>, setPending = setBusy) => {
    setPending(key);
    setError(undefined);
    setNotice(undefined);
    try {
      const msg = await fn();
      if (msg) setNotice(msg);
      await refreshStore();
      api.config().then(setRt).catch(() => {});
      api.doctor().then((d) => setChecks(d.checks)).catch(() => {});
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setPending(undefined);
    }
  };

  const saveHost = () =>
    void run("host", async () => {
      await api.setHostIdentity(name.trim() || host, []);
      return t.settingsSaved;
    });

  const addHostAlias = () =>
    void run("host", async () => {
      const a = alias.trim();
      if (!a) return;
      await api.setHostIdentity(undefined, [a]);
      setAlias("");
      return t.settingsSaved;
    });

  const removeHostAlias = (a: string) =>
    void run("host", async () => {
      await api.setHostIdentity(undefined, [], [a]);
      return t.settingsSaved;
    });

  const removeAgentAlias = (address: string, a: string) =>
    void run(`agent:${address}`, async () => {
      await api.removeAgentAlias(address, a);
      return t.settingsSaved;
    });

  const addRemoteHostAlias = (host: string, a: string) =>
    void run(`host:${host}`, async () => {
      const x = a.trim();
      if (!x) return;
      await api.renameHost(host, undefined, [x]);
      setRemoteAliases((m) => ({ ...m, [host]: "" }));
      return t.settingsSaved;
    });

  const removeRemoteHostAlias = (host: string, a: string) =>
    void run(`host:${host}`, async () => {
      await api.renameHost(host, undefined, [], [a]);
      return t.settingsSaved;
    });

  const saveNetwork = () =>
    void run("config", async () => {
      const days = retention.trim() ? Number(retention) : null;
      if (days !== null && (!Number.isInteger(days) || days < 1)) throw new Error(t.settingsRetentionInvalid);
      await api.saveConfig({ advertise: advertise.trim() || null, retentionDays: days });
      return t.settingsRestartRequired;
    });

  const applyModel = () =>
    void run("router", async () => {
      const r = await api.setRouterModel(model.trim() || null);
      setRouter(r);
      if (!r.ok) throw new Error(r.error ?? "router was not applied");
      return t.settingsApplied(`router: ${r.router}${r.model ? ` (${r.model})` : ""}`);
    });

  const renameAgent = (address: string, aliasOnly: boolean) =>
    void run(`agent:${address}`, async () => {
      const value = (edits[address] ?? "").trim();
      if (!value) return;
      if (aliasOnly) await api.aliasAgent(address, value);
      else await api.renameAgent(address, value);
      setEdits((e) => ({ ...e, [address]: "" }));
      return t.settingsSaved;
    });

  // Start and stop both refresh this list; do not let a slower response replace a newer one.
  const runBarista = (key: string, fn: () => Promise<string | void>) => {
    if (baristaAction.current) return;
    baristaAction.current = true;
    baristas.pause();
    void run(key, fn, setBaristaBusy).finally(() => {
      baristaAction.current = false;
      baristas.resume();
    });
  };

  const stopBarista = (key: string, worker: BaristaInfo, dir: string, member?: string) =>
    runBarista(key, async () => {
      const { stopped } = await api.stopBarista(dir, member);
      if (!stopped) throw new Error(t.settingsBaristaNotStopped);
      // The receipt acknowledges retirement of the supervised worker. Refresh is independent.
      baristas.setRows((rows) => rows?.filter((row) => baristaKey(row) !== baristaKey(worker)));
      return t.settingsBaristaStopRequested;
    });

  const startBarista = () =>
    runBarista("startBarista", async () => {
      const target = dir.trim();
      if (!target) return;
      // #469: the page always names the runtime, so it starts here as chosen (a bare dir would resume
      // the agent as it last ran, possibly elsewhere). pi and omp run read-only from the page.
      const agent = agentKind as "pi" | "omp" | "codex" | "claude";
      await api.startBarista({ dir: target, agent, ...(write && (agent === "codex" || agent === "claude") ? { access: "workspace-write" as const } : {}) });
      return t.settingsBaristaStartRequested;
    });

  const renameHost = (host: string) =>
    void run(`host:${host}`, async () => {
      const value = (hostEdits[host] ?? "").trim();
      if (!value) return;
      await api.renameHost(host, value);
      setHostEdits((x) => ({ ...x, [host]: "" }));
      return t.settingsSaved;
    });

  const agentList = Object.values(agents).sort((a, b) => a.address.localeCompare(b.address));
  const agentAddress = agentAddressFormatter(daemons, agentList);
  const routerText = router ? `${router.router}${router.model ? ` (${router.model})` : ""}` : "…";
  const baristaLabels = new Map<string, number>();
  const baristaRows = baristas.rows?.map((barista) => {
    const { rosterDir, member } = barista;
    const target = rosterDir && member ? { dir: rosterDir, member } : { dir: barista.dir, member: undefined };
    const label = target.member ? `${target.dir.split(/[\\/]/).filter(Boolean).at(-1) ?? target.dir}/${target.member}` : target.dir;
    baristaLabels.set(label, (baristaLabels.get(label) ?? 0) + 1);
    const key = `barista:${baristaKey(barista)}`;
    return { barista, target, key, label };
  });
  const baristaPending = baristaBusy !== undefined;

  // #310: every section body, keyed by the id in SETTINGS_SECTIONS. A section that is not shown right
  // now (no pending config, no health report yet, no join info) is left out of the contents too.
  const bodies: Partial<Record<SettingsSectionId, ReactNode>> = {
    "settings-this-machine": (
      <>
          <p className="mt-1 mb-2.5 text-xs text-muted">{t.settingsThisMachineDesc}</p>
          <div className="flex items-end gap-2">
            <label className="flex min-w-0 flex-1 flex-col gap-1 text-xs text-muted">
              {t.settingsDisplayName}
              <input value={name} onChange={(e) => setName(e.target.value)} />
            </label>
            <button type="button" className="btn-sm" aria-busy={busy === "host"} disabled={!name.trim()} onClick={saveHost}>
              {t.settingsSave}
            </button>
          </div>
          <div className="mt-2 flex flex-wrap items-center gap-1.5">
            {hostAliases.map((a) => (
              <span key={a} className="kind-tag">
                {a}
                <button type="button" className="ml-1 text-muted" aria-label={`${t.removeAlias} ${a}`} disabled={busy === "host"} onClick={() => removeHostAlias(a)}>
                  ×
                </button>
              </span>
            ))}
            <input
              className="!min-h-0 w-24 !py-0.5 !text-xs"
              placeholder={t.settingsAliasPh}
              value={alias}
              onChange={(e) => setAlias(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && alias.trim()) {
                  e.preventDefault();
                  addHostAlias();
                }
              }}
            />
            <button type="button" className="btn-sm" disabled={!alias.trim() || busy === "host"} onClick={addHostAlias}>
              {t.settingsAddAlias}
            </button>
            <span className="hint w-full">{t.settingsAliasKept}</span>
          </div>
      </>
    ),
    "settings-network": (
      <>
          <p className="mt-1 mb-2.5 text-xs text-muted">{t.settingsNetworkDesc}</p>
          <div className="flex flex-col gap-2">
            <label className="flex flex-col gap-1 text-xs text-muted">
              {t.settingsAdvertise}
              <input value={advertise} placeholder={t.settingsAdvertisePh} onChange={(e) => setAdvertise(e.target.value)} />
            </label>
            <label className="flex flex-col gap-1 text-xs text-muted">
              {t.settingsRetention}
              <input type="number" min={1} value={retention} placeholder={t.settingsRetentionPh} onChange={(e) => setRetention(e.target.value)} />
            </label>
            <button type="button" className="btn-sm self-start" aria-busy={busy === "config"} onClick={saveNetwork}>
              {t.settingsSave}
            </button>
          </div>
      </>
    ),
    "encrypted-access": <EncryptedAccess />,
    // Spec 2026-12-19 one person §4.2: whether this browser acts as the person on this Home.
    "settings-this-browser": <ThisBrowser />,
    "settings-agents": (
      <>
          <p className="mt-1 mb-2.5 text-xs text-muted">{t.settingsAgentsDesc}</p>
          {agentList.map((a) => (
            <div key={a.agentId} className="flex flex-col gap-1.5 border-t border-line py-2 first:border-t-0">
              <div className="flex items-center justify-between gap-2">
                <div className="flex min-w-0 flex-col">
                  <b className="truncate text-sm text-fg-strong">{agentLabel(a, daemons)}</b>
                  <span className="mono truncate text-[11px] text-muted" title={a.address}>
                    {agentAddress(a)}
                  </span>
                  {removableAgentAliases(a).length > 0 && (
                    <span className="mt-1 flex flex-wrap gap-1">
                      {removableAgentAliases(a).map((x) => (
                        <span key={x} className="kind-tag">
                          {x}
                          <button type="button" className="ml-1 text-muted" aria-label={`${t.removeAlias} ${x}`} disabled={busy === `agent:${a.address}`} onClick={() => removeAgentAlias(a.address, x)}>
                            ×
                          </button>
                        </span>
                      ))}
                    </span>
                  )}
                </div>
                {a.host !== host && !isRoot && <span className="hint">{t.settingsRootOnly}</span>}
              </div>
              <div className="flex items-center gap-1.5">
                <input
                  className="!min-h-0 min-w-0 flex-1 !py-1 !text-xs"
                  placeholder={t.settingsNewName}
                  value={edits[a.address] ?? ""}
                  onChange={(e) => setEdits((x) => ({ ...x, [a.address]: e.target.value }))}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") {
                      e.preventDefault();
                      renameAgent(a.address, false);
                    }
                  }}
                />
                <button type="button" className="btn-sm" aria-busy={busy === `agent:${a.address}`} disabled={!(edits[a.address] ?? "").trim()} onClick={() => renameAgent(a.address, false)}>
                  {t.settingsRename}
                </button>
                <button type="button" className="btn-sm" disabled={!(edits[a.address] ?? "").trim()} onClick={() => renameAgent(a.address, true)}>
                  {t.settingsAlias}
                </button>
              </div>
            </div>
          ))}
      </>
    ),
    "settings-baristas": (
      <>
          <p className="mt-1 mb-2.5 text-xs text-muted">{t.settingsBaristasDesc}</p>
          {baristas.readFailed && <div className="hint" role="alert">{t.settingsBaristasUnreadable}</div>}
          {baristaRows === undefined ? (
            !baristas.readFailed && <div className="hint">{t.loading}</div>
          ) : baristaRows.length === 0 ? (
            !baristas.readFailed && <div className="hint">{t.settingsNoBaristas}</div>
          ) : (
            baristaRows.map(({ barista, target, key, label }) => {
              const ambiguous = target.member && (baristaLabels.get(label) ?? 0) > 1;
              const display = ambiguous ? `${label} (${target.dir})` : label;
              return (
                <div key={key} className="flex items-center gap-2 border-t border-line py-2 first:border-t-0">
                  <div className="flex min-w-0 flex-1 flex-col">
                    <b className={`${ambiguous ? "break-all" : "truncate"} text-sm text-fg-strong`} title={target.dir}>{display}</b>
                    <span className="text-[11px] text-muted">
                      {barista.agent} · {barista.startup ? t.settingsWorkerStates[barista.startup.phase] : barista.running ? t.settingsWorkerProcessRunning : t.settingsWorkerUnknown}
                    </span>
                  </div>
                  <button type="button" className="btn-sm btn-danger" aria-label={`${t.settingsStop} ${display}`} aria-busy={baristaBusy === key} disabled={(!barista.startup && !barista.running) || baristaPending} onClick={() => stopBarista(key, barista, target.dir, target.member)}>
                    {t.settingsStop}
                  </button>
                </div>
              );
            })
          )}
      </>
    ),
    "settings-barista-start": (
      <>
          <p className="mt-1 mb-2.5 text-xs text-muted">{t.settingsStartDesc}</p>
          <div className="flex items-end gap-2">
            <label className="flex min-w-0 flex-1 flex-col gap-1 text-xs text-muted">
              {t.settingsDir}
              <input value={dir} placeholder={t.settingsDirPh} onChange={(e) => setDir(e.target.value)} />
            </label>
            <label className="flex w-24 flex-col gap-1 text-xs text-muted">
              {t.settingsAgent}
              <select value={agentKind} onChange={(e) => setAgentKind(e.target.value)}>
                <option value="pi">pi</option>
                <option value="omp">omp</option>
                <option value="codex">codex</option>
                <option value="claude">claude</option>
              </select>
            </label>
            <button type="button" className="btn-sm" aria-busy={baristaBusy === "startBarista"} disabled={!dir.trim() || baristaPending} onClick={startBarista}>
              {t.settingsStart}
            </button>
          </div>
          {(agentKind === "codex" || agentKind === "claude") && (
            <label className="mt-2 flex items-center gap-2 text-xs text-muted">
              <input type="checkbox" className="!min-h-0" checked={write} onChange={(e) => setWrite(e.target.checked)} />
              {t.settingsAllowWrite}
            </label>
          )}
      </>
    ),
    "settings-routing": (
      <>
          <p className="mt-1 mb-2.5 text-xs text-muted">{t.settingsRoutingDesc}</p>
          <div className="flex items-end gap-2">
            <label className="flex min-w-0 flex-1 flex-col gap-1 text-xs text-muted">
              {t.settingsModel}
              <select value={model} onChange={(e) => setModel(e.target.value)}>
                <option value="">rules</option>
                {models === undefined && <option disabled>{t.loading}</option>}
                {models?.length === 0 && <option disabled>{t.settingsNoModels}</option>}
                {models?.map((m) => (
                  <option key={m} value={m}>
                    {m}
                  </option>
                ))}
                {model && !models?.includes(model) && <option value={model}>{model}</option>}
              </select>
            </label>
            <button type="button" className="btn-sm" aria-busy={busy === "router"} onClick={applyModel}>
              {t.settingsApply}
            </button>
          </div>
          <div className="mt-2 flex flex-wrap items-center gap-2 text-xs text-muted">
            <Pill tone={router?.error ? "warn" : "ok"}>{t.settingsRunning(routerText)}</Pill>
            {router?.error && <span className="text-warn">{t.settingsRouterError(router.error)}</span>}
          </div>
      </>
    ),
    "settings-machines": (
      <>
          <p className="mt-1 mb-2.5 text-xs text-muted">{t.settingsMachinesDesc}</p>
          {daemons.map((d) => (
            <div key={d.host} className="flex flex-col gap-1.5 border-t border-line py-2 first:border-t-0">
              <div className="flex items-center justify-between gap-2">
                <div className="flex min-w-0 flex-col">
                  <b className="truncate text-sm text-fg-strong">{d.displayName ?? d.host}</b>
                  <span className="mono truncate text-[11px] text-muted">{d.host}</span>
                </div>
                <span className={`text-[11px] ${d.online ? "text-ok" : "text-muted"}`}>{d.online ? t.online : t.mOffline}</span>
              </div>
              {d.host !== host && isRoot && (
                <div className="flex items-center gap-1.5">
                  <input
                    className="!min-h-0 min-w-0 flex-1 !py-1 !text-xs"
                    placeholder={t.settingsNewName}
                    value={hostEdits[d.host] ?? ""}
                    onChange={(e) => setHostEdits((x) => ({ ...x, [d.host]: e.target.value }))}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") {
                        e.preventDefault();
                        renameHost(d.host);
                      }
                    }}
                  />
                  <button type="button" className="btn-sm" aria-busy={busy === `host:${d.host}`} disabled={!(hostEdits[d.host] ?? "").trim()} onClick={() => renameHost(d.host)}>
                    {t.settingsRename}
                  </button>
                </div>
              )}
              {d.host !== host && isRoot && (
                <div className="flex flex-wrap items-center gap-1.5">
                  {removableHostAliases(d).map((a) => (
                    <span key={a} className="kind-tag">
                      {a}
                      <button type="button" className="ml-1 text-muted" aria-label={`${t.removeAlias} ${a}`} disabled={busy === `host:${d.host}`} onClick={() => removeRemoteHostAlias(d.host, a)}>
                        ×
                      </button>
                    </span>
                  ))}
                  <input
                    className="!min-h-0 w-24 !py-0.5 !text-xs"
                    placeholder={t.settingsAliasPh}
                    value={remoteAliases[d.host] ?? ""}
                    onChange={(e) => setRemoteAliases((m) => ({ ...m, [d.host]: e.target.value }))}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" && (remoteAliases[d.host] ?? "").trim()) {
                        e.preventDefault();
                        addRemoteHostAlias(d.host, remoteAliases[d.host] ?? "");
                      }
                    }}
                  />
                  <button
                    type="button"
                    className="btn-sm"
                    disabled={!(remoteAliases[d.host] ?? "").trim() || busy === `host:${d.host}`}
                    onClick={() => addRemoteHostAlias(d.host, remoteAliases[d.host] ?? "")}
                  >
                    {t.settingsAddAlias}
                  </button>
                </div>
              )}
              {d.host !== host && !isRoot && <span className="hint">{t.settingsRootOnly}</span>}
            </div>
          ))}
      </>
    ),
    "settings-join": conn?.join ? (
      <details>
        <summary className="cursor-pointer text-xs text-muted">{t.settingsJoinShow}</summary>
            {(() => {
              // #247: on this machine, prefer the command the Root actually minted (real token, real
              // invite). Another device, or a Root without the operator credential, gets the template
              // plus the exact step that produces a code — never a placeholder pretending to run.
              const cmds = joinCmd && joinCmd.commands.length ? joinCmd.commands : joinCommands(conn.join);
              // #247: the copy follows the state. One block is either a runnable command or a
              // template, never both — that contradiction is what confused the tester.
              const plan = joinCopyPlan({ commands: cmds, minted: !!(joinCmd && joinCmd.commands.length), needsInvite: joinCmd?.needsInvite, inviteOneUse: joinCmd?.inviteOneUse });
              return (
                <div className="flex flex-col gap-2 text-xs">
                  <p className="m-0 text-muted">{plan.runnable ? t.settingsJoinRunnableDesc : t.settingsJoinDesc}</p>
                  {plan.runnable && joinCmd?.inviteExpiresAt ? (
                    <span className="text-muted">{(plan.inviteOneUse ? t.settingsJoinInviteReadyFirst : t.settingsJoinInviteReady)(new Date(joinCmd.inviteExpiresAt).toLocaleTimeString())}</span>
                  ) : (
                    <div className="flex flex-col gap-1">
                      <span className="text-muted">{t.settingsJoinToken}</span>
                      {conn.join?.rootHostId && <span className="text-muted">{t.settingsJoinInvite}</span>}
                    </div>
                  )}
                  {joinCmd?.needsInvite && !conn.token && <span className="text-warn">{t.settingsJoinNeedsLocal}</span>}
                  {cmds.length > 1 && <p className="m-0 text-muted">{t.settingsJoinMany(cmds.length)}</p>}
                  {cmds.map((cmd) => (
                    <div key={cmd} className="well flex flex-col gap-2">
                      <span className="text-muted">{t.settingsJoinRunOn}</span>
                      <code className="mono break-all text-fg-strong">{cmd}</code>
                      {/* #247: a later address does not carry the one-use invite; say so per command. */}
                      {plan.runnable && !cmd.includes("--invite") && <span className="text-warn">{t.settingsJoinCommandNeedsInvite}</span>}
                      <div className="flex items-center justify-end">
                        <button
                          type="button"
                          className="btn-sm shrink-0 whitespace-nowrap"
                          onClick={() => {
                            void navigator.clipboard?.writeText(cmd).then(() => setJoinCopied(cmd), () => {});
                          }}
                        >
                          {joinCopied === cmd ? t.copied : t.settingsJoinCopy}
                        </button>
                      </div>
                    </div>
                  ))}
                  {plan.template && <span className="text-muted">{t.settingsJoinTemplate}</span>}
                  {/* #247: several addresses share ONE one-use invite; say so where the list is. */}
                  {plan.inviteOneUse && <span className="text-warn">{t.settingsJoinInviteOneUse(cmds.length)}</span>}
                  {cmds.length > 1 && <span className="text-muted">{t.settingsJoinAdvertise}</span>}
                </div>
              );
            })()}
      </details>
    ) : conn?.joinUnavailable === "tls_required" ? (
      <p className="m-0 text-xs text-muted">{t.settingsJoinRequiresTls}</p>
    ) : conn?.joinUnavailable === "join_address_unavailable" ? (
      <div className="flex flex-col gap-1 text-xs text-muted">
        <p className="m-0">{conn.joinAddressProblem?.detail ?? t.settingsJoinAddressUnavailable}</p>
        {conn.joinAddressProblem?.next && <span>next: {conn.joinAddressProblem.next}</span>}
      </div>
    ) : undefined,
    "settings-connection": (
      <>
          <p className="mt-1 mb-2 text-xs text-muted">{t.settingsRestartDesc}</p>
          <div className="well flex flex-col gap-1.5 text-xs">
            <div className="flex items-center justify-between gap-3">
              <span className="text-muted">{t.settingsRoot}</span>
              <span className="mono truncate text-fg-strong">{conn ? (isRoot ? "self" : (conn.root ?? "mDNS")) : t.settingsLoading}</span>
            </div>
            <div className="flex items-center justify-between gap-3">
              <span className="text-muted">{t.settingsToken}</span>
              <span className="mono truncate text-fg-strong">{conn ? (conn.tokenSet ? (conn.token ?? conn.tokenHint) : t.settingsTokenNotSet) : t.settingsLoading}</span>
            </div>
            {/* #249: the join command needs the real token; on this machine it is one click away. */}
            {conn?.token && (
              <button type="button" className="btn-sm self-start" onClick={() => { void navigator.clipboard?.writeText(conn.token!).then(() => setNotice(t.copied), () => {}); }}>
                {t.settingsCopyToken}
              </button>
            )}
          </div>
          <div className="mt-2"><CommandLine cmd="cafe daemon restart" /></div>
          {token && (
            <div className="mt-3 flex flex-col gap-1.5">
              <p className="m-0 text-xs text-muted">{t.settingsForgetTokenDesc}</p>
              <button type="button" className="btn-sm self-start" onClick={forgetToken}>
                {t.settingsForgetToken}
              </button>
            </div>
          )}
      </>
    ),
    "settings-health": checks && checks.length > 0 ? (
      <>
        <p className="mt-1 mb-2.5 text-xs text-muted">{t.settingsHealthDesc}</p>
        <details open={checks.some((c) => c.level === "fail")}>
          <summary className={`cursor-pointer text-xs ${checks.some((c) => c.level === "fail") ? "text-danger" : "text-muted"}`}>
            {t.settingsHealthSummary(checks.length, checks.filter((c) => c.level !== "ok").length)}
          </summary>
            <div className="well flex flex-col gap-2 text-xs">
              {checks.map((c) => (
                <div key={c.name} className="flex flex-col gap-0.5 border-t border-line py-1.5 first:border-t-0 first:pt-0">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <b className="mono text-fg-strong">{c.name}</b>
                    <Pill tone={c.level === "ok" ? "ok" : c.level === "warn" ? "warn" : "danger"}>
                      {c.level === "ok" ? t.settingsHealthOk : c.level === "warn" ? t.settingsHealthWarn : t.settingsHealthFail}
                    </Pill>
                  </div>
                  <div className="text-muted">{c.detail}</div>
                  {c.next && <div className="mono text-warn">{c.next}</div>}
                </div>
              ))}
            </div>
        </details>
      </>
    ) : undefined,
    "settings-pending": rt && rt.pending.length > 0 ? (
      <div data-testid="pending-config">
            <p className="mt-1 mb-2.5 text-xs text-muted">{t.settingsPendingDesc}</p>
            <div className="well flex flex-col gap-2 text-xs">
              {rt.pending.map((p) => (
                <div key={p.key} className="flex flex-col gap-1">
                  <div className="flex flex-wrap items-baseline justify-between gap-2">
                    <b className="text-fg-strong">{t.settingsPendingFields[p.key] ?? p.key}</b>
                    <span className="mono text-muted">{t.settingsPendingValue(show(p.running, t.settingsNotSet), show(p.file, t.settingsNotSet))}</span>
                  </div>
                  <div className="mono text-warn">{p.mode === "hot" ? t.settingsPendingHot : t.settingsPendingRestart}</div>
                </div>
              ))}
            </div>
      </div>
    ) : undefined,
    "settings-update": (
      <>
        <p className="mt-1 mb-2.5 text-xs text-muted">{t.settingsUpdateDesc}</p>
        <div className="well flex flex-col gap-1 p-2 text-xs">
          <div>{t.updateCurrent}: {upd?.current ?? "—"}</div>
          <div>{t.updateLastGood}: {upd?.lastGood ?? "—"}</div>
          <div>{t.updatePending}: {upd?.pending ?? "—"}</div>
          <div>{t.updateRunning}: {upd?.running?.version ?? "—"}</div>
          {upd?.log?.length ? (
            <div className={upd.log.at(-1)!.ok ? "text-ok" : "text-danger"}>
              {t.updateLast}: {upd.log.at(-1)!.action} · {upd.log.at(-1)!.ok ? t.updateLastOk : (upd.log.at(-1)!.error ?? t.updateLastFailed)}
            </div>
          ) : null}
        </div>
        {/* #310: commands are copyable and never wrap mid-token. */}
        <div className="mt-2 flex flex-col gap-1.5">
          {UPDATE_COMMANDS.map((cmd) => <CommandLine key={cmd} cmd={cmd} />)}
        </div>
      </>
    ),
  };
  const layout = settingsLayout((id) => bodies[id] !== undefined);

  return (
    <aside aria-label={t.settingsTitle} className={`settings-drawer fixed inset-y-0 right-0 z-40 flex w-[min(560px,100vw)] min-[1280px]:w-[min(760px,100vw)] flex-col border-l border-line bg-page shadow-float ${closing ? "is-closing" : ""}`}>
      <div className="flex items-center gap-2 border-b border-line px-4 py-3">
        <button type="button" className="iconbtn" aria-label={t.settingsTitle} onClick={onClose}>
          ✕
        </button>
        <div className="min-w-0">
          <div className="text-sm font-semibold text-fg-strong">{t.settingsTitle}</div>
          <div className="mono text-[11px] text-muted">{t.settingsSub}</div>
        </div>
      </div>

      {/* #246/#310: the contents are built from the same list as the sections, grouped the same way. */}
      <nav aria-label={t.settingsContents} className="flex flex-wrap gap-x-3 gap-y-1.5 border-b border-line px-3 py-2">
        {layout.map((g) => (
          <div key={g.id} className="flex flex-wrap items-center gap-1">
            <span className="mr-0.5 text-[11px] font-semibold text-muted">{t[g.label]}</span>
            {g.sections.map((s) => (
              <button
                key={s.id}
                type="button"
                className="chip px-2 py-1 text-[11px]"
                onClick={() => document.getElementById(s.id)?.scrollIntoView({ block: "start" })}
              >
                {t[s.label]}
              </button>
            ))}
          </div>
        ))}
      </nav>

      <div className="min-h-0 flex-1 overflow-y-auto px-4 py-4">
        {notice && (
          <div role="status" className="well mb-3 text-sm" data-tone="ok">
            {notice}
          </div>
        )}
        {error && (
          <div role="alert" className="well mb-3 text-sm" data-tone="danger">
            {error}
          </div>
        )}

        {layout.map((g) => (
          <div key={g.id} role="group" aria-labelledby={`settings-group-${g.id}`} className="mb-6 last:mb-0">
            <div className="mb-2 flex flex-wrap items-baseline gap-2">
              <h2 id={`settings-group-${g.id}`} className="m-0 text-base font-semibold text-fg-strong">{t[g.label]}</h2>
              {g.readOnly && <span className="kind-tag">{t.settingsReadOnly}</span>}
              {g.readOnly && <span className="text-xs text-muted">{t.settingsReadOnlyHint}</span>}
            </div>
            <div className={`rounded-card border px-4 ${g.readOnly ? "border-dashed border-line bg-transparent" : "border-line bg-card"}`}>
              {g.sections.map((s) => (
                <section key={s.id} id={s.id} ref={s.id === "settings-baristas" ? baristas.section : undefined} className="scroll-mt-3 border-t border-line py-4 first:border-t-0">
                  <h3 className={`m-0 text-sm font-semibold ${g.readOnly ? "text-fg" : "text-fg-strong"}`}>{t[s.label]}</h3>
                  {bodies[s.id]}
                </section>
              ))}
            </div>
          </div>
        ))}
      </div>

      <div className="flex justify-end gap-2 border-t border-line bg-card px-4 py-3">
        {/* #246: every setting takes effect immediately, so there is no draft to cancel — one Close. */}
        <button type="button" className="btn-primary" onClick={onClose}>
          {t.settingsClose}
        </button>
      </div>
    </aside>
  );
}

const UPDATE_COMMANDS = ["cafe update status", "cafe update apply --file <tgz>", "cafe update rollback"];

/** #310: one command on one line (scrolls sideways if it must), with a copy button. */
function CommandLine({ cmd }: { cmd: string }) {
  const t = useT();
  const [copied, setCopied] = useState(false);
  return (
    <div className="flex items-center gap-2">
      <code className="mono min-w-0 flex-1 overflow-x-auto whitespace-nowrap rounded-inset bg-well px-2 py-1 text-xs text-fg-strong">{cmd}</code>
      <button type="button" className="btn-sm shrink-0 whitespace-nowrap" onClick={() => void navigator.clipboard?.writeText(cmd).then(() => setCopied(true), () => {})}>
        {copied ? t.copied : t.copyCommand}
      </button>
    </div>
  );
}

/** Spec 2026-12-19 one person §4.2: this browser's link to the person on this Home, and how to change it. */
function ThisBrowser() {
  const t = useT();
  const keyless = useStore((s) => s.inbox?.keyless === true);
  const linked = useStore((s) => s.ownerLinked);
  if (keyless) return <p className="mt-1 text-xs text-muted">{t.settingsBrowserKeyless}</p>;
  return linked ? (
    <div className="mt-1 flex flex-col gap-1.5">
      <p className="m-0 text-xs text-muted">{t.settingsBrowserLinked}</p>
      <button type="button" className="btn-sm self-start" onClick={() => void unlinkBrowser()}>{t.settingsBrowserUnlink}</button>
    </div>
  ) : (
    <div className="mt-1 flex flex-col gap-1.5">
      <p className="m-0 text-xs text-muted">{t.settingsBrowserNotLinked}</p>
      <CommandLine cmd="cafe web" />
    </div>
  );
}
