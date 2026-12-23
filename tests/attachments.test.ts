import { describe, expect, it } from "vitest";
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { FAST, SHORT, barista, customer, identity, startDaemon, untilClosed, waitFor, useCleanup, tempDir } from "./helpers.ts";
import { rootChild } from "./harness/pair.ts";
import { runCafe } from "./cli-runner.ts";
import { STAGED_KEEP_MS } from "../packages/daemon/src/artifacts.ts";

const cleanup = useCleanup();

function cli(home: string, addr: string, ...args: string[]): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return runCafe(args, { home, addr });
}

async function upload(addr: string, name: string, body: string, mime = "text/plain") {
  const res = await fetch(`http://${addr}/api/artifacts?name=${encodeURIComponent(name)}&mime=${encodeURIComponent(mime)}`, { method: "POST", body });
  const text = await res.text();
  expect(res.status, text).toBe(200);
  return JSON.parse(text) as {
    attachment: { id: string; name: string; mime: string; size: number; sha256: string; host?: string };
  };
}

describe("attachments", () => {
  it("lets a Barista reply with an attachment", async () => {
    const d = await startDaemon("pc1");
    cleanup.push(d.stop);
    const b = await barista(d.addr, identity("helper"), async (h) => {
      await h.ack();
      const up = await upload(d.addr, "answer.txt", "see the log", "text/plain");
      await h.reply("here it is", true, [up.attachment]);
    });
    cleanup.push(() => b.client.close());
    const c = await customer(d.addr);
    cleanup.push(() => c.close());

    const res = await c.ask({ body: "hi" });
    const events = await untilClosed(c, res.threadId, res.orderId);
    const reply = events.find((e) => e.event.type === "order.replied")!.event as {
      attachments?: Array<{ id: string; name: string; host?: string }>;
    };
    expect(reply.attachments).toMatchObject([{ name: "answer.txt", host: "pc1" }]);

    const got = await fetch(`http://${d.addr}/api/artifacts/${reply.attachments![0]!.id}`);
    expect(got.status).toBe(200);
    expect(await got.text()).toBe("see the log");
  });

  it("proxies a reply attachment from the Barista's host", async () => {
    const { root, child, close } = await rootChild({ childHost: "pc1" });
    cleanup.push(close);
    await waitFor(() => child.daemon.rootOnline);
    await waitFor(() => root.daemon.daemons().some((x) => x.host === "pc1" && x.online));

    await barista(child.addr, identity("helper", { description: "diagnoses things" }), async (h) => {
      await h.ack();
      const up = await upload(child.addr, "diag.txt", "diagnosis from pc1", "text/plain");
      await h.reply("see the file", true, [up.attachment]);
    });
    await waitFor(() => root.daemon.registry.all().some((a) => a.name === "helper" && a.status !== "offline"));

    const c = await customer(root.addr);
    cleanup.push(() => c.close());
    const res = await c.ask({ body: "diagnose the widget" });
    const events = await untilClosed(c, res.threadId, res.orderId);
    const reply = events.find((e) => e.event.type === "order.replied")!.event as {
      attachments?: Array<{ id: string; name: string; host?: string }>;
    };
    expect(reply.attachments).toMatchObject([{ name: "diag.txt", host: "pc1" }]);

    // The Customer's daemon (the Root) does not hold the blob: it proxies pc1.
    const got = await fetch(`http://${root.addr}/api/artifacts/${reply.attachments![0]!.id}`);
    expect(got.status).toBe(200);
    expect(await got.text()).toBe("diagnosis from pc1");

    // Pull-later: the Customer's daemon copies the blob in the background, so the
    // download keeps working after the Barista's host goes offline.
    await root.daemon.artifacts.sweep();
    expect(root.daemon.artifacts.read(reply.attachments![0]!.id)).toBeTruthy();
    await child.stop();
    const local = await fetch(`http://${root.addr}/api/artifacts/${reply.attachments![0]!.id}`);
    expect(local.status).toBe(200);
    expect(await local.text()).toBe("diagnosis from pc1");
  });

  it("cleans staged uploads that never became part of an Order", async () => {
    const d = await startDaemon("pc1");
    cleanup.push(d.stop);
    const up = await upload(d.addr, "orphan.txt", "never attached");
    const stored = d.daemon.store.artifacts.get(up.attachment.id)!;
    expect(stored.threadId).toBeUndefined();
    // Age it past the cleanup window.
    d.daemon.store.artifacts.put({ ...stored, createdAt: Date.now() - 48 * 3600_000 });
    const freed = d.daemon.artifacts.cleanStaged();
    expect(freed).toBeGreaterThan(0);
    expect(d.daemon.store.artifacts.get(up.attachment.id)).toBeUndefined();
    const got = await fetch(`http://${d.addr}/api/artifacts/${up.attachment.id}`);
    expect(got.status).toBe(404);
  });

  it("#516: reports an upload no Order took, and collects it with its row once it is old; a refused send uploads nothing", async () => {
    const d = await startDaemon("pc1", { mode: "root", config: { attachments: { maxCount: 1 } } });
    cleanup.push(d.stop);
    const up = await upload(d.addr, "refused.txt", "never sent");
    expect(d.daemon.artifacts.orphans()).toMatchObject({ files: [], waiting: { files: 1, bytes: 10 } });
    expect(d.daemon.artifacts.collectOrphans()).toEqual({ removed: 0, bytes: 0 });
    const stored = d.daemon.store.artifacts.get(up.attachment.id)!;
    d.daemon.store.artifacts.put({ ...stored, createdAt: Date.now() - STAGED_KEEP_MS - 1000 });
    expect(d.daemon.artifacts.orphans()).toMatchObject({ files: [expect.stringContaining("refused.txt")], bytes: 10, waiting: { files: 0 } });
    expect(d.daemon.artifacts.collectOrphans()).toEqual({ removed: 1, bytes: 10 });
    expect(d.daemon.store.artifacts.all()).toEqual([]);

    const asked = await d.daemon.createOrder({ kind: "order", body: "question" });
    const file = join(d.home, "a.txt");
    writeFileSync(file, "x");
    const run = async (...args: string[]) => JSON.parse((await cli(d.home, d.addr, ...args, "--attach", file, "--attach", file, "--json")).stdout);
    for (const out of await Promise.all([run("ask", "hi"), run("reply", asked.threadId, "hi", "--agent", "x#1@pc1")])) expect(out).toMatchObject({ error: "too_many_attachments" });
    expect(d.daemon.store.artifacts.all()).toEqual([]);
  });

  it("reports and collects orphan blobs, and drops a dead staged row whose blob is gone (#186)", async () => {
    const d = await startDaemon("pc1");
    cleanup.push(d.stop);
    // A blob with no row at all (a deleted Thread / restored backup) is an orphan.
    const orphanPath = join(realpathSync(d.home), "artifacts", "_staging", "NO-ROW-orphan.bin");
    mkdirSync(dirname(orphanPath), { recursive: true });
    writeFileSync(orphanPath, "stray bytes");
    // An upload that is still arriving looks the same, so a young one is left alone (#516).
    expect(d.daemon.artifacts.orphans()).toMatchObject({ files: [], waiting: { files: 1, bytes: 11 } });
    utimesSync(orphanPath, 0, 0);
    const report = d.daemon.artifacts.orphans();
    expect(report.files).toContain(orphanPath);
    // Reporting never deletes.
    expect(existsSync(orphanPath)).toBe(true);
    const collected = d.daemon.artifacts.collectOrphans();
    expect(collected.removed).toBeGreaterThanOrEqual(1);
    expect(existsSync(orphanPath)).toBe(false);
    expect(d.daemon.artifacts.orphans().files).not.toContain(orphanPath);

    // A staged row whose blob was already removed must be dropped, not left as a phantom "record but no file".
    const up = await upload(d.addr, "gone.txt", "x");
    rmSync(d.daemon.artifacts.path({ id: up.attachment.id, name: "gone.txt" }));
    const stored = d.daemon.store.artifacts.get(up.attachment.id)!;
    d.daemon.store.artifacts.put({ ...stored, createdAt: Date.now() - 48 * 3600_000 });
    d.daemon.artifacts.cleanStaged();
    expect(d.daemon.store.artifacts.get(up.attachment.id)).toBeUndefined();
  });

  // #186 (remaining): gc left the emptied `artifacts/<threadId>/` directories behind, and doctor's
  // advice for "a record but no file" was to download it — which cannot work, the file is gone.
  it("removes emptied Thread directories on gc and gives runnable advice for a missing file (#186)", async () => {
    const d = await startDaemon("pc1");
    cleanup.push(d.stop);
    const strayDir = join(d.home, "artifacts", "01DEADTHREAD");
    mkdirSync(strayDir, { recursive: true });
    writeFileSync(join(strayDir, "NO-ROW-stray.bin"), "bytes");
    d.daemon.artifacts.collectOrphans();
    expect(existsSync(strayDir)).toBe(false);

    const up = await upload(d.addr, "kept.txt", "x");
    const stored = d.daemon.store.artifacts.get(up.attachment.id)!;
    d.daemon.store.artifacts.put({ ...stored, threadId: "01LOSTFILETHREAD" });
    const check = d.daemon.doctor().checks.find((c) => c.name === "artifacts");
    expect(check?.detail).toContain("01LOSTFILETHREAD");
    expect(check?.next).not.toContain("--download");
    expect(check?.next).toContain("cafe delete 01LOSTFILETHREAD");
  });

  it("hands a locally uploaded file to the Barista and serves it back", async () => {
    const d = await startDaemon("pc1");
    cleanup.push(d.stop);
    let received: { path?: string; name?: string } | undefined;
    await barista(d.addr, identity("helper", { description: "reads files" }), async (h) => {
      await h.ack();
      received = h.attachments?.[0];
      await h.reply("read it");
    });

    const up = await upload(d.addr, "serial.log", "hello attachment");
    expect(up.attachment).toMatchObject({ name: "serial.log", mime: "text/plain", size: 16, host: "pc1" });
    expect(up.attachment.sha256).toMatch(/^[0-9a-f]{64}$/);

    const c = await customer(d.addr);
    const res = await c.ask({ body: "what does the log say?", attachments: [up.attachment] });
    await untilClosed(c, res.threadId, res.orderId);

    expect(received?.name).toBe("serial.log");
    expect(received?.path).toBeTruthy();
    expect(readFileSync(received!.path!, "utf8")).toBe("hello attachment");

    const got = await fetch(`http://${d.addr}/api/artifacts/${up.attachment.id}`);
    expect(got.status).toBe(200);
    expect(got.headers.get("content-disposition")).toContain("attachment");
    expect(got.headers.get("x-content-type-options")).toBe("nosniff");
    expect(await got.text()).toBe("hello attachment");
  });

  it("pulls an attachment from the origin host before the remote Barista starts", async () => {
    const { root, child, close } = await rootChild({ childHost: "pc1" });
    cleanup.push(close);
    await waitFor(() => child.daemon.rootOnline);
    await waitFor(() => root.daemon.daemons().some((x) => x.host === "pc1" && x.online));

    let received: { path?: string; name?: string } | undefined;
    await barista(child.addr, identity("helper", { description: "reads files" }), async (h) => {
      await h.ack();
      received = h.attachments?.[0];
      await h.reply("got it");
    });
    await waitFor(() => root.daemon.registry.all().some((a) => a.name === "helper" && a.status !== "offline"));

    const up = await upload(root.addr, "capture.pcap", "remote bytes");
    const c = await customer(root.addr);
    const res = await c.ask({ body: "inspect the capture", attachments: [up.attachment] });
    await untilClosed(c, res.threadId, res.orderId);

    expect(received?.name).toBe("capture.pcap");
    expect(readFileSync(received!.path!, "utf8")).toBe("remote bytes");

    // The child's Web/CLI asks its own daemon; the daemon proxies the origin.
    const got = await fetch(`http://${child.addr}/api/artifacts/${up.attachment.id}`);
    expect(got.status).toBe(200);
    expect(await got.text()).toBe("remote bytes");
  });

  it("the owner's ack lease waits for the target Host to pull the attachment (#319)", async () => {
    // The Root arms its ack lease when it relays the Order; pc1 must first download the blob from
    // the Root and only then hands the Order to its Barista. A pull slower than the bare ack lease
    // used to fail the Order with "no ack" while the Barista had not even received it yet.
    // Tests the ack lease: a short one, so a pull three leases long is quick.
    const { root, child, close } = await rootChild({ childHost: "pc1", timing: { ...FAST, ackTimeoutMs: SHORT.ackTimeoutMs } });
    cleanup.push(close);
    await waitFor(() => child.daemon.rootOnline);
    await waitFor(() => root.daemon.daemons().some((x) => x.host === "pc1" && x.online));

    const artifacts = child.daemon.artifacts;
    const pullAll = artifacts.pullAll.bind(artifacts);
    artifacts.pullAll = async (order) => {
      await new Promise((r) => setTimeout(r, SHORT.ackTimeoutMs * 3));
      await pullAll(order);
    };

    let received: { path?: string; name?: string } | undefined;
    await barista(child.addr, identity("helper", { description: "reads files" }), async (h) => {
      await h.ack();
      received = h.attachments?.[0];
      await h.reply("got it");
    });
    await waitFor(() => root.daemon.registry.all().some((a) => a.name === "helper" && a.status !== "offline"));

    const up = await upload(root.addr, "slow.pcap", "slow bytes");
    const c = await customer(root.addr);
    const res = await c.ask({ body: "inspect the capture", attachments: [up.attachment] });
    const events = await untilClosed(c, res.threadId, res.orderId);

    expect(events.find((e) => e.event.type === "order.failed")).toBeUndefined();
    expect(events.at(-1)!.event).toMatchObject({ type: "order.closed", status: "done" });
    expect(received?.name).toBe("slow.pcap");
    expect(readFileSync(received!.path!, "utf8")).toBe("slow bytes");
  });

  it("a follow-up's attachments are added to the Thread's list (the card counts them all)", async () => {
    const d = await startDaemon("pc1");
    cleanup.push(d.stop);
    await barista(d.addr, identity("helper", { description: "reads files" }), async (h) => {
      await h.ack();
      await h.reply("read it");
    });
    const c = await customer(d.addr);
    const one = (await upload(d.addr, "one.log", "1")).attachment;
    const a = await c.ask({ body: "look at this", attachments: [one] });
    await untilClosed(c, a.threadId, a.orderId);
    const two = (await upload(d.addr, "two.png", "2")).attachment;
    const f = await c.ask({ body: "and this", threadId: a.threadId, attachments: [two, one] });
    await untilClosed(c, f.threadId, f.orderId);
    const meta = d.daemon.thread(a.threadId)!.meta;
    expect(meta.attachments?.map((x) => x.name)).toEqual(["one.log", "two.png"]);
    // The title is still the first question.
    expect(meta.summary).toBe("look at this");
  });

  it("rejects too many CLI attachments before staging any of them", async () => {
    const d = await startDaemon("attach-preflight", { config: { attachments: { maxCount: 1 } } });
    cleanup.push(d.stop);
    const file = join(d.home, "example.txt");
    writeFileSync(file, "example");
    const result = await cli(d.home, d.addr, "ask", "test", "--async", "--attach", file, "--attach", file, "--json");
    expect(result.status).toBe(1);
    expect(JSON.parse(result.stdout)).toMatchObject({ error: "too_many_attachments" });
    expect(d.daemon.store.artifacts.all()).toEqual([]);
    expect(existsSync(join(d.home, "artifacts", "_staging"))).toBe(false);
  });

  it("checks a manifest against the Thread's existing stored bytes", async () => {
    const d = await startDaemon("attach-thread-total", { config: { attachments: { maxMb: 1, threadMaxMb: 1 } } });
    cleanup.push(d.stop);
    d.daemon.store.artifacts.put({ id: "existing", threadId: "T1", host: d.daemon.host, name: "old.txt", mime: "text/plain", size: 900 * 1024, sha256: "x", createdAt: Date.now() });
    expect(() => d.daemon.artifacts.checkSizes([124 * 1024, 1], "T1")).toThrow(expect.objectContaining({ code: "attachment_too_large" }));
    expect(() => d.daemon.artifacts.checkSizes([124 * 1024], "T1")).not.toThrow();
    expect(() => d.daemon.artifacts.checkSizes([125 * 1024], "T1")).toThrow(expect.objectContaining({ code: "attachment_too_large" }));
  });

  it("rejects an upload over the per-file limit without creating a staged row", async () => {
    const d = await startDaemon("attach-large-upload", { config: { attachments: { maxMb: 1 } } });
    cleanup.push(d.stop);
    const response = await fetch(`http://${d.addr}/api/artifacts?name=large.bin`, { method: "POST", body: Buffer.alloc(1024 * 1024 + 10, 1) });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: "attachment_too_large" });
    expect(d.daemon.store.artifacts.all()).toEqual([]);
  });

  it("rejects an empty upload and a path-traversal name", async () => {
    const d = await startDaemon("pc1");
    cleanup.push(d.stop);
    const empty = await fetch(`http://${d.addr}/api/artifacts?name=empty.txt`, { method: "POST", body: "" });
    expect(empty.status).toBe(400);
    const traversal = await fetch(`http://${d.addr}/api/artifacts?name=${encodeURIComponent("../escape.txt")}`, { method: "POST", body: "x" });
    expect(traversal.status).toBe(400);
  });

  it("cafe ask --attach uploads before the Order and thread --download fetches it", async () => {
    const d = await startDaemon("pc1");
    cleanup.push(d.stop);
    let received: { id?: string; path?: string; name?: string } | undefined;
    await barista(d.addr, identity("helper", { description: "reads files" }), async (h) => {
      await h.ack();
      received = h.attachments?.[0];
      await h.reply("ok");
    });
    const dir = tempDir(cleanup, "cafe-cli-attach-");
    const file = join(dir, "serial.log");
    writeFileSync(file, "cli attachment");

    const asked = await cli(d.home, d.addr, "ask", "--attach", file, "read it");
    expect(asked.status, asked.stderr).toBe(0);
    expect(received?.name).toBe("serial.log");
    expect(readFileSync(received!.path!, "utf8")).toBe("cli attachment");
    const threadId = /thread (\w+)/.exec(asked.stdout)?.[1];
    expect(threadId).toBeTruthy();

    const outDir = join(dir, "out");
    const got = await cli(d.home, d.addr, "thread", threadId!, "--download", received!.id!, "--out", outDir);
    expect(got.status, got.stderr).toBe(0);
    expect(readFileSync(join(outDir, "serial.log"), "utf8")).toBe("cli attachment");
    // Round 160: a download creates a file and never replaces one (an agent sandbox allows it by prefix).
    writeFileSync(join(outDir, "serial.log"), "mine");
    const again = await cli(d.home, d.addr, "thread", threadId!, "--download", received!.id!, "--out", outDir);
    expect(again.status).toBe(1);
    expect(again.stderr).toContain(`file exists: ${join(outDir, "serial.log")}`);
    expect(readFileSync(join(outDir, "serial.log"), "utf8")).toBe("mine");
  });
});
describe("pendingPulls give up (#186)", () => {
  it("stops retrying a pull from an unreachable host after a bounded number of attempts", async () => {
    const d = await startDaemon("pull-giveup", { mode: "root" });
    try {
      // A foreign-host attachment that can never be downloaded.
      const artifacts = d.daemon.artifacts as any;
      artifacts.enqueue({ id: "A1", name: "x", mime: "text/plain", size: 1, host: "ghost", sha256: "0" }, "T1");
      expect(artifacts.pendingPulls.size).toBe(1);
      // Force a give-up without waiting 2 h: set attempts just under the cap, then sweep once.
      const entry = [...artifacts.pendingPulls.values()][0];
      entry.attempts = 239;
      await artifacts.sweep();
      expect(artifacts.pendingPulls.size).toBe(0);
    } finally {
      await d.stop();
    }
  });
});

// Round 90 (#319 v7 B5): the generic `GET /api/artifacts/:id` route used to capture "orphans"
// as an attachment id, so `cafe artifacts report` and `gc` (no --yes) 404'd. The routes must
// resolve to the orphan report, over HTTP, not only through the in-process API.
describe("orphan report route (#319 v7 B5)", () => {
  it("serves the orphan report over GET and the delete over DELETE", async () => {
    const d = await startDaemon("pc1", { mode: "root" });
    cleanup.push(d.stop);
    const get = await fetch(`http://${d.addr}/api/artifacts/orphans`);
    expect(get.status).toBe(200);
    const report = (await get.json()) as { dir: string; files: string[]; bytes: number };
    expect(Array.isArray(report.files)).toBe(true);
    const del = await fetch(`http://${d.addr}/api/artifacts/orphans`, { method: "DELETE" });
    expect(del.status).toBe(200);
    expect(await del.json()).toMatchObject({ removed: expect.any(Number), bytes: expect.any(Number) });
  });
});
