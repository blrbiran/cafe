import { existsSync } from "node:fs";
import { createConnection } from "node:net";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { canonicalPathOrMissing } from "../../daemon/src/team-paths.ts";
import { cafeHome, configInitialized, configuredListenerPort, ConfigValidationError, homeId, loadConfig } from "../../daemon/src/config.ts";
import { authorizeDaemonStart, recordDaemonStop, stopRequested } from "../../daemon/src/daemon-stop.ts";
import { daemonLeaseFree, tryMaintenanceLock, waitDaemonLeaseFree } from "../../daemon/src/release/maintenance-lock.ts";
import { readUpdateState } from "../../daemon/src/release/state.ts";
import type { UpdateHealth } from "../../daemon/src/release/health.ts";
import { PROTOCOL_VERSION } from "@cafe/protocol/version";
import { waitForMaintenance, assertHealthIsMine, lockHolder, homeListenerHint, LOCAL_HEALTH_TIMEOUT_MS, notInitialized, startLocalDaemon, awaitManagedStart, stdoutLogMark } from "./context.ts";
import { CliError } from "./errors.ts";

export type LocalInstance = { url: string; health: { host: string; pid: number; homeId: string; isRoot?: boolean; startedAt?: number; orderRecovery?: string; protocolVersion?: number; version?: string; draining?: boolean; update?: UpdateHealth; metrics?: { threadsTotal?: unknown }; [key: string]: any }; ready: boolean };
export type LocalProbe = { instance?: LocalInstance; target?: string; code?: string; holder?: number };
const localUrl = (port: number) => `http://127.0.0.1:${port}`;

function errorCode(error: unknown): string {
  const err = error as { name?: string; code?: string; cause?: { code?: string; message?: string } };
  if (err.cause?.message === "bad port") return "http_port_blocked";
  return err.name === "TimeoutError" ? "ETIMEDOUT" : err.cause?.code ?? err.code ?? "UNKNOWN";
}

async function request(url: string, path: string, init?: RequestInit, timeout = LOCAL_HEALTH_TIMEOUT_MS): Promise<Response> {
  return fetch(`${url}${path}`, { ...init, signal: AbortSignal.timeout(timeout), redirect: "error" });
}

/** Only an accepted loopback connection proves a pending port is already occupied. */
function portOccupied(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = createConnection({ port, host: "127.0.0.1" });
    const done = (occupied: boolean) => { socket.destroy(); resolve(occupied); };
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
    socket.setTimeout(500, () => done(false));
  });
}

export async function localStatusApi<T = any>(instance: LocalInstance, path: string): Promise<T> {
  if (instance.health.protocolVersion !== PROTOCOL_VERSION) throw new CliError("protocol_mismatch", "the local daemon speaks a different protocol");
  // A snapshot may await upstream data before falling back to the local view.
  const res = await request(instance.url, path, undefined, 8_000);
  if (!res.ok) throw new CliError("daemon_unreachable", `${path} on ${instance.url} returned HTTP ${res.status}`);
  return await res.json() as T;
}

export interface HomeManagement {
  home: string;
  config(): ReturnType<typeof loadConfig>;
  configIssue(): CliError | undefined;
  probe(): Promise<LocalProbe>;
  status(): Promise<LocalProbe>;
  ready(pid?: number): Promise<LocalInstance | undefined>;
  managedReady(): Promise<LocalInstance | undefined>;
  uncertain(state: LocalProbe): CliError;
  manage<T>(operation: () => Promise<T>): Promise<T>;
  start(opts?: { auto?: boolean }): Promise<LocalInstance>;
  stop(): Promise<boolean>;
  restart(opts?: { auto?: boolean }): Promise<LocalInstance>;
}

export function captureHome(path = cafeHome()): HomeManagement {
  const home = canonicalPathOrMissing(path);
  const id = homeId(home);
  const config = () => {
    try {
      const cfg = loadConfig(home);
      if (cfg.security.mode === "tls" && cfg.port > 0 && cfg.port === cfg.security.tls.port) {
        throw new CliError("bad_config", `${join(home, "config.yml")}: port and security.tls.port cannot both listen on ${cfg.port}\nnext: cafe config set security.tls.port 0`);
      }
      return cfg;
    } catch (error) {
      if (error instanceof ConfigValidationError) throw new CliError(error.code, error.message);
      throw error;
    }
  };
  const configIssue = (): CliError | undefined => {
    try { config(); }
    catch (error) {
      if (error instanceof CliError && error.code === "bad_config") return error;
      throw error;
    }
  };
  async function probe(): Promise<LocalProbe> {
    const holder = lockHolder(home);
    const recorded = homeListenerHint(home, holder);
    async function sample(port: number, allowLegacy: boolean): Promise<LocalProbe> {
      const target = localUrl(port);
      try {
        const response = await request(target, "/api/health");
        if (!response.ok) return { target, holder, code: `HTTP_${response.status}` };
        const health = await response.json() as LocalInstance["health"];
        assertHealthIsMine(health ?? {}, home, target);
        if (!Number.isSafeInteger(health.pid) || health.pid <= 0 || lockHolder(home) !== holder || (holder && health.pid !== holder)) {
          return { target, holder, code: "identity_changed" };
        }
        const current = recorded?.port === port && recorded.startedAt === health.startedAt;
        if (!current && !allowLegacy) return { target, holder, code: "identity_changed" };
        const ready = health.orderRecovery !== "recovering" && (current || !holder || readUpdateState(home).trial?.pid !== holder);
        return { target, holder, instance: { url: target, health, ready } };
      } catch (error) {
        if (error instanceof CliError) throw error;
        return { target, holder, code: errorCode(error) };
      }
    }
    let previous: LocalProbe | undefined;
    let rejected: unknown;
    if (recorded) {
      try { previous = await sample(recorded.port, false); }
      catch (error) { rejected = error; }
    }
    if (previous?.instance) return previous;
    const configured = configuredListenerPort(home);
    if (configured) {
      const fallback = await sample(configured, true);
      if (!rejected || fallback.instance) return fallback;
    }
    if (rejected) throw rejected;
    return previous ?? { holder };
  }
  /**
   * A live daemon that does not answer yet is starting, or replacing itself in place to follow its hub
   * (same process, port closed for a moment). Give it that moment before calling it unconfirmed.
   */
  async function settled(): Promise<LocalProbe> {
    const until = Date.now() + 15_000;
    for (;;) {
      const state = await probe();
      const pending = state.holder && (state.instance ? !state.instance.ready : [undefined, "ECONNREFUSED", "ECONNRESET", "identity_changed"].includes(state.code));
      if (!pending || Date.now() >= until) return state;
      await sleep(100);
    }
  }
  function uncertain(state: LocalProbe): CliError {
    const at = state.target ? ` at ${state.target}` : "";
    const pid = state.holder ? ` (pid ${state.holder})` : "";
    if (state.code === "http_port_blocked") return new CliError("http_port_blocked", `the HTTP client does not support the configured listener${at}\nnext: cafe config set port <free-port>`);
    const hint = state.code === "EPERM" || state.code === "EACCES" || state.code === "ETIMEDOUT" || state.code === "UND_ERR_SOCKET"
      ? "; if this runs inside a sandbox, check its localhost access" : "";
    return new CliError("daemon_unconfirmed", `cannot confirm the daemon for ${home}${at}${pid}${state.code ? `: ${state.code}` : ""}\nnext: inspect ${join(home, "daemon.log")}${hint}`);
  }
  function hasWriter(): boolean {
    return existsSync(join(home, "daemon-lease.db")) && !daemonLeaseFree(home);
  }
  async function status(): Promise<LocalProbe> {
    if (!configInitialized(home) && !lockHolder(home)) {
      if (hasWriter()) throw uncertain({ code: "writer_still_active" });
      throw notInitialized(home);
    }
    const state = await probe();
    if (!state.instance) {
      if (state.holder || (state.code && state.code !== "ECONNREFUSED")) throw uncertain(state);
      if (hasWriter()) throw uncertain({ ...state, code: "writer_still_active" });
    }
    return state;
  }
  async function ready(pid?: number): Promise<LocalInstance | undefined> {
    const { instance, holder } = await probe();
    return instance?.ready && holder === instance.health.pid && (pid === undefined || pid === holder) ? instance : undefined;
  }
  async function startOwned(opts: { auto?: boolean } = {}): Promise<LocalInstance> {
    config(); // No spawn or manager command can succeed on an invalid desired configuration.
    const state = await probe();
    if (opts.auto && stopRequested(home)) {
      throw new CliError("daemon_stopped", "the cafe daemon is stopped (someone ran cafe daemon stop)\nnext: cafe daemon start");
    }
    if (state.instance?.ready && state.holder === state.instance.health.pid) {
      if (!opts.auto) authorizeDaemonStart(home);
      return state.instance;
    }
    if (state.instance && !state.holder) throw uncertain(state);
    if (!state.holder && state.code !== "ECONNREFUSED" && state.code !== undefined) throw uncertain(state);
    if (!state.holder && hasWriter()) throw uncertain({ ...state, code: "writer_still_active" });
    if (!opts.auto) authorizeDaemonStart(home);
    return startLocalDaemon({ local: scope });
  }
  async function shutdown(state: LocalProbe): Promise<void> {
    const instance = state.instance;
    if (!instance || state.holder !== instance.health.pid || lockHolder(home) !== state.holder || !instance.ready) throw uncertain(state);
    // Protocol 8 already required both guards. Older listeners stay untouched when support is uncertain.
    if ((instance.health.protocolVersion ?? 0) < 8) throw uncertain(state);
    const res = await request(instance.url, "/api/shutdown", {
      method: "POST",
      headers: { "x-cafe-expected-pid": String(instance.health.pid), "x-cafe-expected-home": id },
    });
    if (!res.ok) throw new CliError("shutdown_rejected", `local daemon did not accept shutdown at ${instance.url} (HTTP ${res.status})`);
    const ack = await res.json() as { ok?: unknown; homeId?: unknown; pid?: unknown };
    if (ack.ok !== true || ack.homeId !== id || ack.pid !== instance.health.pid) throw uncertain(state);
  }
  async function stoppedAnswer(instance: LocalInstance): Promise<boolean> {
    try {
      const res = await request(instance.url, "/api/health");
      if (!res.ok) return false;
      const h = await res.json() as Partial<LocalInstance["health"]> & { ok?: boolean };
      return h?.ok === false || (typeof h?.homeId === "string" && Number.isSafeInteger(h.pid) &&
        (h.homeId !== instance.health.homeId || h.pid !== instance.health.pid));
    } catch (error) {
      return errorCode(error) === "ECONNREFUSED";
    }
  }
  async function waitStopped(state: LocalProbe): Promise<void> {
    const until = Date.now() + 10_000;
    for (;;) {
      const holder = lockHolder(home);
      if (holder && holder !== state.holder) throw uncertain({ ...state, holder, code: "identity_changed" });
      if (!holder && state.instance && await stoppedAnswer(state.instance)) break;
      if (Date.now() >= until) throw uncertain(state);
      await sleep(100);
    }
    await waitDaemonLeaseFree(home, Math.max(0, until - Date.now()));
  }
  async function manage<T>(operation: () => Promise<T>): Promise<T> {
    await waitForMaintenance(home);
    const release = tryMaintenanceLock(home);
    if (!release) throw new CliError("daemon_updating", `another maintenance operation is changing ${home}; the daemon was left alone\nnext: cafe daemon status, then retry`);
    try { return await operation(); }
    finally { release(); }
  }
  async function stopOwned(): Promise<boolean> {
    if (!configInitialized(home) && !lockHolder(home) && !hasWriter()) {
      const { serviceJob, observeServiceJob } = await import("./service-job.ts");
      const job = serviceJob(home);
      if (!job || observeServiceJob(job, home).kind !== "owned") throw notInitialized(home);
    }
    recordDaemonStop(home);
    const deadline = Date.now() + 5_000;
    for (;;) {
      const state = await probe();
      if (state.instance?.ready && state.holder === state.instance.health.pid) {
        await shutdown(state);
        await waitStopped(state);
        return true;
      }
      if (!state.instance && !state.holder && (!state.code || state.code === "ECONNREFUSED") && !hasWriter()) return false;
      if (Date.now() >= deadline || (state.instance && !state.holder)) {
        const detail = uncertain(state);
        throw new CliError(detail.code, `the stop was recorded, but the daemon's exit was not confirmed: ${detail.message}`);
      }
      await sleep(100);
    }
  }
  async function checkPendingPorts(instance: LocalInstance): Promise<void> {
    const cfg = config();
    const plain = Number(new URL(instance.url).port || 80);
    const live = new Set([plain, instance.health.tls?.port]);
    for (const [key, port] of [["port", cfg.port], ["security.tls.port", cfg.security.mode === "tls" ? cfg.security.tls.port : 0]] as const) {
      if (port > 0 && !live.has(port) && await portOccupied(port)) {
        throw new CliError("port_in_use", `${key} ${port} is already in use; the current daemon was left running\nnext: cafe config set ${key} <free-port>`);
      }
    }
    if (cfg.port > 0 && cfg.port !== plain) {
      // Normal HTTP still uses fetch's port policy. Do not stop a running daemon to move it onto
      // a port the CLI cannot operate, even if the OS permits that bind.
      try { await (await request(localUrl(cfg.port), "/api/health", undefined, 500)).body?.cancel(); }
      catch (error) { if (errorCode(error) === "http_port_blocked") throw uncertain({ target: localUrl(cfg.port), code: "http_port_blocked" }); }
    }
  }
  async function restartOwned(opts: { auto?: boolean } = {}): Promise<LocalInstance> {
    config();
    if (opts.auto && stopRequested(home)) throw new CliError("daemon_stopped", "this Cafe Home was stopped\nnext: cafe daemon start");
    let checked: LocalProbe | undefined;
    const mark = stdoutLogMark(home);
    const managed = await (await import("./service.ts")).restartManagedService(home, {
      verifyRunning: async (expectedPid) => {
        checked = await settled();
        if (expectedPid !== undefined && checked.instance?.health.pid !== expectedPid) throw uncertain(checked);
        if (!checked.instance && (checked.holder || (checked.code && checked.code !== "ECONNREFUSED") || hasWriter())) throw uncertain(checked);
        if (checked.instance) await checkPendingPorts(checked.instance);
        return checked.instance !== undefined;
      },
      shutdown: () => shutdown(checked!),
      waitStopped: () => waitStopped(checked!),
      beforeStart: () => { config(); if (!opts.auto) authorizeDaemonStart(home); },
    });
    if (managed) {
      let instance: LocalInstance | undefined;
      await awaitManagedStart(home, mark, `the autostart job for ${home} was restarted`, async () => !!(instance = await managedReady()), () => localUrl(config().port));
      return instance!;
    }
    const state = await settled();
    if (state.instance) {
      await checkPendingPorts(state.instance);
      await shutdown(state);
      await waitStopped(state);
    } else if (state.holder || (state.code && state.code !== "ECONNREFUSED") || hasWriter()) throw uncertain(state);
    return startOwned(opts);
  }
  async function managedReady(): Promise<LocalInstance | undefined> {
    const instance = await ready();
    if (!instance) return;
    const { serviceJob, observeServiceJob } = await import("./service-job.ts");
    const job = serviceJob(home);
    if (!job) return;
    const observed = observeServiceJob(job, home);
    if (observed.kind === "owned" && observed.active && observed.mainPid === instance.health.pid && lockHolder(home) === observed.mainPid) return instance;
  }
  const scope: HomeManagement = {
    home, config, configIssue, probe, status, ready, managedReady, uncertain, manage,
    start: (opts) => manage(() => startOwned(opts)), stop: () => manage(stopOwned), restart: (opts) => manage(() => restartOwned(opts)),
  };
  return scope;
}
