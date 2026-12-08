import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ThreadEnvelope } from "@cafe/protocol";
import { Store } from "../packages/daemon/src/store.ts";

// #153: a legacy Thread with hundreds of persisted heartbeats must not hide its question, and a
// caller that hides them should learn how many were hidden ("N events, M heartbeats hidden").
const dirs: string[] = [];
function temp(): string {
  const d = mkdtempSync(join(tmpdir(), "cafe-hb-"));
  dirs.push(d);
  return d;
}
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

const line = (eventId: string, at: number, event: ThreadEnvelope["event"]): string =>
  JSON.stringify({ eventId, threadId: "T", orderId: "O", host: "h", at, event });

describe("hidden heartbeat count (#153)", () => {
  it("reports how many heartbeats the default page skipped", () => {
    const store = new Store(temp());
    const file = join(temp(), "thread.jsonl");
    writeFileSync(file, `${[
      line("E1", 1, { type: "order.created", order: { orderId: "O" } as never }),
      ...Array.from({ length: 5 }, (_, i) => line(`HB${i}`, 2 + i, { type: "order.heartbeat", agentId: "A" })),
      line("E2", 20, { type: "order.closed", status: "done" }),
    ].join("\n")}\n`);
    store.importJournal(file);

    const page = store.readEventsPage(file, 3, undefined, { heartbeats: false });
    expect(page.events.some((e) => e.event.type === "order.heartbeat")).toBe(false);
    expect(page.hiddenHeartbeats).toBe(5);
  });

  it("counts no hidden heartbeats when they are requested", () => {
    const store = new Store(temp());
    const file = join(temp(), "thread.jsonl");
    writeFileSync(file, `${[
      line("E1", 1, { type: "order.created", order: { orderId: "O" } as never }),
      ...Array.from({ length: 5 }, (_, i) => line(`HB${i}`, 2 + i, { type: "order.heartbeat", agentId: "A" })),
      line("E2", 20, { type: "order.closed", status: "done" }),
    ].join("\n")}\n`);
    store.importJournal(file);

    const page = store.readEventsPage(file, 20, undefined, { heartbeats: true });
    expect(page.hiddenHeartbeats).toBe(0);
  });
});