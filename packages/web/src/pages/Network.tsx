import { useEffect, useRef, useState } from "react";
import { canForget, forgetNote, hostFailure, hostStatus, savedAddressNote, testNote } from "../hostReason.ts";
import { onlineVersions } from "@cafe/protocol/version";
import { ago, useT } from "../i18n.ts";
import { useNow } from "../format.ts";
import { api } from "../api.ts";
import { hostLabel } from "../display.ts";
import { hubLinkOf, refreshStore, useStore } from "../store.ts";
import { Disclosure, Empty, Facts, PageHeader, Pill } from "../ui/bits.tsx";

export function NetworkPage() {
  const t = useT();
  const now = useNow();
  const daemons = useStore((s) => s.daemons);
  const host = useStore((s) => s.host);
  const isRoot = useStore((s) => s.isRoot);
  const router = useStore((s) => s.router);
  const version = useStore((s) => s.registryVersion);
  const hub = useStore((s) => hubLinkOf(s).kind);
  const refusal = useStore((s) => s.rootRefusal);
  const agents = useStore((s) => s.agents);
  const threads = useStore((s) => s.threads);
  const [debug, setDebug] = useState(false);
  const [busy, setBusy] = useState<string>();
  const [editing, setEditing] = useState<Record<string, string>>({});
  const [editingAddr, setEditingAddr] = useState<Record<string, string>>({});
  const [note, setNote] = useState<Record<string, { text: string; ok: boolean; warn?: boolean }>>({});
  // v4-8: "Remove" asks once inline (no modal) before forgetting an offline machine.
  const [confirmForget, setConfirmForget] = useState<string>();
  // The note of a removed machine has no card left to sit on; it shows above the grid.
  const [removed, setRemoved] = useState<string>();
  // Bumped by a removal, so the list of removed machines below reloads.
  const [removals, setRemovals] = useState(0);

  const run = async (key: string, fn: () => Promise<void>) => {
    setBusy(key);
    try {
      await fn();
    } catch (err) {
      setNote((n) => ({ ...n, [key.split(":")[1]!]: { text: (err as Error).message, ok: false } }));
    } finally {
      setBusy(undefined);
    }
  };
  const test = (h: string) =>
    run(`test:${h}`, async () => {
      const r = await api.testHost(h);
      const n2 = testNote(t, r);
      setNote((n) => ({ ...n, [h]: { text: n2.text, ok: n2.tone !== "danger", ...(n2.tone === "warn" ? { warn: true } : {}) } }));
    });
  const reconnect = (h: string) =>
    run(`reconnect:${h}`, async () => {
      const r = await api.reconnectHost(h);
      await refreshStore();
      setNote((n) => ({ ...n, [h]: r.online ? { text: t.hostReachable, ok: true } : { text: hostFailure(t, r), ok: false } }));
    });
  const rename = (h: string, self: boolean) =>
    run(`rename:${h}`, async () => {
      const name = (editing[h] ?? "").trim();
      if (!name) return;
      if (self) await api.setHostIdentity(name, []);
      else await api.renameHost(h, name);
      setEditing((e) => ({ ...e, [h]: "" }));
      await refreshStore();
      setNote((n) => ({ ...n, [h]: { text: t.settingsSaved, ok: true } }));
    });
  const saveAddress = (h: string) =>
    run(`addr:${h}`, async () => {
      const url = (editingAddr[h] ?? "").trim();
      if (!url) return;
      const saved = await api.setHostAddress(h, url);
      setEditingAddr((e) => ({ ...e, [h]: undefined as unknown as string }));
      await refreshStore();
      setNote((n) => ({ ...n, [h]: savedAddressNote(t, saved) }));
    });
  const forgetHost = (h: string) =>
    run(`forget:${h}`, async () => {
      setConfirmForget(undefined);
      const r = await api.forgetHost(h);
      await refreshStore();
      setRemoved(forgetNote(t, r).text);
      setRemovals((n) => n + 1);
    });
  const copyCli = (h: string, self: boolean) => {
    const cmd = self ? "cafe daemon status" : `cafe root test ${h}`;
    void navigator.clipboard?.writeText(cmd).then(() => setNote((n) => ({ ...n, [h]: { text: `${t.copied}: ${cmd}`, ok: true } })));
  };

  const sorted = [...daemons].sort((a, b) => Number(b.host === host) - Number(a.host === host) || Number(b.isRoot) - Number(a.isRoot) || a.host.localeCompare(b.host));
  const self = daemons.find((d) => d.host === host);
  const anyFile = threads.find((m) => m.file)?.file;
  const dataDir = anyFile ? anyFile.replace(/\/[^/]+\/[^/]+$/, "/") : "~/.cafe/sessions/";
  // Reference release: the hub's, else this machine's. Machines on another release are marked.
  const target = (daemons.find((d) => d.isRoot && d.online) ?? self)?.version;
  const mixed = onlineVersions(daemons).length > 1;
  const versionList = daemons
    .filter((d) => d.online)
    .map((d) => `${!d.isRoot || d.host !== "root" ? d.host : t.hub} ${d.version ?? t.versionUnknown}`)
    .join(" · ");
  const count = (h: string) => Object.values(agents).filter((a) => a.host === h && a.role === "barista" && a.status !== "offline").length;

  return (
    <>
      <PageHeader title={t.networkTitle} sub={t.networkSub} />
      <div className="well px-4 py-3 text-sm leading-relaxed text-fg">{hub === "local" ? t.networkLocalOnly : t.networkExplain}</div>
      {hub === "offline" && (
        <div role="status" className="well text-sm" data-tone="warn">
          {t.hubOfflineWarn}
        </div>
      )}
      {hub === "refused" && refusal && (
        <div role="alert" className="well flex flex-col gap-1.5 text-sm" data-tone="danger">
          <b>{t.hubRefusedTitle}</b>
          <span>{t.hubRefusedBody(refusal.message)}</span>
          {refusal.next && <code className="mono break-all text-xs text-fg-strong">{refusal.next}</code>}
        </div>
      )}
      {mixed && (
        <div role="status" className="well flex flex-col gap-1 text-sm" data-tone="warn">
          <b>{t.versionsDiffer}</b>
          <span>{t.versionsDifferBody(versionList, target ?? "latest")}</span>
        </div>
      )}
      {hub === "online" && <div className="hint">{t.childView}</div>}
      {removed && (
        <div role="status" className="text-sm text-ok">
          {removed}
        </div>
      )}
      {sorted.length === 0 ? (
        <Empty>—</Empty>
      ) : (
        <div className="grid grid-cols-[repeat(auto-fill,minmax(280px,1fr))] gap-3">
          {sorted.map((d) => {
            const isThis = d.host === host;
            // A child daemon only knows the hub as a synthetic "root" record.
            const name = !isThis && d.isRoot && d.host === "root" ? t.hub : hostLabel(d.host, daemons);
            const status = hostStatus(t, d, name);
            const badges = [d.isRoot || (isThis && isRoot) ? t.hub : undefined, isThis ? t.thisMachine : undefined].filter(Boolean) as string[];
            return (
              <article key={`${d.host}-${d.isRoot}`} className="card flex flex-col gap-2.5 p-4">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex min-w-0 flex-col">
                    <span className="mono truncate text-base text-fg-strong">{name}</span>
                    {name !== d.host && <span className="mono truncate text-[11px] text-muted">{d.host}</span>}
                  </div>
                  <span title={status.title}>
                    <Pill tone={status.tone}>{status.label}</Pill>
                  </span>
                </div>
                {badges.length > 0 && (
                  <div className="flex flex-wrap gap-1.5">
                    {badges.map((b) => (
                      <Pill key={b} dot={false}>
                        {b}
                      </Pill>
                    ))}
                  </div>
                )}
                <Facts
                  rows={[
                    [t.address, <span className="mono">{d.url.replace(/^wss?:\/\//, "") || "—"}</span>],
                    ["Agents", d.host === "root" && !isThis ? "—" : String(count(d.host))],
                    [t.since, d.refused ? t.refusedAt(ago(t, d.refused.at, now)) : d.online ? ago(t, d.connectedAt, now) : t.lostAt(ago(t, d.lastSeenAt, now))],
                    [
                      t.version,
                      <span className={`mono ${mixed && d.online && d.version !== target ? "font-semibold text-warn" : ""}`}>{d.version ?? t.versionUnknown}</span>,
                    ],
                  ]}
                />
                {status.detail && (
                  <div role="status" className="text-xs leading-relaxed text-danger">
                    {status.detail}
                  </div>
                )}
                <div className="flex flex-wrap items-center gap-1.5">
                  {/* #312: the daemon answers its own Host with online/0ms; the page itself proves it. */}
                  {!isThis && (
                    <button type="button" className="btn-sm" aria-busy={busy === `test:${d.host}`} onClick={() => test(d.host)}>
                      {busy === `test:${d.host}` ? t.hostTesting : t.hostTest}
                    </button>
                  )}
                  {!isThis && isRoot && !d.online && !d.refused && (
                    <button type="button" className="btn-sm" aria-busy={busy === `reconnect:${d.host}`} onClick={() => reconnect(d.host)}>
                      {t.hostReconnect}
                    </button>
                  )}
                  {(isThis || isRoot) && (
                    <button type="button" className="btn-sm" onClick={() => setEditing((e) => ({ ...e, [d.host]: e[d.host] ?? "" }))}>
                      {t.settingsRename}
                    </button>
                  )}
                  {!isThis && isRoot && (
                    <button type="button" className="btn-sm" onClick={() => setEditingAddr((e) => ({ ...e, [d.host]: e[d.host] ?? d.url.replace(/^wss?:\/\//, "") }))}>
                      {t.hostAddressEdit}
                    </button>
                  )}
                  <button type="button" className="btn-sm" onClick={() => copyCli(d.host, isThis)}>
                    {t.copyCommand}
                  </button>
                  {canForget(d, { isThis, isRoot }) && confirmForget !== d.host && (
                    <button type="button" className="btn-sm" onClick={() => setConfirmForget(d.host)}>
                      {t.hostForget}
                    </button>
                  )}
                </div>
                {confirmForget === d.host && (
                  <div role="alertdialog" aria-label={t.hostForgetConfirm(name)} className="well flex flex-col gap-2 text-xs" data-tone="warn">
                    <span className="leading-relaxed text-fg">{d.enrolled ? t.hostForgetExplainTls(d.host) : t.hostForgetExplain}</span>
                    <div className="flex items-center gap-1.5">
                      <button type="button" className="btn-sm" data-tone="danger" aria-busy={busy === `forget:${d.host}`} onClick={() => forgetHost(d.host)}>
                        {t.hostForgetConfirm(name)}
                      </button>
                      <button type="button" className="btn-sm" onClick={() => setConfirmForget(undefined)}>
                        {t.cancel}
                      </button>
                    </div>
                  </div>
                )}
                {editing[d.host] !== undefined && (
                  <div className="flex items-center gap-1.5">
                    <input
                      className="!min-h-0 min-w-0 flex-1 !py-1 !text-xs"
                      placeholder={t.settingsNewName}
                      value={editing[d.host]}
                      onChange={(e) => setEditing((x) => ({ ...x, [d.host]: e.target.value }))}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") {
                          e.preventDefault();
                          void rename(d.host, isThis);
                        }
                      }}
                    />
                    <button type="button" className="btn-sm" aria-busy={busy === `rename:${d.host}`} disabled={!(editing[d.host] ?? "").trim()} onClick={() => rename(d.host, isThis)}>
                      {t.settingsSave}
                    </button>
                  </div>
                )}
                {editingAddr[d.host] !== undefined && (
                  <div className="flex items-center gap-1.5">
                    <input
                      className="!min-h-0 min-w-0 flex-1 !py-1 !text-xs"
                      placeholder={t.hostAddressHint}
                      value={editingAddr[d.host]}
                      onChange={(e) => setEditingAddr((x) => ({ ...x, [d.host]: e.target.value }))}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") {
                          e.preventDefault();
                          void saveAddress(d.host);
                        }
                      }}
                    />
                    <button type="button" className="btn-sm" aria-busy={busy === `addr:${d.host}`} disabled={!(editingAddr[d.host] ?? "").trim()} onClick={() => saveAddress(d.host)}>
                      {t.settingsSave}
                    </button>
                  </div>
                )}
                {!isThis && !isRoot && <span className="hint">{t.settingsRootOnly}</span>}
                {note[d.host] && <div className={`text-xs ${note[d.host]!.warn ? "text-warn" : note[d.host]!.ok ? "text-ok" : "text-danger"}`}>{note[d.host]!.text}</div>}
              </article>
            );
          })}
        </div>
      )}
      {isRoot && <RemovedHosts reload={removals} />}
      <Disclosure show={t.dbgShow} hide={t.dbgHide} open={debug} onToggle={() => setDebug((v) => !v)}>
        <div className="grid grid-cols-[160px_1fr] gap-x-3 gap-y-1.5 text-xs">
          <span className="text-muted">{t.dbgRole}</span>
          <span className="mono">{isRoot ? "root (hub)" : "daemon"}</span>
          <span className="text-muted">{t.dbgRouter}</span>
          <span className="mono">{router}</span>
          <span className="text-muted">{t.dbgRegistry}</span>
          <span className="mono">v{version}</span>
          <span className="text-muted">{t.dbgUrl}</span>
          <span className="mono">{self?.url ?? "—"}</span>
          <span className="text-muted">{t.dbgData}</span>
          <span className="mono">{dataDir}</span>
        </div>
      </Disclosure>
    </>
  );
}

/**
 * Machines removed from a TLS network (their certificate revoked), each with a way back: a one-use
 * `--replace` invitation and the command to run on that machine. Minting one needs this machine
 * (loopback, as the join command in Settings); another device is told the CLI step instead.
 */
function RemovedHosts({ reload }: { reload: number }) {
  const t = useT();
  const now = useNow();
  // A machine that rejoins (or anything else about the roster) refreshes the list.
  const roster = useStore((s) => s.daemons.map((d) => `${d.host}:${d.online ? 1 : 0}`).join(","));
  const [list, setList] = useState<Array<{ host: string; hostId: string }>>([]);
  const [invites, setInvites] = useState<Record<string, { command?: string; expiresAt?: number; error?: string }>>({});
  const [copied, setCopied] = useState<string>();
  // A plain-HTTP Root (`tls_required`) or a member machine (`not_root`) has no such list, and will not
  // have one while this page is open: ask once, not on every roster change.
  const refused = useRef(false);
  useEffect(() => {
    if (refused.current) return;
    let live = true;
    api.removedHosts().then((rows) => live && setList(rows), (err: { code?: string }) => {
      if (err.code === "tls_required" || err.code === "not_root") refused.current = true;
      if (live) setList([]);
    });
    return () => {
      live = false;
    };
  }, [reload, roster]);
  if (!list.length) return null;
  const inviteBack = async (host: string) => {
    setCopied(undefined);
    try {
      const r = await api.joinCommand({ replaceHost: host });
      const command = r.commands.find((c) => c.includes("--invite"));
      setInvites((x) => ({ ...x, [host]: command ? { command, ...(r.inviteExpiresAt ? { expiresAt: r.inviteExpiresAt } : {}) } : { error: t.hostInviteBackElsewhere(host) } }));
    } catch (err) {
      // Only another device is refused for being elsewhere; anything else is the hub's own answer.
      const elsewhere = (err as { code?: string }).code === "forbidden";
      setInvites((x) => ({ ...x, [host]: { error: elsewhere ? t.hostInviteBackElsewhere(host) : (err as Error).message } }));
    }
  };
  return (
    <section className="well flex flex-col gap-2 text-sm" aria-label={t.hostsRemovedTitle}>
      <b>{t.hostsRemovedTitle}</b>
      <span className="text-xs text-muted">{t.hostsRemovedExplain}</span>
      {list.map(({ host }) => {
        const issued = invites[host];
        // A one-use invitation lasts 30 minutes; an expired one is not shown as runnable.
        const invite = issued?.expiresAt && issued.expiresAt <= now ? { error: t.hostInviteBackExpired } : issued;
        return (
          <div key={host} className="flex flex-col gap-1.5">
            <div className="flex items-center justify-between gap-2">
              <span className="mono">{host}</span>
              <button type="button" className="btn-sm" onClick={() => void inviteBack(host)}>
                {t.hostInviteBack}
              </button>
            </div>
            {invite?.command && (
              <div className="flex flex-col gap-1.5 text-xs">
                <span className="text-muted">{t.hostInviteBackRun(host, invite.expiresAt ? new Date(invite.expiresAt).toLocaleTimeString() : "")}</span>
                <code className="mono break-all text-fg-strong">{invite.command}</code>
                <div className="flex justify-end">
                  <button type="button" className="btn-sm" onClick={() => void navigator.clipboard?.writeText(invite.command!).then(() => setCopied(host), () => {})}>
                    {copied === host ? t.copied : t.settingsJoinCopy}
                  </button>
                </div>
              </div>
            )}
            {invite?.error && <span className="text-xs text-warn">{invite.error}</span>}
          </div>
        );
      })}
    </section>
  );
}
