import { lstatSync, readFileSync } from "node:fs";
import { request } from "node:http";
import { join } from "node:path";
import { DRAIN_RESPONSE_ALLOWANCE_MS, MAX_HTTP_JSON_BYTES } from "@cafe/protocol";
import { decodeMaintenanceJson, MaintenanceProofs, newMaintenanceNonce, type MaintenanceInstanceRequest, type MaintenanceMutation, type MaintenanceWitness } from "../../daemon/src/api/update-maintenance-auth.ts";
import type { DrainResult } from "../../daemon/src/api/update-maintenance.ts";

const path = "/api/maintenance/v2/";
const exchangeTimeoutMs = 1_250;
const absent = Symbol("connection-refused");

function endpoint(base: string): URL {
  const url = new URL(base);
  if (url.protocol !== "http:" || !["127.0.0.1", "[::1]", "localhost"].includes(url.hostname) ||
      url.username || url.password || url.pathname !== "/" || url.search || url.hash) {
    throw new Error("maintenance requires the Home's direct HTTP loopback endpoint");
  }
  // Cafe's default listener uses IPv4. Keep the conventional localhost alias deterministic
  // and do not resolve it through DNS or the host resolver into multiple possible endpoints.
  if (url.hostname === "localhost") url.hostname = "127.0.0.1";
  return url;
}

/** A single direct request, not fetch: no proxy, redirect, pooled socket, or inherited headers. */
function exchange(url: URL, method: "GET" | "POST", budget: number, payload?: object): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const body = payload && JSON.stringify(payload);
    let connected = false;
    const req = request(url, {
      method, agent: false, signal: AbortSignal.timeout(Math.max(1, Math.floor(budget))),
      ...(body ? { headers: { "content-type": "application/json", "content-length": Buffer.byteLength(body) } } : {}),
    }, (res) => {
      if (res.statusCode !== 200 || res.headers["content-type"]?.split(";", 1)[0]?.trim().toLowerCase() !== "application/json" ||
          res.headers["content-encoding"] !== undefined) {
        res.destroy();
        reject(new Error("maintenance exchange was refused"));
        return;
      }
      let size = 0;
      const chunks: Buffer[] = [];
      res.on("error", reject);
      res.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > MAX_HTTP_JSON_BYTES) res.destroy(new Error("maintenance response is too large"));
        else chunks.push(chunk);
      });
      res.on("end", () => {
        try { resolve(decodeMaintenanceJson(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(Buffer.concat(chunks, size)))); }
        catch { reject(new Error("maintenance response is not valid JSON")); }
      });
    });
    req.on("upgrade", (_res, socket) => {
      socket.destroy();
      reject(new Error("maintenance does not permit protocol upgrades"));
    });
    req.on("close", () => reject(new Error("maintenance connection closed before a complete response")));
    req.on("socket", (socket) => { socket.once("connect", () => { connected = true; }); });
    req.on("error", (error: NodeJS.ErrnoException) => {
      if (method === "GET" && !connected && error.code === "ECONNREFUSED") resolve(absent);
      else reject(error);
    });
    req.end(body);
  });
}

function operatorKey(home: string): string {
  const file = join(home, "operator.key");
  const stat = lstatSync(file);
  if (!stat.isFile() || (stat.mode & 0o077) !== 0 || stat.size !== 64) throw new Error("maintenance requires a valid local operator key file");
  return readFileSync(file, "utf8");
}

export interface MaintenanceConnection {
  readonly witness: MaintenanceWitness;
  /** Resolve only after verifying the authenticated stop acceptance on this exact instance. */
  stop(timeoutMs: number): Promise<DrainResult>;
}

/** Undefined means only that the configured endpoint refused a connection, not that the Home is offline. */
export async function openMaintenance(base: string, home: string, expectedHomeId: string): Promise<MaintenanceConnection | undefined> {
  const origin = endpoint(base);
  const probe: MaintenanceInstanceRequest = {
    version: 2, direction: "request", method: "GET", operation: "instance", witness: null, nonce: newMaintenanceNonce(), payload: {},
  };
  const instance = new URL(`${path}instance?nonce=${probe.nonce}`, origin);
  let proofs: MaintenanceProofs;
  let reply;
  try {
    const value = await exchange(instance, "GET", exchangeTimeoutMs);
    if (value === absent) return undefined;
    proofs = new MaintenanceProofs(operatorKey(home));
    reply = proofs.verifyResponse(probe, value, expectedHomeId);
  } catch {
    throw new Error("update_authentication_failed: could not authenticate the running Home; no stop was requested");
  }
  if (reply?.operation !== "instance") throw new Error("update_authentication_failed: could not authenticate the running Home; no stop was requested");
  const offer = reply.payload.offer;
  const witness = Object.freeze(reply.witness);
  let used = false;
  const send = async (operation: Pick<Extract<MaintenanceMutation, { operation: "prepare" }>, "operation" | "payload">
    | Pick<Extract<MaintenanceMutation, { operation: "drain" }>, "operation" | "payload">
    | Pick<Extract<MaintenanceMutation, { operation: "stop" }>, "operation" | "payload">, budget: number) => {
    const signed = proofs.signRequest({ version: 2, direction: "request", method: "POST", witness,
      nonce: newMaintenanceNonce(), ...operation });
    const value = await exchange(new URL(path + operation.operation, origin), "POST", budget, signed);
    const response = proofs.verifyResponse(signed.envelope, value, expectedHomeId);
    if (response?.operation !== operation.operation) throw new Error("maintenance response did not match its authenticated request");
    return response;
  };
  return {
    witness,
    async stop(timeoutMs) {
      if (used) throw new Error("this maintenance offer was already used");
      used = true;
      const attemptId = newMaintenanceNonce();
      let prepared;
      try { prepared = await send({ operation: "prepare", payload: { attemptId, offer, timeoutMs } }, exchangeTimeoutMs); }
      catch { throw new Error("update_prepare_unconfirmed: maintenance preparation was not confirmed; no stop was requested"); }
      if (prepared.operation !== "prepare" || prepared.payload.beginWithinMs <= 0) throw new Error("update_prepare_unconfirmed: maintenance preparation expired; no stop was requested");
      const session = { attemptId, offer, grant: prepared.payload.grant };
      let drained;
      try { drained = await send({ operation: "drain", payload: session }, timeoutMs + DRAIN_RESPONSE_ALLOWANCE_MS); }
      catch { throw new Error("update_drain_unconfirmed: the daemon may be draining until the grant expires; no stop was requested"); }
      if (drained.operation !== "drain") throw new Error("update_drain_unconfirmed: no matching drain receipt; no stop was requested");
      try { await send({ operation: "stop", payload: { ...session, receipt: drained.payload.receipt } }, exchangeTimeoutMs); }
      catch { throw new Error("update_stop_unconfirmed: stop could not be confirmed; the daemon may have stopped, but no release was switched"); }
      const { waitedMs, openThreads, retryable } = drained.payload;
      return { waitedMs, openThreads, retryable };
    },
  };
}
