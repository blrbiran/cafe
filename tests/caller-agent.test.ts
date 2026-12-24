import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync } from "node:fs";
import { networkInterfaces } from "node:os";
import { join, resolve } from "node:path";
import { TeamSpec } from "@cafe/protocol";
import { expect, it } from "vitest";
import { barista, identity, startDaemon, useCleanup } from "./helpers.ts";

/** Spec 2026-12-24 caller identity §1/§2: a `cafe` command run by a registered agent's shell names that agent. */
const BIN = resolve(import.meta.dirname, "../packages/cli/bin/cafe.js");
const cleanup = useCleanup();

const MARKERS = ["CODEX_THREAD_ID", "CLAUDECODE", "OMPCODE", "PI_CODING_AGENT", "CAFE_TOKEN", "CAFE_DAEMON"];
function cafe(home: string, args: string[], extra: Record<string, string>) {
  const env: NodeJS.ProcessEnv = { ...process.env, CAFE_HOME: home, ...extra };
  for (const key of MARKERS) if (!(key in extra)) delete env[key];
  return new Promise<{ code: number | null; out: string; err: string }>((done) => {
    const p = spawn(process.execPath, [BIN, ...args], { env });
    let out = "", err = "";
    p.stdout.on("data", (d) => (out += d));
    p.stderr.on("data", (d) => (err += d));
    p.on("close", (code) => done({ code, out, err }));
  });
}
it("never hands a question addressed to a team or a duty back to the agent that asks", async () => {
  const d = await startDaemon("caller3", { mode: "root" });
  cleanup.push(d.stop);
  for (const dir of ["a", "b"]) mkdirSync(join(d.home, dir));
  d.daemon.publishRoster(d.home, TeamSpec.parse({ name: "shop", channel: "shop", members: [
    { name: "orch", duty: "orchestrator", dir: "." }, { name: "dev1", duty: "developer", dir: "a" }, { name: "dev2", duty: "developer", dir: "b" },
  ] }));
  const member = (name: string, duty: string, pid?: number) => barista(d.addr, identity(name, { duty, member: name, team: "shop", teamChannel: "shop", channels: ["shop"], ...(pid ? { pid } : {}) }));
  const orch = await member("orch", "orchestrator", process.pid);
  cleanup.push(() => orch.client.close());
  const ask = async (...args: string[]) => JSON.parse((await cafe(d.home, ["--json", "ask", "--async", ...args, "hi"], OMP)).out);
  for (const args of [["--to", "shop"], ["--to", "shop", "--channel", "brandnew"], ["--to", "orchestrator"]]) {
    expect(JSON.stringify(await ask(...args)), args.join(" ")).toContain("self_delivery");
  }
  orch.client.close();
  await expect.poll(() => d.daemon.registry.get(orch.rec.agentId)?.status ?? "offline").toBe("offline");
  const dev1 = await member("dev1", "developer", process.pid);
  const dev2 = await member("dev2", "developer");
  cleanup.push(() => dev1.client.close(), () => dev2.client.close());
  const { threadId } = await ask("--to", "developer");
  expect(d.daemon.thread(threadId)!.meta.targets).toEqual([dev2.rec.agentId]);
}, 60_000);

it("ignores a caller process id that comes from another machine", async () => {
  const d = await startDaemon("caller4", { mode: "root" });
  cleanup.push(d.stop);
  const seen: number[] = [];
  d.daemon.agentOfProcess = async (pid) => { seen.push(pid); return undefined; };
  const address = Object.values(networkInterfaces()).flat().find((entry) => entry?.family === "IPv4" && !entry.internal)?.address;
  const post = (host: string) => fetch(`http://${host}:${d.addr.split(":").pop()}/api/orders`, {
    method: "POST", headers: { "content-type": "application/json", "x-cafe-order-owner": "a".repeat(64), "x-cafe-caller-pid": "4242", ...(d.daemon.config.token ? { authorization: `Bearer ${d.daemon.config.token}` } : {}) },
    body: JSON.stringify({ body: "hi" }),
  }).then((r) => r.status, () => undefined);
  await post("127.0.0.1");
  expect(seen).toEqual([4242]);
  if (address) await post(address);
  expect(seen).toEqual([4242]);
});

/** omp gives its shell both markers. */
const OMP = { OMPCODE: "1", CLAUDECODE: "1" };

it("names the registered agent whose shell asked, and lets that Home report on and delegate from the work", async () => {
  const d = await startDaemon("caller", { mode: "root" });
  cleanup.push(d.stop);
  const orch = await barista(d.addr, identity("orch", { agent: "omp", pid: process.pid, channels: ["lab"] }));
  const dev = await barista(d.addr, identity("dev"));
  cleanup.push(() => orch.client.close(), () => dev.client.close());

  const asked = await cafe(d.home, ["--json", "ask", "--to", "dev", "--async", "check it"], OMP);
  expect(asked.code, asked.err).toBe(0);
  const { threadId } = JSON.parse(asked.out);
  const { order } = d.daemon.thread(threadId)!.events.find((e) => e.event.type === "order.created")!.event as any;
  expect(order.from.address).toBe("omp@caller");
  expect(order.via).toEqual({ id: orch.rec.agentId, address: orch.rec.address });
  expect(order).toMatchObject({ origin: "agent", personSent: true });

  // #547: the owner key is what matters, not who typed the command.
  await expect.poll(() => d.daemon.thread(threadId)?.meta.status).toBe("done");
  const child = await cafe(d.home, ["--json", "ask", "--delegate", "--parent-thread", threadId, "--to", "dev", "--async", "a part of it"], OMP);
  expect(child.code, child.err).toBe(0);
  const report = await cafe(d.home, ["--json", "report", threadId, "all done"], OMP);
  expect(report.code, report.err).toBe(0);
  expect(d.daemon.thread(threadId)!.meta.finalReport?.text).toBe("all done");
  await expect(d.daemon.reportAsOwner(threadId, order.orderId, "not mine", { ownerKey: "c".repeat(64) })).rejects.toMatchObject({ code: "not_owner" });

  // An explicit --via is the caller's own statement.
  const via = await cafe(d.home, ["--json", "ask", "--to", "dev", "--async", "--via", "someone@else", "relay"], OMP);
  expect((d.daemon.thread(JSON.parse(via.out).threadId)!.meta as any).via).toEqual({ address: "someone@else" });

  // Routing does not hand the question back to the agent that is waiting for its answer.
  dev.client.close();
  await expect.poll(() => d.daemon.registry.get(dev.rec.agentId)?.status ?? "offline").toBe("offline");
  const self = await cafe(d.home, ["--json", "ask", "--channel", "lab", "--async", "anyone?"], OMP);
  expect(self.code).not.toBe(0);
  expect(orch.client.recentEvents()).not.toContainEqual(expect.objectContaining({ event: expect.objectContaining({ type: "order.assigned" }) }));
}, 60_000);

it("takes the nearest registered ancestor, and only an online agent of this machine", async () => {
  const d = await startDaemon("caller2", { mode: "root" });
  cleanup.push(d.stop);
  const child = spawn(process.execPath, ["-e", "const c=require('child_process').spawn('sleep',['60']);console.log(c.pid);process.on('exit',()=>c.kill());setInterval(()=>{},1e3)"], { stdio: ["ignore", "pipe", "ignore"] });
  const grandchild = Number(String((await once(child.stdout, "data"))[0]).trim());
  cleanup.push(() => { try { process.kill(grandchild); } catch { /* gone */ } child.kill(); });

  expect(await d.daemon.agentOfProcess(grandchild)).toBeUndefined();
  const outer = await barista(d.addr, identity("outer", { pid: process.pid }));
  cleanup.push(() => outer.client.close());
  expect(await d.daemon.agentOfProcess(grandchild)).toEqual({ id: outer.rec.agentId, address: outer.rec.address });
  const inner = await barista(d.addr, identity("inner", { pid: child.pid }));
  expect((await d.daemon.agentOfProcess(grandchild))?.id).toBe(inner.rec.agentId);
  inner.client.close();
  await expect.poll(async () => (await d.daemon.agentOfProcess(grandchild))?.id).toBe(outer.rec.agentId);
  // Everything descends from PID 1, so an agent that says it is PID 1 (a container's) matches nothing.
  const container = await barista(d.addr, identity("container", { pid: 1 }));
  cleanup.push(() => container.client.close());
  outer.client.close();
  await expect.poll(() => d.daemon.agentOfProcess(grandchild)).toBeUndefined();
});
