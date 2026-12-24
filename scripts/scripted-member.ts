/**
 * The agent of `scripts/check-machines.ts`: no model, and a durable queue like a background member's.
 *   "later …"  waits in the queue until "go"
 *   "go"       is answered, then what waits is done, oldest first
 *   else       is answered at once
 * An answer is JSON: what it was asked, the files it could read, and what it was told of the past.
 */
import { managedAgentResumeStore } from "@cafe/protocol/cafe-file";
import { CafeClient, keepAlive, type OrderHandle } from "@cafe/protocol/client";

const [daemon, stateFile] = process.argv.slice(2) as [string, string];
const client = new CafeClient({ daemon, reconnect: true, resumeStore: managedAgentResumeStore(stateFile) });
const waiting = new Map<string, { h: OrderHandle; stop: () => void }>();
const drop = (orderId: string) => { waiting.get(orderId)?.stop(); waiting.delete(orderId); };

async function answer(h: OrderHandle): Promise<void> {
  const files: Record<string, string> = {};
  for (const a of h.order.attachments ?? []) {
    const res = await fetch(`http://${daemon}/api/artifacts/${a.id}`);
    files[a.name] = res.ok ? await res.text() : `HTTP ${res.status}`;
  }
  await h.reply(JSON.stringify({ did: h.order.body, files, past: h.order.history.map((e) => e.text) }));
}

async function serve(h: OrderHandle): Promise<void> {
  await h.ack();
  h.markDispatched?.();
  if (h.held || h.order.body.startsWith("later ")) {
    waiting.set(h.order.orderId, { h, stop: keepAlive(h) });
    if (!h.held) await h.hold("Queued until I am told to go.");
    return;
  }
  await answer(h);
  if (h.order.body !== "go") return;
  for (const [orderId, entry] of [...waiting]) {
    await entry.h.resume("Starting on this now.");
    await answer(entry.h);
    drop(orderId);
  }
}

client.onCancel(({ orderId }) => drop(orderId));
client.onOrder((h) => void serve(h).catch((error: unknown) => console.error(error)));
await client.connect({ name: "far", description: "scripted member of the two-machine check", tags: [], scope: [], concurrency: 1, role: "barista", mode: "headless", cwd: process.cwd() });
console.log("connected");
