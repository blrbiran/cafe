import { shellWord } from "@cafe/protocol/shell";
import { hostSlug } from "@cafe/protocol/names";
import { homeHostId, newHostId, pendingIdentity } from "./home-identity.ts";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, realpathSync, rmSync, writeFileSync, writeSync } from "node:fs";
import { readTeamRoster } from "@cafe/protocol/cafe-file";
import { processAlive } from "@cafe/protocol/local-daemon";
import { join, sep } from "node:path";
import { Daemon, type DaemonOptions } from "./daemon.ts";
import { cafeHome, homeId, loadConfig, patchConfig } from "./config.ts";
import { checkStartAllowed, DaemonStartStopped, stopRequested } from "./daemon-stop.ts";
export { DaemonStartStopped } from "./daemon-stop.ts";
import { publishDaemonEndpoint } from "./daemon-endpoint.ts";
import { startServer, type ServerHandle } from "./server.ts";
import { Supervisor } from "./supervisor.ts";
import { canonicalPathOrMissing, rosterFileMatches } from "./team-paths.ts";
import { rosterDrift } from "./team-drift.ts";
import { rosterDriftSummary } from "@cafe/protocol";
import { advertiseRoot, discoverRoots } from "./discovery.ts";
import { advertisedAddress, ROOT_ADDRESS_NEXT, ROOT_ADDRESS_REQUIREMENT } from "./net/addresses.ts";
import { daemonLog } from "./proc/daemonLog.ts";
import { ensureLeaf, leafNeedsRenewal, readLeaf, tlsPaths, writeLeaf } from "./tls/store.ts";
import { bootstrapCa, fetchRootCa, renewHostFromRoot, tlsAddressOf, trustCaForClient } from "./tls/bootstrap.ts";
import { readTlsConfig } from "./tls/trust.ts";
import { generateCa, hostIdFromCertificate, issuedBy, issueHostLeaf, issueLeaf, keyFingerprintOf, localAddresses, missingSans } from "./tls/certs.ts";
import { createPublicKey } from "node:crypto";
import { acquireWriterLease } from "./writer-lease.ts";
import { SCHEMA_VERSION } from "./store.ts";
import { Handover, canExecve } from "./release/handover.ts";
import { FollowController, NOT_A_CHILD } from "./release/follow.ts";
import { PROTOCOL_VERSION } from "@cafe/protocol/version";
import { TRIAL_DONE_ENV, backUpDatabase, readUpdateState, updateState, type Trial } from "./release/state.ts";
import { TRIAL_DEADLINE_MS, decideTrial, markTrial, promote, recoverTrial } from "./release/trial.ts";

export { Daemon, type DaemonOptions, type Timing } from "./daemon.ts";
export { advertisedAddress, assertDaemonAddress, bareHost, hostWithPort, joinAddresses, joinCommandsFor, lanAddress } from "./net/addresses.ts";
export { CafeConfig, CONFIG_KEYS, cafeHome, configKeyPath, isConfigKey, configApplyMode, configInitialized, configPath, diffConfig, homeId, loadConfig, saveConfig, setConfigValue } from "./config.ts";
export { Registry } from "./registry.ts";
export { LlmRouter, RulesRouter, listRouterModels, type CompleteFn, type Router } from "./router.ts";
export { startServer, type ServerHandle } from "./server.ts";
export { SCHEMA_VERSION, Store } from "./store.ts";
export { routingStats, formatRoutingStats, type RoutingStats } from "./routing-stats.ts";
export { discoverRoots, type FoundRoot } from "./discovery.ts";
export { daemonLog, daemonLogPath, type DaemonLogOptions } from "./proc/daemonLog.ts";
export { defaultCliBin, defaultExtensionPath } from "./paths.ts";
export { Supervisor, type BaristaSpec, type SupervisorOptions, type WorkerInfo } from "./supervisor.ts";

const alive = processAlive;

/**
 * Single-instance lock: `daemon.lock` created with O_EXCL holding our pid.
 * A lock left by a dead process is taken over.
 */
export function acquireLock(home: string): (() => void) | undefined {
  const path = join(home, "daemon.lock");
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = openSync(path, "wx", 0o600);
      try {
        try {
          const pid = String(process.pid);
          if (writeSync(fd, pid) !== pid.length) throw new Error("incomplete daemon PID marker write");
        } finally {
          closeSync(fd);
        }
      } catch (error) {
        try { rmSync(path, { force: true }); } catch { /* preserve the publication failure */ }
        throw error;
      }
      return () => {
        try {
          if (readFileSync(path, "utf8") === String(process.pid)) rmSync(path);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }
      };
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      const pid = Number(existsSync(path) ? readFileSync(path, "utf8") : "0");
      // Round 172 (spec §3.6): a marker holding this very PID was written by this process's earlier
      // image, kept across an in-place update's `execve` so starters saw a live holder. Take it over.
      if (pid === process.pid) return () => {
        try {
          if (readFileSync(path, "utf8") === String(process.pid)) rmSync(path);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }
      };
      if (pid && alive(pid)) return undefined;
      rmSync(path, { force: true });
    }
  }
  return undefined;
}

export interface RunOptions {
  home?: string;
  mode?: "daemon" | "root";
  port?: number;
  root?: string;
  webDist?: string;
  router?: DaemonOptions["router"];
  routerFactory?: DaemonOptions["routerFactory"];
  /**
   * Called when a group commit's COMMIT fails (fail-stop, user decision Round 93). Default: log and
   * exit, so launchd/systemd restarts the daemon and recovery rebuilds from durable state. Tests
   * running daemons in-process pass their own.
   */
  onFatal?: (error: Error) => void;
  /** Bind address for the plaintext and TLS listeners (default `0.0.0.0`); fixtures pass loopback. */
  bind?: string;
  timing?: DaemonOptions["timing"];
  log?: (m: string) => void;
  /** Do not manage headless Baristas (tests). */
  noSupervisor?: boolean;
  /** cafe release reported to other Daemons. */
  version?: string;
  /**
   * Round 172 (#27 A2): what an in-place update needs from the process `daemon run` started: this
   * code's own `bin/cafe.js`, its `daemon run` options, and the process image calls. Absent (tests,
   * embedded daemons): no handover, and a trial record is never this process's.
   */
  handover?: { fromBin: string; options: string[]; execve(file: string, args: string[], env?: NodeJS.ProcessEnv): never; exit(code: number): never };
  /** The installed cafe this process was started from (`process.argv[1]`) and its version; recorded unless it is a managed release. */
  install?: { bin: string; version?: string };
}

/** A trial that lost the writer lease to another daemon (spec §3.4): the CLI exits 0, touching nothing. */
export class TrialSuperseded extends Error {
  constructor() { super("another cafe daemon took this Home while the update was starting; it keeps running"); }
}

export { TRIAL_DEADLINE_MS } from "./release/trial.ts";

export interface Running {
  daemon: Daemon;
  server: ServerHandle;
  /** A person's stop (SIGTERM, /api/shutdown): also cancels an update in progress. */
  stop(): Promise<void>;
}

interface StartupResources {
  daemon?: Daemon;
  server?: ServerHandle;
  log?: ReturnType<typeof daemonLog>;
  stopDiscovery?: () => void;
  stopping?: boolean;
  /** A person asked to stop (not a handover's own shutdown). */
  stopRequested?: boolean;
  /** Round 172: a trial's "networked" phase, called by the daemon at its first completed Host link. */
  onHostLinked?: () => void;
}

/** Remember which installed cafe starts this Home's daemon (a managed release under releases/ is not one). */
function recordInstall(home: string, install: RunOptions["install"]): void {
  if (!install?.version) return;
  try {
    const releases = realpathSync(join(home, "releases"));
    if (realpathSync(install.bin).startsWith(releases + sep)) return;
  } catch { /* no releases yet: the install is what runs */ }
  if (readUpdateState(home).install?.version === install.version) return;
  updateState(home, (s) => ({ ...s, install: { version: install.version! } }));
}

export async function runDaemon(opts: RunOptions = {}): Promise<Running> {
  // The lease, Store, listener proof and later configuration writes all belong to this Home.
  const home = canonicalPathOrMissing(opts.home ?? cafeHome());
  const busy = () => new Error(`another cafe daemon is already running for ${home}`);
  // Round 172 (#27 A2, spec §3.4): a handover record decides before anything opens.
  const decision = opts.handover && opts.version ? decideTrial(readUpdateState(home), process.pid, opts.version) : { kind: "none" as const };
  // Inherited by nothing this process starts, and never by a later handover's image.
  delete process.env[TRIAL_DONE_ENV];
  let releaseLease = acquireWriterLease(home);
  // A trial waits a moment for the lease: a starter that raced the exec may be about to give up (review M1).
  for (let i = 0; !releaseLease && decision.kind === "trial" && i < 30; i++) {
    await new Promise((r) => setTimeout(r, 100));
    releaseLease = acquireWriterLease(home);
  }
  if (!releaseLease) {
    if (decision.kind === "trial") throw new TrialSuperseded();
    throw busy();
  }
  try { checkStartAllowed(home); }
  catch (error) {
    try {
      if (error instanceof DaemonStartStopped && decision.kind === "trial") markTrial(home, "stopped");
    } finally { releaseLease(); }
    throw error;
  }
  const notes: string[] = [];
  const before = readUpdateState(home);
  recordInstall(home, opts.install);
  if (decision.kind === "recover") {
    const recovery = recoverTrial(home, decision.trial, SCHEMA_VERSION, "it stopped before it could serve", alive);
    if (recovery.kind === "forward") {
      releaseLease();
      opts.handover!.execve(process.execPath, [process.execPath, ...process.execArgv, join(home, "releases", recovery.to, "bin", "cafe.js"), "daemon", "run", ...opts.handover!.options]);
    }
    if (recovery.note) notes.push(recovery.note);
  }
  const opened: StartupResources = {};
  let releasePid: (() => void) | undefined;
  let unpublishEndpoint: (() => void) | undefined;
  let stopping: Promise<void> | undefined;
  const stop = () => {
    opened.stopRequested = true;
    return stopping ??= cleanup();
  };
  /**
   * The shutdown sequence. A handover's (`forHandover`) keeps the PID marker, so starters keep seeing a
   * live holder across `execve` (spec §3.6), and runs `whileLeaseHeld` once the database is closed but
   * no other daemon can open it yet (the pre-update copy).
   */
  async function cleanup(forHandover?: { whileLeaseHeld: () => void }): Promise<void> {
    opened.stopping = true;
    opened.daemon?.stopRouterChanges();
    const errors: unknown[] = [];
    // Keep the Daemon alive while the Supervisor shuts down; always release ownership last.
    // Round 95: no JSONL drain here. Rows the mirror has not written yet are written by the next
    // start (`Store.startJournal`: persisted cursor + file tail check, no duplicate).
    for (const close of [unpublishEndpoint, opened.stopDiscovery, () => opened.daemon?.follow?.stop(), () => opened.daemon?.supervisor?.shutdown(),
      () => opened.daemon?.stop(), forHandover?.whileLeaseHeld, () => opened.server?.close(), () => opened.log?.close(),
      forHandover ? undefined : releasePid, releaseLease]) {
      try { await close?.(); } catch (error) { errors.push(error); }
    }
    if (errors.length) throw errors[0];
  }
  const shutdownForHandover = (whileLeaseHeld: () => void) => stopping ??= cleanup({ whileLeaseHeld });
  const trial = decision.kind === "trial" ? startTrial(home, decision.trial, opened, opts.handover!, shutdownForHandover, stop) : undefined;
  try {
    // Compatibility with the CLI's PID marker and already-running legacy processes.
    // Its existence is not evidence of the managed writer lock.
    releasePid = acquireLock(home);
    if (!releasePid) throw busy();
    checkStartAllowed(home);
    // An in-place update copied the database before it handed over; any other first start of a release
    // that changes it copies it here.
    const beforeDatabaseUpdate = decision.kind === "trial" && decision.trial.backup ? undefined : (log: (m: string) => void) => {
      log(`updating this Home's database; the copy from before is ${backUpDatabase(home, opts.version ?? "dev", before.current ?? before.install?.version)}`);
    };
    const running = await startOwnedDaemon(home, opts, opened, stop, beforeDatabaseUpdate);
    checkStartAllowed(home);
    for (const note of notes) running.daemon.log(note);
    if (opts.handover) {
      running.daemon.handover = new Handover({
        home, version: opts.version ?? "dev", schema: SCHEMA_VERSION, fromBin: opts.handover.fromBin, options: opts.handover.options,
        quiet: () => running.daemon.quiet(),
        drain: (ms) => running.daemon.drain(ms),
        shutdownForHandover,
        stopRequested: () => !!opened.stopRequested,
        execve: opts.handover.execve,
        exit: opts.handover.exit,
        log: (m) => running.daemon.log(m),
        sleep: (ms) => new Promise((r) => setTimeout(r, ms).unref()),
      });
      running.daemon.follow = followHub(home, running.daemon, opts.version ?? "dev");
    }
    if (trial) await trial.promoted;
    if (!opened.stopping) {
      try {
        unpublishEndpoint = publishDaemonEndpoint(home, {
          port: running.server.port, pid: process.pid, homeId: homeId(home), startedAt: running.daemon.startedAt,
        });
      } catch (error) {
        // The local discovery hint is not the writer lease or HTTP readiness. A healthy promoted
        // release must keep serving; the CLI can still verify it on the configured address.
        running.daemon.log(`could not publish the daemon listener hint: ${(error as Error).message}`);
      }
    }
    checkStartAllowed(home);
    // The uplink may have completed before the follow existed, or during the trial (when checks wait).
    if (running.daemon.rootOnline) void running.daemon.follow?.check("handshake");
    return running;
  } catch (error) {
    // An async startup step can reject after a stop was written, before its next admission check.
    let recordedStop = error instanceof DaemonStartStopped;
    try { recordedStop ||= stopRequested(home); } catch { /* keep the original startup error */ }
    if (trial && !trial.settled) {
      if (recordedStop) trial.stopTrial();
      else await trial.fail(error as Error);
    }
    try { await stop(); } catch { /* preserve the original startup failure */ }
    throw recordedStop ? new DaemonStartStopped() : error;
  }
}

/**
 * Round 172 (#27 A2, spec §3.5): how this daemon follows its hub. The texts of the reasons it cannot are
 * Round 171's (`cafe update follow`), so a person reads the same step whether it ran by itself or not.
 */
function followHub(home: string, daemon: Daemon, version: string): FollowController {
  return new FollowController({
    home, version, protocol: PROTOCOL_VERSION, handover: daemon.handover!,
    blocked: () => {
      const config = daemon.config;
      if (daemon.isRoot || !config.root) return NOT_A_CHILD;
      if (daemon.rootConfigError) return `${daemon.rootConfigError}\nnext: ${ROOT_ADDRESS_NEXT}`;
      if (config.security?.mode !== "tls") return "this network is not encrypted, so this machine cannot fetch code from its hub\nnext: install the hub's cafe release on this machine, then cafe daemon restart";
      if (!daemon.rootHostId || !daemon.tlsContext?.network) return "this machine has not joined its hub with an invitation, so it cannot verify the hub\nnext: cafe host invite on the hub, then the cafe connect it prints here";
      if (!canExecve()) return `this Node (${process.versions.node}) cannot update cafe in place\nnext: install the hub's cafe release on this machine, then cafe daemon restart`;
      return undefined;
    },
    hub: async () => {
      const ctx = daemon.tlsContext!;
      const { cert, key } = ctx.current();
      const address = daemon.rootAddressSetting.address;
      if (!address) throw new Error(ROOT_ADDRESS_REQUIREMENT);
      return { address: await tlsAddressOf(address, { ca: ctx.ca }), rootHostId: daemon.rootHostId!, tls: { ca: ctx.ca, cert, key } };
    },
    log: (m) => daemon.log(m),
  });
}

/**
 * Round 172 (#27 A2, spec §3.4): this process is a handover's trial. From here: the deadline, the
 * networked phase, a person's stop, the self check and the promotion, or the fallback. `promoted`
 * resolves once the trial is this Home's release; `fail` settles the record while the writer lease is
 * still held (review C2) and `execve`s what ran before (never returns).
 */
function startTrial(home: string, t: Trial, opened: StartupResources, hooks: NonNullable<RunOptions["handover"]>, shutdown: (whileLeaseHeld: () => void) => Promise<void>, stop: () => Promise<void>) {
  markTrial(home, "running");
  let settled = false;
  // A person's stop during the trial (code review I1): the trial ends as a stop, not as a failure and
  // not by promoting itself; the record keeps the phase it interrupted, and the next start settles it.
  const stopTrial = () => {
    if (settled) return;
    done();
    try { markTrial(home, "stopped"); } catch { /* the next start treats it by its last phase */ }
  };
  const onStop = () => {
    if (settled) return;
    stopTrial();
    void stop().catch(() => {}).finally(() => hooks.exit(0));
  };
  process.once("SIGTERM", onStop);
  process.once("SIGINT", onStop);
  const done = () => {
    settled = true;
    clearTimeout(deadline);
    process.off("SIGTERM", onStop);
    process.off("SIGINT", onStop);
  };
  const fail = async (error: Error): Promise<never> => {
    done();
    let bin = t.fromBin;
    await shutdown(() => {
      const phase = readUpdateState(home).trial?.phase ?? "running";
      const recovery = recoverTrial(home, { ...t, phase }, t.fromSchema, error.message);
      if (recovery.kind === "forward") bin = join(home, "releases", recovery.to, "bin", "cafe.js");
    }).catch(() => { /* the fallback runs regardless */ });
    // Whatever recovery managed, this process must not come back here (code review I2): clear the
    // record if it is still this trial's, and tell the launcher and decideTrial in the environment.
    try { updateState(home, (s) => (s.trial?.pid === process.pid ? { ...s, trial: undefined } : s)); } catch { /* the environment still says so */ }
    return hooks.execve(process.execPath, [process.execPath, ...process.execArgv, bin, "daemon", "run", ...t.options], { ...process.env, [TRIAL_DONE_ENV]: String(process.pid) });
  };
  const deadline = setTimeout(() => {
    if (settled) return;
    if (stopRequested(home)) { onStop(); return; }
    void fail(new Error(`it did not serve within ${TRIAL_DEADLINE_MS / 1000} s`));
  }, Math.max(1_000, t.at + TRIAL_DEADLINE_MS - Date.now()));
  opened.onHostLinked = () => { if (!settled && readUpdateState(home).trial?.phase === "running") markTrial(home, "networked"); };
  const promoted = (async () => {
    for (;;) {
      if (settled) return;
      const server = opened.server;
      if (server && opened.daemon) {
        try {
          const res = await fetch(`http://127.0.0.1:${server.port}/api/snapshot`, { redirect: "error", signal: AbortSignal.timeout(3_000) });
          await res.body?.cancel();
          if (res.ok) break;
        } catch { /* not serving yet */ }
      }
      await new Promise((r) => setTimeout(r, 200));
    }
    if (settled) return;
    if (stopRequested(home)) return; // the startup caller owns cleanup and the stopped trial record
    done();
    promote(home, t);
    opened.daemon?.log(`updated in place: cafe ${t.from} → ${t.to} (${t.reason})`);
  })();
  return { promoted, fail, stopTrial, get settled() { return settled; } };
}

async function startOwnedDaemon(home: string, opts: RunOptions, opened: StartupResources, stop: Running["stop"], beforeDatabaseUpdate?: (log: (m: string) => void) => void): Promise<Running> {
  const config = loadConfig(home, { persist: true });
  const mode = opts.mode ?? config.mode;
  if (opts.port !== undefined) config.port = opts.port;
  if (opts.root) config.root = opts.root;
  // The daemon owns daemon.log (timestamped, capped, #66) unless a caller supplies its own sink
  // (tests pass a no-op). Foreground `cafe daemon run` used to inherit stdout from launchd/systemd,
  // which cannot add timestamps or stop the file growing.
  const logFile = opened.log = opts.log ? undefined : daemonLog(config.host, home, { version: opts.version ?? "dev", pid: process.pid, mode });
  const log = opts.log ?? ((m: string) => logFile!(m));
  const began = performance.now();
  const daemon = opened.daemon = new Daemon({
    config, mode, home, router: opts.router, routerFactory: opts.routerFactory, timing: opts.timing, log, version: opts.version,
    recoveringOrders: true,
    onFatal: opts.onFatal, beforeDatabaseUpdate: beforeDatabaseUpdate && (() => beforeDatabaseUpdate(log)),
  });
  daemon.onHostLinked = () => opened.onHostLinked?.();
  const opening = performance.now();
  daemon.setSupervisorBooting(!opts.noSupervisor);
  // Load the router in the background (its own thread, pi-models.ts): the Web, the Agents and the CLI
  // must not wait for it. An Order that arrives meanwhile waits for it.
  daemon.startRouter();
  // Transport security (v4-6 #61). The Root owns the CA; every Daemon presents a leaf signed by it.
  const security = readTlsConfig(config);
  let tls: { tlsPort: number; current(): { cert: string; key: string } } | undefined;
  const tlsOpts =
    security.mode === "tls"
      ? await (async () => {
          const isRoot = daemon.isRoot;
          const boot = await bootstrapCa({ home, isRoot, root: config.root, token: config.token, security, log });
          let ca = boot.ca;
          let pendingRoot = boot.pendingRoot;
          const remote = !isRoot && !!config.root;
          if (remote && !pendingRoot) ca = { ...ca, key: "" };
          trustCaForClient(ca.cert);
          if (boot.enroll && !security.caFingerprint) {
            patchConfig(home, (raw) => raw.security?.tls?.caFingerprint ? [] : [[["security", "tls", "caFingerprint"], boot.enroll]]);
            config.security.tls.caFingerprint = boot.enroll;
          }
          const leafSans = () => daemon.desiredSans();
          const storedHostIdentity = daemon.store.hosts.getHostIdentityByHost(config.host);
          const existingHostLeaf = readLeaf(home, config.host);
          const enrolledHostId = existingHostLeaf ? hostIdFromCertificate(existingHostLeaf.cert) : undefined;
          const pending = existingHostLeaf ? undefined : pendingIdentity(home, hostSlug(config.host));
          const hostId = homeHostId(existingHostLeaf, storedHostIdentity?.hostId, remote) ?? pending?.hostId ?? newHostId();
          let active: { cert: string; key: string };
          const rootHostId = config.security.tls.rootHostId ?? daemon.rootHostId;
          daemon.tlsNeedsEnrollment = remote && (!enrolledHostId || !rootHostId);
          const enrollmentRequired = "this Host needs enrollment with a one-use Root invitation";
          const renewFromRoot = async (sans: string[], key: string, rootCa = ca.cert, address = daemon.rootAddressSetting.address) => {
            if (!address && daemon.rootConfigError) throw new Error(daemon.rootConfigError);
            if (!address || !rootHostId || !enrolledHostId) throw new Error("run `cafe connect <root> --invite <code>` to enroll this Host");
            const publicKey = createPublicKey(key).export({ format: "pem", type: "spki" }).toString();
            return renewHostFromRoot(await tlsAddressOf(address, { ca: rootCa }), rootCa, config.token, {
              rootHostId, hostId, privateKey: key, publicKey, sans,
            });
          };
          const issueNetworkLeaf = () => ensureLeaf(home, config.host, ca,
            { host: config.host, advertise: config.advertise, lan: localAddresses(), extra: config.security.tls.sans },
            {
              hostId, standalone: !remote && !isRoot, ...(pending?.hostId === hostId ? { key: pending.privateKey } : {}),
              fetchLeaf: async (sans) => {
                if (!existingHostLeaf) return undefined;
                const renewed = await renewFromRoot(sans, existingHostLeaf.key);
                return { cert: renewed.cert, key: existingHostLeaf.key };
              },
            });
          if (!pendingRoot) {
            try {
              if (daemon.tlsNeedsEnrollment) throw new Error(enrollmentRequired);
              const leaf = await issueNetworkLeaf();
              active = { cert: leaf.cert, key: leaf.key };
            } catch (err) {
              if (!remote) throw err;
              pendingRoot = { root: config.root!, reason: (err as Error).message };
            }
          }
          if (pendingRoot) {
            if (!boot.pendingRoot) ca = await generateCa();
            active = await issueHostLeaf(ca, leafSans(), hostId);
            trustCaForClient(ca.cert);
          }
          if (remote && rootHostId) {
            daemon.rootHostId = rootHostId;
            daemon.store.setKv("rootHostId", rootHostId);
          }
          const recordLocal = (cert: string) => daemon.setLocalHostIdentity({
            hostId, host: config.host, keyFingerprint: keyFingerprintOf(cert), state: "enrolled",
            revision: storedHostIdentity?.revision ?? 1,
          });
          if (!pendingRoot) recordLocal(active!.cert);
          const renewListeners = new Set<() => void>();
          const assertCanWriteLeaf = () => {
            if (opened.stopping) throw new Error("daemon is stopping");
          };
          // Write-through: a leaf issued here or by the Root replaces the on-disk one too, so a
          // restart after a renewal uses the fresh leaf instead of a stale file.
          const swap = (next: { cert: string; key: string }) => {
            assertCanWriteLeaf();
            writeLeaf(home, config.host, next);
            active = next;
            for (const fn of renewListeners) fn();
          };
          daemon.tlsContext = {
            ca: ca.cert,
            caFingerprint: ca.fingerprint256,
            network: !pendingRoot,
            current: () => active!,
            replace: (next) => {
              active = next;
              for (const fn of renewListeners) fn();
            },
            onRenew: (fn) => {
              renewListeners.add(fn);
              return () => renewListeners.delete(fn);
            },
            ...(isRoot
              ? {
                  issueHost: async (sans: string[], hostId: string, publicKey: string) => {
                    const fresh = await issueHostLeaf(ca, sans, hostId, publicKey);
                    return { cert: fresh.cert, key: fresh.key };
                  },
                }
              : {}),
            // A running Daemon renews its own leaf before expiry (v4-6 §5 B). The Root signs locally;
            // a child asks the Root, which needs the Root reachable — if it is not, the next timer
            // tick tries again, and the existing (not-yet-expired) leaf keeps working meanwhile.
            renew: async (sans?: string[]) => {
              const names = sans?.length ? sans : leafSans();
              if (pendingRoot && !daemon.tlsContext?.network) throw new Error("this Host is waiting for network enrollment or certificate renewal");
              const prev = active;
              if (ca.key) {
                const next = isRoot || !config.root
                  ? await issueHostLeaf(ca, names, hostId, prev.key)
                  : await issueLeaf(ca, names, 90, prev.key);
                swap({ cert: next.cert, key: prev.key });
                return;
              }
              const intent = daemon.rootAddressSetting;
              const renewed = await renewFromRoot(names, prev.key, ca.cert, intent.address);
              if (daemon.rootAddressSetting !== intent) throw new Error("the configured Root changed; retry renewal with the new address");
              swap({ cert: renewed.cert, key: prev.key });
            },
            /**
             * A child that booted while its Root was unreachable runs on a temporary local CA; this
             * enrols the real CA and obtains a leaf from it, in place (v4-6 §3.3 "retry enrolment
             * before the next dial"). Without it the child never left the temporary CA, so its
             * `wss://` links never came on and no peer accepted its leaf.
             */
            ...(pendingRoot && config.root
              ? {
                  enrol: async () => {
                    const intent = daemon.rootAddressSetting;
                    if (!intent.address) throw new Error(ROOT_ADDRESS_REQUIREMENT);
                    const assertCurrent = () => {
                      assertCanWriteLeaf();
                      if (daemon.rootAddressSetting !== intent) throw new Error("the configured Root changed; retrying with the new address");
                    };
                    const enrolled = await fetchRootCa(intent.address, config.security.tls.caFingerprint, config.token);
                    assertCurrent();
                    if (!enrolledHostId || !rootHostId || !existingHostLeaf) {
                      throw new Error("this Host has no Host identity yet: on the Root run `cafe host invite`, then run `cafe connect <root> --invite <code>` here");
                    }
                    const renewed = await renewFromRoot(leafSans(), existingHostLeaf.key, enrolled.cert, intent.address);
                    if (!issuedBy(enrolled.cert, renewed.cert)) throw new Error("renewal was not signed by the pinned Root CA");
                    assertCurrent();
                    const caFile = config.security.tls.ca ?? tlsPaths(home, "unused").caPath;
                    mkdirSync(join(caFile, ".."), { recursive: true });
                    writeFileSync(caFile, enrolled.cert, { mode: 0o644 });
                    config.security.tls.caFingerprint = enrolled.fingerprint256;
                    ca = enrolled;
                    daemon.tlsContext!.ca = enrolled.cert;
                    daemon.tlsContext!.caFingerprint = enrolled.fingerprint256;
                    swap({ cert: renewed.cert, key: existingHostLeaf.key });
                    recordLocal(renewed.cert);
                    trustCaForClient(enrolled.cert);
                    daemon.tlsContext!.network = true;
                    daemon.connectRoot();
                  },
                }
              : {}),
          };
          if (pendingRoot) daemon.tlsWaiting = pendingRoot.reason;
          const enrol = daemon.tlsContext.enrol;
          return { ca: ca.cert, currentCa: () => daemon.tlsContext!.ca, current: () => active, onRenew: (fn: () => void) => daemon.tlsContext!.onRenew(fn), ...(enrol ? { enrol } : {}) };
        })()
      : undefined;
  checkStartAllowed(home);
  const secured = performance.now();
  // A partially committed cancellation must be terminal before the first actor can reconnect.
  daemon.repairInterruptedCancellations();
  const server = opened.server = await startServer(daemon, { port: config.port, bind: opts.bind, webDist: opts.webDist, tlsPort: security.port, tls: tlsOpts });
  checkStartAllowed(home);
  tls = tlsOpts && server.tlsPort !== undefined ? { tlsPort: server.tlsPort, current: tlsOpts.current } : undefined;
  // Our TLS endpoint, for `url()` and `/api/tls` (v4-6 §10.3).
  if (tls) {
    daemon.tlsPort = tls.tlsPort;
    daemon.tlsBind = server.tlsBind;
  }
  config.port = server.port;
  daemon.log(`listening on :${server.port} as ${mode} (${daemon.url()})`);
  // Daemon.log has shown starts of 20–72 s; the next one says where the time went.
  const ready = performance.now();
  if (ready - began > 5_000) {
    const seconds = (ms: number) => `${(ms / 1000).toFixed(1)} s`;
    daemon.log(`slow start: ${seconds(ready - began)} (data ${seconds(opening - began)}, certificates ${seconds(secured - opening)}, server ${seconds(ready - secured)})`);
  }
  if (tls) daemon.log(`tls on :${tls.tlsPort} (ca ${daemon.tlsContext?.caFingerprint})`);
  else daemon.log("tls disabled (security.mode: plaintext)");
  // A leaf nearing expiry is renewed while the Daemon keeps running, not only at the next start
  // (v4-6 §5 B): otherwise a fleet that never restarts expires together and fails closed.
  // The same tick reissues when an address appeared that the leaf does not name (#91): a VPN that
  // comes up after boot must not wait for a restart.
  // Round 171 (#27): a TLS hub records what it runs, so the release its children fetch is exactly that.
  daemon.recordRunningRelease(home);
  if (tls) daemon.startLeafRenewalCheck(() => leafNeedsRenewal(tls!.current().cert) || missingSans(tls!.current().cert, daemon.desiredSans()).length > 0);
  // A child that booted while its Root was offline runs on a temporary local CA; retry enrolment so
  // it moves onto the real CA and its `wss://` links come on, without a restart (v4-6 §3.3).
  if (daemon.tlsContext?.enrol && !daemon.tlsContext.network) daemon.startEnrolmentRetry();
  if (!opts.noSupervisor) {
    try {
      const supervisor = new Supervisor({
        home,
        store: daemon.store,
        daemonAddr: `127.0.0.1:${server.port}`,
        log: (m) => daemon.log(m),
        onTeamMemberStopping: (rosterDir, member) => daemon.quarantineTeamMember(rosterDir, member),
        onTeamRunChanged: () => daemon.scheduleWebTeamRosters(),
        onMemberLeft: (file, reason) => daemon.memberLeft(file, reason),
      });
      daemon.restoreLocalRosterWriteScopes(supervisor);
      daemon.prepareSupervisorRestore(supervisor);
      const { reaped, skipped, notes } = await supervisor.restore((rosterDir, team) => {
        // An interrupted sync finishes only if the file still says what it was applying.
        if (!rosterFileMatches(rosterDir, team)) throw new Error("roster changed since the last sync; run cafe team sync");
        daemon.assertRosterOwner(rosterDir, readTeamRoster(rosterDir).team);
      }, (rosterDir, team) => {
        // v4-31 (#298/#301): an ordinary restart restores the running team (the last sync), checked
        // against its own name and channel; a file that differs is said, not obeyed.
        if (team.name && team.channel && daemon.teamRemoved(team.name, team.channel)) throw new Error(`team ${team.name} was removed`);
        daemon.assertRosterOwner(rosterDir, team);
        const drift = rosterDrift(rosterDir, team);
        return drift.state === "matches" ? undefined
          : `${rosterDir}: the .cafe file differs from the running team (${rosterDriftSummary(drift)}); restored the members from the last sync; run cafe team sync --dir ${shellWord(rosterDir)} to apply the file`;
      }, (team, interrupted) => daemon.skipSavedTeam(team, interrupted));
      await daemon.recoverTeamRelocation();
      if (reaped) daemon.log(`reaped ${reaped} barista worker group(s) left by a previous daemon`);
      for (const why of skipped) daemon.log(`barista restore/reap skipped: ${why}`);
      for (const note of notes) daemon.log(`barista restore: ${note}`);
    } catch (err) {
      daemon.log(`barista supervisor unavailable: ${(err as Error).message}`);
    } finally {
      daemon.setSupervisorBooting(false);
    }
  }
  checkStartAllowed(home);
  let stopAdvert: (() => void) | undefined;
  let searching: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;
  opened.stopDiscovery = () => {
    stopped = true;
    clearTimeout(searching);
    stopAdvert?.();
  };
  daemon.recover();
  daemon.finishOrderRecovery();
  daemon.supervisor?.finishLeaving();
  // Round 93: the search index is a catch-up projection; resume it once the registry can name agents.
  daemon.store.startSearchCatchUp();
  daemon.retention.backfillSearchIndex();
  // Round 198: Agent IDs in the index of who took part become names that outlive a session.
  // A list for display: a failure must not keep the daemon down, and the next start tries again.
  try {
    const converted = daemon.store.convertParticipants((id, error) => log(`agents of Thread ${id} not indexed: ${error.message}`));
    if (converted) log(`indexed the agents of ${converted} thread(s)`);
  } catch (error) {
    log(`agents of older threads not indexed: ${(error as Error).message}`);
  }
  daemon.connectRoot();
  void daemon.announceRoot();
  const discovery = config.discovery && process.env.CAFE_DISCOVERY !== "0";
  if (discovery && daemon.isRoot) {
    // Same formatter as every other address: `advertise` may already carry a port (#76).
    stopAdvert = advertiseRoot({ host: config.host, addr: () => advertisedAddress(config) });
  } else if (discovery && !config.root) {
    // No Root configured: look for exactly one on the LAN, retrying until found.
    const shouldSearch = () => !stopped && !config.root && !daemon.isRoot;
    const search = async () => {
      try {
        const roots = (await discoverRoots(2000)).filter((r) => r.host !== config.host);
        if (!shouldSearch()) return;
        if (roots.length === 1 && security.mode === "tls") {
          // Round 165: an encrypted hub admits only enrolled machines, so pointing at it here would
          // only end in a refusal (and make this standalone look like a member of that network).
          daemon.log(`found the hub ${roots[0]!.host} at ${roots[0]!.addr}; to join it, run cafe host invite on that machine and the cafe connect command it prints here`);
          return;
        }
        if (roots.length === 1) {
          daemon.setRoot(roots[0]!.addr);
          daemon.log(`discovered root ${roots[0]!.host} at ${roots[0]!.addr}`);
          return;
        }
        if (roots.length > 1) daemon.log(`several roots on the LAN (${roots.map((r) => `${r.host} ${r.addr}`).join(", ")}); pick one with \`cafe root set\``);
      } catch (error) {
        if (shouldSearch()) daemon.log(`Root discovery could not apply: ${String((error as Error).message)}`);
      }
      if (!shouldSearch()) return;
      searching = setTimeout(() => void search(), 15_000);
      searching.unref?.();
    };
    void search();
  }
  return { daemon, server, stop };
}
