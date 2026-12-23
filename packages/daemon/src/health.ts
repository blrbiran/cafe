/**
 * Round 89 (#319 v6 P1.4): what `cafe doctor`, `/api/health` and `cafe daemon status` report.
 *
 * This module is deliberately a **pure view**: it receives a snapshot and returns text. It does not
 * read the store, the network or the clock, and — importantly — it does not perform the three
 * lazy-cleanup writes `doctor()` is known for. Those stay in `Daemon`:
 *
 *   - `daemons()` refreshes this Host's own record and applies address pins;
 *   - `refusals()` forgets an aged-out refusal together with the record the refusal alone created;
 *   - `openCopies()` → `mirrorOf()` may persist a dropped set-aside mark.
 *
 * The snapshot fields below are exactly the facts those methods produce, so the split costs nothing
 * at the call site and keeps the cleanup ordering in the one place that owns it.
 */

import { shellWord } from "@cafe/protocol/shell";
import { hubLink, type HubLink, type RootRefusal } from "@cafe/protocol";
import { PROTOCOL_VERSION } from "@cafe/protocol/version";
import { refusedMachineNext } from "@cafe/protocol/protocol-advice";
import { ROOT_ADDRESS_NEXT } from "./net/addresses.ts";
import type { RuntimeChange } from "./proc/runtime-freshness.ts";

export type { RootRefusal };

export type Check = { name: string; level: "ok" | "warn" | "fail"; detail: string; next?: string };

export interface TlsSnapshot {
  /** Absent when the daemon runs plaintext, which is itself a warning. */
  mode: "plaintext" | "tls";
  port?: number;
  network?: boolean;
  waiting?: string;
  caFingerprint?: string;
  /** An unenrolled Host cannot join until a person runs the two commands. */
  needsEnrollment: boolean;
  /** `undefined` when the leaf could not be read (`tlsReadError` then says why). */
  leaf?: { validTo: string; missingSans: string[] };
  tlsReadError?: string;
  leafCheckIntervalMs: number;
}

export interface WaitingCopy {
  owner: string;
  /** The copy's own last activity, used when the owner was never recorded. */
  since: number;
}

export interface DoctorSnapshot {
  host: string;
  isRoot: boolean;
  knownMachines: number;
  router: {
    configured?: string;
    loading: boolean;
    runningName: string;
    runningModel?: string;
    lastError?: string;
  };
  rootOnline: boolean;
  /** #428: the Root refused this Host's handshake (see `refusedRootCheck`). */
  rootRefusal?: RootRefusal;
  rootExpected: boolean;
  configuredRoot?: string;
  rootConnected?: string;
  rootConfigError?: string;
  /** `runtimeConfig().pending`: saved-but-not-applied config keys and how each applies. */
  pending: Array<{ key: string; mode: "restart-required" | "hot" | string }>;
  /** Lines from `unknownConfigKeys`: settings in config.yml that cafe does not know and ignores. */
  unknownConfig: string[];
  webStale: boolean;
  webBuildBehind: boolean;
  waitingCopies: WaitingCopy[];
  /** `undefined` when the artifact probe threw; the daemon has already logged why. */
  artifacts?: {
    missing: Array<{ threadId?: string }>;
    orphanFiles: number;
    orphanBytes: number;
  };
  tls: TlsSnapshot;
  /** Root only: known/enrolled Hosts that predate Host enrollment. */
  legacyHosts?: string[];
  hostAuth?: { level: "warn" | "ok"; detail: string; next?: string };
  refusals: Array<{ host: string; version?: string; at: number; recent: boolean }>;
  failedBaristas: Array<{ dir: string; slot: number; agent: string; lastError?: string; log: string }>;
  runtimeChanges?: RuntimeChange[];
  logBytes?: number;
  /** `refused`: this machine refused its last link for running another protocol (Round 171). */
  offlineMachines: Array<{ displayName?: string; host: string; refused?: { version?: string; protocolVersion: number } }>;
  refusedForgetMs: number;
  now: number;
}

/**
 * The doctor's `root` line, for the daemon's doctor and the CLI's alike: one rendering of the one
 * classification (`hubLink`). `next` adds the advice only the caller can give (it knows the config).
 * A refusal (#428) is a failure, not "unreachable": retrying will not fix it.
 */
export function rootCheck(link: HubLink, next: { local?: string; offline?: string; configError?: string } = {}): Check {
  if (next.configError) return { name: "root", level: link.kind === "online" ? "warn" : "fail",
    detail: `config.yml: ${next.configError}${link.kind === "online" ? `; connected via ${link.hub ?? "a known address"}` : ""}`,
    next: ROOT_ADDRESS_NEXT };
  switch (link.kind) {
    case "self": return { name: "root", level: "ok", detail: "this machine is the hub" };
    case "online": return { name: "root", level: "ok", detail: `hub ${link.hub ?? "discovered"} online` };
    case "refused": {
      const r = link.refusal;
      return { name: "root", level: "fail", detail: `the hub${link.hub ? ` (${link.hub})` : ""} refused this machine (${r.code}): ${r.message}`, ...(r.next ? { next: r.next } : {}) };
    }
    case "local": return { name: "root", level: "ok", detail: "this machine only; local agents can talk without a hub", ...(next.local ? { next: next.local } : {}) };
    case "offline": return { name: "root", level: "warn", detail: `hub unreachable${link.hub ? ` (${link.hub})` : ""}; local agents can still talk`, ...(next.offline ? { next: next.offline } : {}) };
    case "unknown": return { name: "root", level: "warn", detail: "hub status unknown; this daemon does not report whether it expects a hub" };
  }
}

/** The TLS check (v4-6 §10.3, #81A): mode, network, leaf expiry and the SANs machines will dial. */
export function tlsCheck(tls: TlsSnapshot, now = Date.now()): Check {
  if (tls.mode === "plaintext") {
    return { name: "tls", level: "warn", detail: "TLS is off (security.mode: plaintext): traffic between machines is not encrypted", next: "cafe config set security.mode tls && cafe daemon restart" };
  }
  const port = tls.port ? `:${tls.port}` : "(no TLS port)";
  if (!tls.network) {
    const detail = `TLS on ${port}, but not on the network yet — not connecting to the hub until it is: ${tls.waiting}`;
    if (/fingerprint/i.test(tls.waiting ?? "")) {
      return { name: "tls", level: "fail", detail, next: "cafe root show (on the hub) and compare the CA fingerprint" };
    }
    if (tls.needsEnrollment) {
      return {
        name: "tls", level: "fail", detail,
        next: "On the Root, run `cafe host invite`. Here, run `cafe connect <root> --invite <code>`, then `cafe daemon restart`.",
      };
    }
    return { name: "tls", level: "fail", detail, next: "cafe root test" };
  }
  if (!tls.leaf) {
    return { name: "tls", level: "warn", detail: `TLS on ${port}; cannot read the leaf: ${tls.tlsReadError}`, next: "cafe daemon renew-cert" };
  }
  const days = Math.floor((Date.parse(tls.leaf.validTo) - now) / 86_400_000);
  // Every address another machine may dial, not just `advertise` (#91): a leaf missing the VPN
  // address passed this check while the child behind the VPN failed with "IP address mismatch".
  const base = `on ${port}, ca ${tls.caFingerprint?.slice(0, 11)}…, leaf valid ${days} more days`;
  if (days < 21) return { name: "tls", level: "warn", detail: `${base} (renews automatically within 21 days; renewal has not happened yet)`, next: "cafe daemon renew-cert" };
  const missing = tls.leaf.missingSans;
  if (missing.length) {
    return {
      name: "tls",
      level: "warn",
      detail: `${base}, but the leaf does not name ${missing.join(", ")} (machines dialling ${missing.length > 1 ? "those addresses" : "that address"} are refused; it renews within ${Math.round(tls.leafCheckIntervalMs / 60_000) || 1} min)`,
      next: "cafe daemon renew-cert",
    };
  }
  return { name: "tls", level: "ok", detail: base };
}

/**
 * The machine-level checks for the Web Settings page; the CLI doctor adds extension/skill checks.
 * Order is part of the output a person reads (config before web, tls before tls-links), so the
 * sequence here is the sequence `doctor()` always produced.
 */
export function machineChecks(snap: DoctorSnapshot): Check[] {
  const checks: Check[] = [];
  checks.push({ name: "daemon", level: "ok", detail: `${snap.host}${snap.isRoot ? " (hub)" : ""}, ${snap.knownMachines} machine(s) known` });

  checks.push(routerCheck(snap.router));

  checks.push(rootCheck(hubLink({ isRoot: snap.isRoot, root: snap.configuredRoot, rootConnected: snap.rootConnected, rootOnline: snap.rootOnline, rootRefusal: snap.rootRefusal, rootExpected: snap.rootExpected }),
    { ...(snap.configuredRoot ? { offline: "cafe root test" } : {}), configError: snap.rootConfigError }));

  const restart = snap.pending.filter((p) => p.mode === "restart-required");
  // A router setting being loaded is under way, not left unapplied; the router check says so.
  const hot = snap.pending.filter((p) => p.mode === "hot" && !(snap.router.loading && p.key.startsWith("router.")));
  if (restart.length) checks.push({ name: "config", level: "warn", detail: `restart required: ${restart.map((p) => p.key).join(", ")}`, next: "cafe daemon restart" });
  else if (hot.length) checks.push({ name: "config", level: "warn", detail: `hot changes not applied: ${hot.map((p) => p.key).join(", ")}`, next: "cafe config apply" });
  else checks.push({ name: "config", level: "ok", detail: "config.yml matches the running daemon" });

  checks.push(...configKeysCheck(snap.unknownConfig));

  // The source check first: its next step (build, then restart) also covers a stale served build.
  if (snap.webBuildBehind) checks.push({ name: "web", level: "warn", detail: "Web source files are newer than the last build; pages may show an older UI", next: "npm run build:web, then cafe daemon restart" });
  else if (snap.webStale) checks.push({ name: "web", level: "warn", detail: "the build on disk is newer than the one served", next: "cafe daemon restart" });

  // v4-20 (#154): copies of another Host's open Orders whose owner has been away for long.
  const waiting = snap.waitingCopies;
  if (waiting.length) {
    const oldest = waiting.reduce((a, b) => (a.since <= b.since ? a : b));
    const hosts = [...new Set(waiting.map((c) => c.owner))];
    const hours = Math.max(1, Math.round((snap.now - oldest.since) / 3_600_000));
    checks.push({
      name: "mirrors", level: "warn",
      detail: `${waiting.length} open cop${waiting.length === 1 ? "y waits" : "ies wait"} on ${hosts.length === 1 ? `${hosts[0]}, which` : `${hosts.length} Hosts; ${oldest.owner}`} has been away for ${hours} h; they are not counted as in progress`,
      next: `cafe abandon-copy --owned-by ${oldest.owner}   (dry run; add --yes to set them aside here)`,
    });
  }

  // #186: a blob whose row is gone (restored backup / manual delete) is invisible otherwise.
  // #186 (second half): a blob no row points at still takes disk — reported, never removed here.
  if (snap.artifacts) {
    const orphans = snap.artifacts.missing;
    if (orphans.length) {
      // #186: the file is gone, so "download it" cannot help. Name the Threads, and offer what does:
      // restore the files from a backup, or remove the Thread (a person decides; nothing is automatic).
      const threads = [...new Set(orphans.map((a) => a.threadId ?? "(staged upload)"))];
      const shown = threads.slice(0, 3);
      const firstThread = threads.find((id) => id !== "(staged upload)");
      checks.push({
        name: "artifacts", level: "warn",
        detail: `${orphans.length} attachment(s) have a record but no file, so they cannot be downloaded (in ${shown.join(", ")}${threads.length > shown.length ? `, +${threads.length - shown.length} more` : ""})`,
        next: firstThread ? `restore the files from a backup, or remove the Thread: cafe delete ${firstThread}` : "restore the files from a backup; a staged upload is dropped automatically after a day",
      });
    }
    if (snap.artifacts.orphanFiles) checks.push({ name: "artifact-blobs", level: "warn", detail: `${snap.artifacts.orphanFiles} orphan attachment file(s), ${snap.artifacts.orphanBytes} bytes, no record points at them`, next: "cafe artifacts gc" });
  }

  const tls = tlsCheck(snap.tls, snap.now);
  checks.push(snap.rootConfigError && snap.tls.mode === "tls" && !snap.tls.network
    ? { ...tls, next: ROOT_ADDRESS_NEXT } : tls);
  if (snap.legacyHosts) {
    if (snap.legacyHosts.length) checks.push({
      name: "host-auth",
      level: "warn",
      detail: `these machines need Host enrollment: ${snap.legacyHosts.join(", ")}`,
      next: "upgrade them and create a one-use invitation on this Root for each Host, or remove one you no longer use: cafe host forget <host>",
    });
    else checks.push({ name: "host-auth", level: "ok", detail: "Host connections require an enrolled certificate" });
  } else if (snap.hostAuth) {
    checks.push({ name: "host-auth", ...snap.hostAuth });
  }

  const refused = snap.refusals;
  const trying = refused.filter((r) => r.recent);
  const stopped = refused.filter((r) => !r.recent);
  const who = (list: typeof refused) => list.map((r) => `${r.host}${r.version ? ` (cafe ${r.version})` : ""}`).join(", ");
  const ago = (at: number) => `${Math.max(1, Math.round((snap.now - at) / 60_000))}m ago`;
  checks.push(
    trying.length
      ? {
          name: "tls-links",
          level: "fail",
          detail: `refusing plaintext links from ${who(trying)}; they stay off the network until they connect over TLS${stopped.length ? ` (also refused earlier: ${stopped.map((r) => `${r.host} ${ago(r.at)}`).join(", ")})` : ""}`,
          next: "on each: upgrade cafe, cafe config set security.mode tls, cafe daemon restart",
        }
      : stopped.length
        ? {
            name: "tls-links",
            level: "warn",
            detail: `refused a plaintext link from ${stopped.map((r) => `${r.host}${r.version ? ` (cafe ${r.version})` : ""} ${ago(r.at)}`).join(", ")}; not tried since (forgotten after ${Math.round(snap.refusedForgetMs / 3_600_000) || 1} h)`,
            next: "nothing to do unless that machine should join: then on it, upgrade cafe, cafe config set security.mode tls, cafe daemon restart",
          }
        : { name: "tls-links", level: "ok", detail: "every Daemon link uses TLS" },
  );

  // #82: a supervised Barista that gave up says why, instead of only failing in its own log.
  for (const w of snap.failedBaristas) {
    checks.push({ name: "barista", level: "fail", detail: `${w.dir}#${w.slot} (${w.agent}) gave up: ${w.lastError?.split("\n")[0] ?? "it kept exiting"} — log: ${w.log}`, next: `cafe barista start --dir ${shellWord(w.dir)}${w.agent !== "pi" ? ` --agent ${w.agent}` : ""}` });
  }

  if (snap.runtimeChanges?.length) {
    const counts = new Map<string, number>();
    for (const { agent, changed } of snap.runtimeChanges) {
      const label = `${agent} ${changed}`;
      counts.set(label, (counts.get(label) ?? 0) + 1);
    }
    const changes = [...counts].map(([label, n]) => `${label} on disk changed since ${n} headless worker${n === 1 ? "" : "s"} launched`).join("; ");
    checks.push({
      name: "runtime freshness", level: "warn",
      detail: `${changes}; these workers may still be using older runtime files`,
      next: "on the daemon's Host, confirm the runtime installation is complete, then run cafe daemon restart when no Orders are in progress",
    });
  }

  // #66: the log is capped, but a person should still hear about a file that keeps hitting the cap.
  if (snap.logBytes !== undefined && snap.logBytes > 15 * 1024 * 1024) {
    checks.push({ name: "log", level: "warn", detail: `daemon.log is ${Math.round(snap.logBytes / 1024 / 1024)} MB; past versions are in daemon.log.1`, next: "cafe daemon restart" });
  }

  const offline = snap.offlineMachines;
  if (offline.length) checks.push(machinesCheck(offline, snap.tls.mode === "tls" && !!snap.tls.network));
  else checks.push({ name: "machines", level: "ok", detail: "every known machine is online" });

  return checks;
}

/** Whether the router that runs is the configured one; the daemon and `cafe doctor` say it the same way. */
export function routerCheck(router: DoctorSnapshot["router"]): Check {
  const { configured, runningModel, runningName, lastError } = router;
  if (configured && router.loading) return { name: "router", level: "warn", detail: `loading ${configured}; Orders wait for it`, next: "cafe doctor (again in a moment)" };
  if (!configured && runningModel) return { name: "router", level: "warn", detail: `llm (${runningModel}); switching to rules is not applied`, next: "cafe router apply" };
  if (!configured) return { name: "router", level: "ok", detail: "rules (no router.model configured)", next: "cafe config set router.model <provider/model>" };
  if (runningName !== "llm" || runningModel !== configured) {
    return { name: "router", level: "fail", detail: `configured ${configured}, running ${runningModel ?? runningName}${lastError ? ` (${lastError})` : ""}`, next: `cafe router set ${configured}` };
  }
  return { name: "router", level: "ok", detail: `llm (${configured})` };
}

/** Shared with a doctor that finds no daemon and reads config.yml itself. */
export function configKeysCheck(unknown: string[]): Check[] {
  return unknown.length ? [{ name: "config-keys", level: "warn", detail: unknown.join("; "), next: "correct or remove them in config.yml" }] : [];
}

/**
 * Round 171 (walkthrough P2-2): offline machines, and for one this machine refused for running another
 * protocol, why and what to do (`refusedMachineNext`, the shared protocol wording).
 */
function machinesCheck(offline: DoctorSnapshot["offlineMachines"], encrypted: boolean): Check {
  const name = (d: DoctorSnapshot["offlineMachines"][number]) => d.displayName ?? d.host;
  const refused = offline.filter((d) => d.refused);
  const plain = offline.filter((d) => !d.refused);
  const reasons = refused.map((d) => `${name(d)} runs cafe ${d.refused!.version ?? "(unknown)"} (protocol ${d.refused!.protocolVersion}), this machine protocol ${PROTOCOL_VERSION}`);
  const detail = [...(plain.length ? [`offline: ${plain.map(name).join(", ")}`] : []), ...reasons].join("; ");
  const first = refused[0];
  if (!first) return { name: "machines", level: "warn", detail, next: "start cafe there, or remove a machine you no longer use: cafe host forget <host>" };
  return { name: "machines", level: "warn", detail, next: refusedMachineNext(name(first), first.refused!.protocolVersion, encrypted) };
}
