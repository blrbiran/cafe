import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { once } from "node:events";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { MaintenanceProofs, parseMaintenanceInstanceRequest, type MaintenanceMutation, type MaintenanceWitness } from "../packages/daemon/src/api/update-maintenance-auth.ts";
import { openMaintenance } from "../packages/cli/src/update-maintenance-client.ts";
import { tempDir, useCleanup } from "./helpers.ts";

const cleanup = useCleanup();
const key = "a".repeat(64);
const token = (digit: string) => digit.repeat(64);
const witness: MaintenanceWitness = { homeId: "12".repeat(8), pid: 123, incarnation: token("b"), version: "0.1.0" };
const offer = token("c");
const grant = token("d");
const receipt = token("e");

async function fixture(mode: "ok" | "unverified" | "lost-stop" | "compat" | "upgrade" | "wrong-stop" | "wrong-media") {
  const home = tempDir(cleanup, "cafe-maintenance-client-");
  writeFileSync(join(home, "operator.key"), key, { flag: "wx", mode: 0o600 });
  const requests: Array<{ action: string; credential?: string; bytes?: string }> = [];
  const signer = new MaintenanceProofs(mode === "unverified" ? token("f") : key);
  const send = (res: ServerResponse, body: unknown) => {
    res.writeHead(200, { "content-type": mode === "wrong-media" ? "text/plain" : "application/json" });
    res.end(JSON.stringify(body));
  };
  const serve = async (req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url!, "http://localhost");
    const action = url.pathname.split("/").at(-1)!;
    const request = { action, credential: req.headers["x-cafe-operator-key"] as string | undefined, bytes: "" };
    requests.push(request);
    for await (const chunk of req) request.bytes += chunk as Buffer;
    if (mode === "compat") return send(res, { ...witness, offer });
    if (action === "instance") {
      if (mode === "upgrade") { res.writeHead(101, { connection: "upgrade", upgrade: "fixture" }).end(); return; }
      const probe = parseMaintenanceInstanceRequest({ version: 2, direction: "request", method: "GET", operation: "instance", witness: null, nonce: url.searchParams.get("nonce"), payload: {} });
      if (!probe) { res.writeHead(400).end(); return; }
      return send(res, signer.signResponse(probe, { version: 2, direction: "response", method: "GET", operation: "instance", nonce: probe.nonce, witness, payload: { offer } }));
    }
    if (action !== "prepare" && action !== "drain" && action !== "stop") { res.writeHead(404).end(); return; }
    const verified = signer.verifyRequest(JSON.parse(request.bytes), action as MaintenanceMutation["operation"], witness);
    if (!verified || verified.payload.offer !== offer) { res.writeHead(403).end(); return; }
    const base = { version: 2 as const, direction: "response" as const, method: "POST" as const, nonce: verified.nonce, witness };
    if (verified.operation === "prepare") return send(res, signer.signResponse(verified, { ...base, operation: "prepare", payload: { ...verified.payload, grant, beginWithinMs: 2_000, expiresInMs: 5_000 } }));
    if (verified.payload.grant !== grant) { res.writeHead(403).end(); return; }
    if (verified.operation === "drain") return send(res, signer.signResponse(verified, { ...base, operation: "drain", payload: { ...verified.payload, receipt, waitedMs: 1, openThreads: 1, retryable: ["open"] } }));
    if (mode === "lost-stop") { res.destroy(); return; }
    if (mode === "wrong-stop") {
      const other = { ...verified, nonce: token("0") };
      return send(res, signer.signResponse(other, { ...base, nonce: other.nonce, operation: "stop", payload: { ...verified.payload, ok: true } }));
    }
    return send(res, signer.signResponse(verified, { ...base, operation: "stop", payload: { ...verified.payload, ok: true } }));
  };
  const server = createServer((req, res) => { void serve(req, res).catch(() => { res.destroy(); }); });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("fixture did not bind");
  const close = () => new Promise<void>((resolve) => { server.close(() => resolve()); });
  cleanup.push(close);
  return { home, base: `http://127.0.0.1:${addr.port}`, requests, close };
}

it("uses only authenticated frames on the configured loopback and verifies the same stop attempt", async () => {
  const target = await fixture("ok");
  const connection = await openMaintenance(target.base, target.home, witness.homeId);
  expect(connection?.witness).toEqual(witness);
  await expect(connection?.stop(2)).resolves.toEqual({ waitedMs: 1, openThreads: 1, retryable: ["open"] });
  expect(target.requests.map((r) => r.action)).toEqual(["instance", "prepare", "drain", "stop"]);
  expect(target.requests[0]?.bytes).toBe("");
  for (const request of target.requests) {
    expect(request.credential).toBeUndefined();
    expect(request.bytes).not.toContain(key);
  }
});

it.each(["unverified", "compat", "upgrade", "wrong-media"] as const)("refuses an unverified first witness (%s) without a mutation", async (mode) => {
  const target = await fixture(mode);
  await expect(openMaintenance(target.base, target.home, witness.homeId)).rejects.toThrow(/authenticate/i);
  expect(target.requests.map((r) => r.action)).toEqual(["instance"]);
});

it.each(["lost-stop", "wrong-stop"] as const)("does not turn an ambiguous stop reply (%s) into success or a legacy retry", async (mode) => {
  const target = await fixture(mode);
  const connection = await openMaintenance(target.base, target.home, witness.homeId);
  await expect(connection?.stop(2)).rejects.toThrow(/stop could not be confirmed/i);
  expect(target.requests.map((r) => r.action)).toEqual(["instance", "prepare", "drain", "stop"]);
});

it("distinguishes a refused direct connection from an unverified listener", async () => {
  const target = await fixture("ok");
  await target.close();
  await expect(openMaintenance(target.base, target.home, witness.homeId)).resolves.toBeUndefined();
});
