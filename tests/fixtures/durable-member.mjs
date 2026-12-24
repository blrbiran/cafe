#!/usr/bin/env node
// A background member for restart tests: a real client with the member's own queue file. It takes one
// Order at a time; one whose text starts with "busy" never ends. SIGTERM ends it at once, as with omp.
import { appendFileSync } from "node:fs";
import { CafeClient, keepAlive } from "@cafe/protocol/client";
import { loadAgentIdentity, managedAgentResumeStore } from "@cafe/protocol/cafe-file";

const note = (line) => appendFileSync(process.env.DURABLE_MEMBER_LOG, `${JSON.stringify({ pid: process.pid, ...line })}\n`);
process.on("SIGTERM", () => process.exit(0));
note({ start: process.argv.slice(2) });
const client = new CafeClient({ daemon: process.env.CAFE_DAEMON, token: process.env.CAFE_TOKEN, reconnect: true, resumeStore: managedAgentResumeStore() });
const queue = [];
let busy = false;
const next = async () => {
  if (busy || !queue.length) return;
  busy = true;
  const h = queue.shift();
  h.markDispatched?.();
  note({ began: h.order.body });
  if (h.order.body.startsWith("busy")) return;
  await h.reply(`did ${h.order.body}`);
  busy = false;
  void next();
};
client.onInterrupted((order) => note({ interrupted: order.body }));
client.onOrder((h) => { void h.ack(); keepAlive(h); queue.push(h); void next(); });
const { identity } = loadAgentIdentity(process.cwd());
const record = await client.connect({ ...identity, concurrency: 1, mode: "headless", agent: "pi", cwd: process.cwd(), pid: process.pid });
note({ agentId: record.agentId });
