import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, copyFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { setTimeout } from "node:timers/promises";
import { CafeClient, keepAlive } from "@cafe/protocol/client";
import { runDaemon } from "@cafe/daemon";
import { backupDatabase } from "../packages/cli/src/database-backup.ts";

// Usage: node scripts/check-collection-recovery.ts <trusted schema-12 source checkout>
const [predecessorCheckout, extra] = process.argv.slice(2);
if (!predecessorCheckout || extra) throw new Error("pass the path to a trusted, installed schema-12 source checkout");
const predecessorFile = (path: string) => pathToFileURL(resolve(predecessorCheckout, "packages/daemon/src", path)).href;
assert.equal((await import(predecessorFile("store.ts"))).SCHEMA_VERSION, 12);
const { runDaemon: predecessor }: { runDaemon: typeof runDaemon } = await import(predecessorFile("index.ts"));

process.env.CAFE_DISCOVERY = "0";
const sandbox = mkdtempSync(join(tmpdir(), "cafe-collection-check-"));
const cleanup: Array<() => void | Promise<void>> = [];
function home(name: string, root?: string, folder = name) {
  const dir = join(sandbox, folder);
  mkdirSync(dir, { mode: 0o700 });
  writeFileSync(join(dir, "config.yml"), JSON.stringify({
    host: name, port: 0, advertise: "127.0.0.1", token: "isolated-collection-fixture", mode: root ? "daemon" : "root", root, discovery: false, security: { mode: "plaintext" },
  }), { flag: "wx", mode: 0o600 });
  return dir;
}
async function until<T>(read: () => T | undefined | Promise<T | undefined>): Promise<T> {
  const deadline = Date.now() + 8_000;
  do {
    const result = await read();
    if (result !== undefined) return result;
    await setTimeout(30);
  } while (Date.now() < deadline);
  throw new Error("timed out waiting for isolated collection evidence");
}
function schema(file: string): number {
  const db = new DatabaseSync(file, { readOnly: true });
  try { return Number(db.prepare("PRAGMA user_version").get()?.user_version); }
  finally { db.close(); }
}
const local = { bind: "127.0.0.1", noSupervisor: true, log: () => {} } as const;
try {
  const ownerHome = home("candidate-root");
  let recipients: string[] = [];
  const owner = await runDaemon({ ...local, home: ownerHome, timing: { graceMs: 60 }, router: {
    name: "rules", decide: async () => ({ targets: recipients, candidates: [], mode: "multicast", reason: "fixture", router: "rules" }),
  } });
  cleanup.push(() => owner.stop());
  const addr = `127.0.0.1:${owner.server.port}`;
  const passiveHome = home("predecessor-child", addr);
  const passive = await predecessor({ ...local, home: passiveHome });
  cleanup.push(() => passive.stop());
  const childAddr = `127.0.0.1:${passive.server.port}`;
  await until(async () => (await (await fetch(`http://${childAddr}/api/health`)).json()).rootOnline === true ? true : undefined);
  for (const [name, ms] of [["fast", 10], ["slow", 280]] as const) {
    const client = new CafeClient({ daemon: addr });
    cleanup.push(() => client.close());
    client.onOrder((h) => {
      const done = keepAlive(h, 70);
      void h.ack().then(() => setTimeout(ms)).then(() => h.reply(name, true)).catch((error) => console.error(error)).finally(done);
    });
    const reg = await client.connect({ name, description: name, tags: [], scope: [], cwd: sandbox, role: "barista", mode: "headless", concurrency: 1 });
    assert.ok(reg);
    recipients.push(reg.agentId);
  }
  const ownerKey = "a".repeat(64);
  const opening = await fetch(`http://${addr}/api/orders`, {
    method: "POST", headers: { "content-type": "application/json", "x-cafe-order-owner": ownerKey },
    body: JSON.stringify({ body: "pre-upgrade fixture", to: "fast" }),
  });
  assert.equal(opening.status, 200);
  const before = await opening.json() as { threadId: string; orderId: string };
  await until(() => owner.daemon.thread(before.threadId)?.meta.status === "done" ? true : undefined);
  const backup = join(sandbox, "before-policy.db");
  assert.equal((await backupDatabase(ownerHome, backup)).schemaVersion, 12);
  const baseFeatures = owner.daemon.features.bind(owner.daemon);
  owner.daemon.features = () => [...baseFeatures(), "local-collection-v1"];
  const customer = new CafeClient({ daemon: addr });
  cleanup.push(() => customer.close());
  await customer.connect();
  const { threadId, orderId } = await customer.ask({ body: "synthetic shared request", collect: "any", collection: "local-collection-v1" });
  await until(() => owner.daemon.thread(threadId)?.meta.status === "done" ? true : undefined);
  const exact = await owner.daemon.orderResult(threadId, orderId);
  assert.deepEqual(exact?.replies.map((reply) => reply.text).sort(), ["fast", "slow"]);
  const lateParticipant = new CafeClient({ daemon: childAddr });
  cleanup.push(() => lateParticipant.close());
  lateParticipant.onOrder((h) => { void h.ack().then(() => h.reply("later turn", true)).catch((error) => console.error(error)); });
  const remote = await lateParticipant.connect({ name: "later", description: "later", tags: [], scope: [], cwd: sandbox, role: "barista", mode: "headless", concurrency: 1 });
  assert.ok(remote);
  await until(() => owner.daemon.registry.get(remote.agentId) ? true : undefined);
  const followUp = await customer.ask({ body: "a later turn makes the predecessor relevant", threadId, to: remote.address });
  await until(() => owner.daemon.thread(threadId)?.meta.status === "done" ? true : undefined);
  const mirrored = await until(async () => {
    if (passive.daemon.thread(threadId)?.meta.orderId !== followUp.orderId) return undefined;
    const result = await passive.daemon.orderResult(threadId, orderId);
    return result?.replies.length === 2 ? result : undefined;
  });
  assert.deepEqual(mirrored.replies.map((reply) => reply.text).sort(), ["fast", "slow"]);
  const applied = passive.daemon.thread(threadId);
  assert.equal(applied?.meta.orderId, followUp.orderId);
  const appliedPolicy = applied?.events.find(({ event }) => (event.type === "order.created" || event.type === "order.routed") && event.collectionPolicy?.version === "local-collection-v1");
  assert.ok(appliedPolicy);
  assert.equal(schema(join(ownerHome, "cafe.db")), 13);
  assert.equal(schema(join(passiveHome, "cafe.db")), 12);
  const restoredHome = home("candidate-root", undefined, "restored-owner");
  copyFileSync(backup, join(restoredHome, "cafe.db"));
  copyFileSync(join(ownerHome, "operator.key"), join(restoredHome, "operator.key"));
  const restored = await predecessor({ ...local, home: restoredHome });
  cleanup.push(() => restored.stop());
  assert.equal(schema(join(restoredHome, "cafe.db")), 12);
  assert.equal(restored.daemon.thread(threadId), undefined);
  const beforeResult = await restored.daemon.orderResult(before.threadId, before.orderId);
  assert.equal(beforeResult?.replies[0]?.text, "fast");
  await assert.rejects(restored.daemon.reportAsOwner(before.threadId, before.orderId, "wrong owner", { ownerKey: "b".repeat(64) }), { code: "not_owner" });
  assert.equal((await restored.daemon.reportAsOwner(before.threadId, before.orderId, "original owner verified", { ownerKey })).reported, true);
  assert.equal((await restored.daemon.orderResult(before.threadId, before.orderId))?.reports[0]?.text, "original owner verified");
  console.log(JSON.stringify({ ownerSchema: 13, passivePredecessorSchema: 12, passiveReplicatedPolicy: true, repliesAtOwner: 2, repliesAtPredecessor: 2, originalOwnerAuthenticatedAfterRestore: true, restoredPredecessorSchema: 12, laterOrderAbsentFromRestore: true }));
} finally {
  for (const close of cleanup.reverse()) await close();
  console.log(`Scratch evidence: ${sandbox}`);
}
