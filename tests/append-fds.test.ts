import { afterEach, describe, expect, it } from "vitest";
import { appendFileSync, mkdtempSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AppendFds } from "../packages/daemon/src/journal-append.ts";

/** Round 92: cached journal append handles must never write to a file that is no longer at the path. */
const dirs: string[] = [];
afterEach(() => { while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true }); });
const dir = () => { const d = mkdtempSync(join(tmpdir(), "cafe-fds-")); dirs.push(d); return d; };

describe("AppendFds", () => {
  it("creates missing directories and appends whole lines", () => {
    const f = join(dir(), "sessions", "2026", "t.jsonl");
    const fds = new AppendFds();
    fds.append(f, "a\n");
    const r = fds.append(f, "b\n");
    expect(readFileSync(f, "utf8")).toBe("a\nb\n");
    expect(r.stats.size).toBe(4);
    fds.closeAll();
  });

  it("terminates a torn line another writer left, but not after its own writes", () => {
    const f = join(dir(), "t.jsonl");
    writeFileSync(f, "x\n{\"torn\"");
    const fds = new AppendFds();
    expect(fds.append(f, "a\n").bytes).toBe(3);
    fds.append(f, "b\n");
    appendFileSync(f, "{\"torn2\"");
    fds.append(f, "c\n");
    expect(readFileSync(f, "utf8")).toBe("x\n{\"torn\"\na\nb\n{\"torn2\"\nc\n");
    fds.closeAll();
  });

  it("reopens when the file was deleted or atomically replaced", () => {
    const d = dir();
    const f = join(d, "t.jsonl");
    const fds = new AppendFds();
    fds.append(f, "a\n");
    unlinkSync(f);
    fds.append(f, "b\n");
    expect(readFileSync(f, "utf8")).toBe("b\n");
    writeFileSync(join(d, "staged"), "z\n");
    renameSync(join(d, "staged"), f);
    fds.append(f, "c\n");
    expect(readFileSync(f, "utf8")).toBe("z\nc\n");
    fds.closeAll();
  });

  it("keeps at most `limit` handles open", () => {
    const d = dir();
    const fds = new AppendFds(3);
    for (let i = 0; i < 10; i++) fds.append(join(d, `t${i}.jsonl`), "a\n");
    expect(fds.size).toBe(3);
    fds.append(join(d, "t0.jsonl"), "b\n");
    expect(readFileSync(join(d, "t0.jsonl"), "utf8")).toBe("a\nb\n");
    fds.closeAll();
    expect(fds.size).toBe(0);
  });
});

describe("journal append I/O gate (perf-p99 follow-up)", () => {
  it("opens an active Thread's journal once for many appends, and closes it with the Store", async () => {
    const { Store } = await import("../packages/daemon/src/store.ts");
    const home = dir();
    const store = new Store(home);
    const now = Date.now();
    const file = store.threadFile("t1", now);
    for (let i = 0; i < 50; i++) {
      store.appendEvent(file, { eventId: String(i).padStart(26, "0"), threadId: "t1", orderId: "o1", host: "h", at: now, event: { type: "order.replied", agentId: "a", text: `r${i}`, final: false } } as never);
    }
    expect(store.appendFds.opens).toBe(1);
    expect(store.readEvents(file)).toHaveLength(50);
    store.close();
    expect(store.appendFds.size).toBe(0);
  });
});
