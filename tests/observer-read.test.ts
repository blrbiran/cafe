import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { TeamSpec, type ThreadMeta } from "@cafe/protocol";
import { CafeClient } from "@cafe/protocol/client";
import { teamResumeStore } from "../packages/pi-extension/src/cafe.ts";
import { barista, customer, identity, startDaemon, untilClosed } from "./helpers.ts";

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => { while (cleanup.length) await cleanup.pop()!(); });

// v4-26 rev.3: a roster observer reads the Threads of its roster channels itself; identity fields
// are client-supplied, so only a loopback connection plus the authoritative roster authorize.
it("a roster observer reads its channel's Threads; everyone else gets the same not_found", async () => {
  const cafeHome = mkdtempSync(join(tmpdir(), "cafe-obsread-"));
  const saved = process.env.CAFE_HOME;
  process.env.CAFE_HOME = cafeHome;
  cleanup.push(() => { process.env.CAFE_HOME = saved; rmSync(cafeHome, { recursive: true, force: true }); });
  const d = await startDaemon("obs", { mode: "root" });
  cleanup.push(d.stop);
  d.daemon.publishRoster(d.home, TeamSpec.parse({ name: "lab", channel: "lab", members: [
    { name: "orch", duty: "orchestrator" }, { name: "mon", duty: "monitor", observer: true }, { name: "dev", duty: "developer" },
  ] }));
  const member = async (name: string, extra: Record<string, unknown> = {}) => {
    const me = identity(name, { team: "lab", teamChannel: "lab", member: name, channels: ["lab"], ...extra });
    const c = new CafeClient({ daemon: d.addr, resumeStore: teamResumeStore(me) });
    cleanup.push(() => c.close());
    await c.connect(me);
    return c;
  };
  const orch = await member("orch", { duty: "orchestrator" });
  const declines = new Map<string, { unavailable?: boolean; started?: boolean }>([
    ["not started", { unavailable: true, started: false }],
    ["did start", { unavailable: true, started: true }],
    ["not known", { unavailable: true }],
    ["not my topic", {}],
  ]);
  orch.onOrder((h) => void h.ack().then(() => declines.has(h.order.body)
    ? h.decline(h.order.body, declines.get(h.order.body))
    : h.reply("the full answer ".repeat(80), true)).catch(() => {}));
  const outsider = await barista(d.addr, identity("other", { channels: ["elsewhere"] }));
  cleanup.push(() => outsider.client.close());
  const c = await customer(d.addr);
  cleanup.push(() => c.close());
  const inLab = await c.ask({ body: "fix the parser in lab", channel: "lab", to: "orch" });
  await untilClosed(c, inLab.threadId, inLab.orderId);
  const elsewhere = await c.ask({ body: "secret elsewhere", channel: "elsewhere", to: "other" });
  await untilClosed(c, elsewhere.threadId, elsewhere.orderId);
  const inDefault = await c.ask({ body: "default channel", to: "other" });
  await untilClosed(c, inDefault.threadId, inDefault.orderId);

  const mon = await member("mon", { duty: "monitor", observer: true });
  const later = [];
  for (const [reason, opts] of declines) {
    const created = await c.ask({ threadId: inLab.threadId, body: reason });
    await untilClosed(c, created.threadId, created.orderId);
    later.push({ created, reason, opts });
  }
  const read = vi.spyOn(d.daemon.store, "readOrderEvents");
  try {
    const r = await mon.observerRead(inLab.threadId, inLab.orderId);
    expect(r).toMatchObject({ threadId: inLab.threadId, orderId: inLab.orderId, body: "fix the parser in lab", status: "done", declines: [] });
    expect(r.replies[0]!.text).toBe("the full answer ".repeat(80));
    expect(read.mock.calls.filter(([, id]) => id === inLab.orderId)).toHaveLength(1);
    for (const { created, reason, opts } of later) {
      const updated = await mon.observerRead(inLab.threadId, created.orderId);
      expect(updated).toMatchObject({ orderId: created.orderId, status: "failed", replies: [], reports: [] });
      expect(updated.declines).toHaveLength(1);
      const { agentId: _agentId, address: _address, ...record } = updated.declines[0]!;
      expect(record).toEqual({ reason, ...opts });
      expect(read.mock.calls.filter(([, id]) => id === created.orderId)).toHaveLength(1);
    }
  } finally {
    read.mockRestore();
  }
  const { created: last, reason } = later.at(-1)!;
  const latest = d.daemon.store.getThread(last.threadId)!;
  const otherFile = join(cafeHome, "different-result.journal");
  writeFileSync(otherFile, readFileSync(latest.file, "utf8").replace(`"reason":"${reason}"`, '"reason":"not from the authorized journal"'), { flag: "wx" });
  // Control a post-authorize result-path change without changing either the roster or its journal.
  const taskMeta = vi.spyOn(d.daemon as unknown as { taskOrderMeta: (t: string, o: string) => ThreadMeta | undefined }, "taskOrderMeta");
  taskMeta.mockReturnValueOnce({ ...latest, file: otherFile });
  const readFiles = vi.spyOn(d.daemon.store, "readOrderEvents");
  try {
    await expect(mon.observerRead(last.threadId, last.orderId)).rejects.toThrow(/no Thread you can read here/);
    expect(readFiles.mock.calls.filter(([, id]) => id === last.orderId)).toEqual([]);
  } finally {
    taskMeta.mockRestore();
    readFiles.mockRestore();
  }
  const http = await fetch(`http://${d.addr}/api/threads/${last.threadId}/result?orderId=${last.orderId}`);
  expect(http.status).toBe(200);
  expect(await http.json()).not.toHaveProperty("declines");

  const hidden = /no Thread you can read here/;
  await expect(mon.observerRead(elsewhere.threadId)).rejects.toThrow(hidden);
  // The roster entry does not list `default`: a default-channel Thread is not this observer's.
  await expect(mon.observerRead(inDefault.threadId)).rejects.toThrow(hidden);
  await expect(mon.observerRead("01NOSUCHTHREAD0000000000000")).rejects.toThrow(hidden);
  // A roster member that is not an observer, claiming to be one, gets nothing.
  const dev = await member("dev", { duty: "developer", observer: true });
  await expect(dev.observerRead(inLab.threadId)).rejects.toThrow(hidden);
  // A self-declared observer the roster does not know gets nothing either.
  const fake = await member("ghost", { observer: true });
  await expect(fake.observerRead(inLab.threadId)).rejects.toThrow(hidden);
  // The asker-only rule of order/result is unchanged for an observer.
  await expect(mon.orderResult(inLab.threadId, inLab.orderId)).rejects.toThrow(/no matching Order this agent asked/);
});
