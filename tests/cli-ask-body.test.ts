import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { barista, identity, startDaemon, tempDir } from "./helpers.ts";

const bin = join(import.meta.dirname, "../packages/cli/bin/cafe.js");
const cleanup: Array<() => unknown> = [];
afterEach(async () => { while (cleanup.length) await cleanup.pop()!(); });

function run(home: string, addr: string, args: string[], input?: Buffer, keepPipeOpen = false, delayReadMs = 0) {
  return new Promise<{ status: number | null; json: Record<string, any> }>((resolve, reject) => {
    const child = spawn(process.execPath, [bin, ...args, "--json"], {
      env: { ...process.env, CAFE_HOME: home, CAFE_DAEMON: addr, CAFE_TOKEN: addr ? "t0k" : "" },
      timeout: 7000,
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => { stdout += chunk; });
    if (delayReadMs) {
      child.stdout.pause();
      setTimeout(() => child.stdout.resume(), delayReadMs).unref();
    }
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
    child.stdin.on("error", () => {}); // Early argument rejection can close a still-writing pipe.
    if (keepPipeOpen) child.stdin.write(input);
    else child.stdin.end(input);
    child.on("error", reject);
    child.on("close", (status, signal) => {
      try { resolve({ status, json: JSON.parse(stdout) }); }
      catch { reject(new Error(`CLI did not return one JSON object (${status ?? signal}, ${Buffer.byteLength(stdout)} stdout bytes): ${stdout.slice(0, 500)}\n${stderr.slice(0, 500)}`)); }
    });
  });
}

function digest(bytes: Buffer) {
  return { bodyBytes: bytes.length, bodySha256: createHash("sha256").update(bytes).digest("hex") };
}

it("keeps a file byte-for-byte in the canonical Order and returns both IDs", async () => {
  const d = await startDaemon("cli-ask-file", { mode: "root", bind: "127.0.0.1" });
  cleanup.push(d.stop);
  const agent = await barista(d.addr, identity("review"));
  cleanup.push(() => agent.client.close());
  const brief = Buffer.from("﻿审查 🙂 `literal` $HOME \"q\"\r\n\r\n  end\n");
  const file = join(d.home, "brief.md");
  writeFileSync(file, brief);
  const sent = await run(d.home, d.addr, ["ask", "--to", "review", "--body-file", file, "--async"]);
  expect(sent.status, JSON.stringify(sent.json)).toBe(0);
  expect(sent.json).toMatchObject({ threadId: expect.any(String), orderId: expect.any(String), ...digest(brief) });
  const exact = await d.daemon.orderResult(sent.json.threadId, sent.json.orderId);
  expect(Buffer.from(exact?.order?.body ?? "")).toEqual(brief);
});

it("returns a single receipt from stdin in waiting and stopped modes, not in standalone wait", async () => {
  const d = await startDaemon("cli-ask-stdin", { mode: "root", bind: "127.0.0.1" });
  cleanup.push(d.stop);
  const agent = await barista(d.addr, identity("review"), async (h) => {
    await h.ack();
    if (!h.order.body.startsWith("slow")) await h.reply("review complete");
  });
  cleanup.push(() => agent.client.close());
  const body = Buffer.from("hello stdin\n");
  const sent = await run(d.home, d.addr, ["ask", "--to", "review", "--body-file", "-"], body);
  expect(sent.status, JSON.stringify(sent.json)).toBe(0);
  expect(sent.json).toMatchObject({ threadId: expect.any(String), orderId: expect.any(String), status: "done", ...digest(body) });
  const waited = await run(d.home, d.addr, ["wait", sent.json.threadId, "--order", sent.json.orderId]);
  expect(waited.status).toBe(0);
  expect(waited.json).not.toHaveProperty("bodySha256");
  const slowBody = Buffer.from("slow ask\n");
  const stopped = await run(d.home, d.addr, ["ask", "--to", "review", "--body-file", "-", "--wait-timeout", "0.1"], slowBody);
  expect(stopped.status, JSON.stringify(stopped.json)).toBe(0);
  expect(stopped.json).toMatchObject({ threadId: expect.any(String), orderId: expect.any(String), status: "working", ...digest(slowBody) });
});

it("keeps the receipt after a waiting error that occurs after accepted argv input", async () => {
  const d = await startDaemon("cli-ask-receipt-error", { mode: "root", bind: "127.0.0.1" });
  cleanup.push(d.stop);
  const agent = await barista(d.addr, identity("review"), async (h) => { await h.ack(); });
  cleanup.push(() => agent.client.close());
  const result = await run(d.home, d.addr, ["ask", "--to", "review", "--timeout", "0.2", "plain", "argv"]);
  expect(result.status).toBe(1);
  expect(result.json).toMatchObject({ error: "failed", threadId: expect.any(String), orderId: expect.any(String), ...digest(Buffer.from("plain argv")) });
});

it("flushes the complete receipt and error to a slow stdout pipe", async () => {
  const d = await startDaemon("cli-ask-pipe", { mode: "root", bind: "127.0.0.1" });
  cleanup.push(d.stop);
  const question = "Which branch? " + "x".repeat(700_000) + " end-of-question";
  const worker = await barista(d.addr, identity("review"), async (h) => {
    await h.ack();
    await worker.client.ask({ body: question, escalate: true, parentOrderId: h.order.orderId, parentThreadId: h.order.threadId });
  });
  cleanup.push(() => worker.client.close());
  const result = await run(d.home, d.addr, ["ask", "--to", "review", "--timeout", "0.8", "parent question"], undefined, false, 2000);
  expect(result.status).toBe(1);
  expect(result.json).toMatchObject({ error: "failed", threadId: expect.any(String), orderId: expect.any(String), ...digest(Buffer.from("parent question")) });
  expect(result.json.message).toContain("end-of-question");
});

it.skipIf(process.platform === "win32")("rejects an oversized argv body before trying to upload an attachment", async () => {
  const d = await startDaemon("cli-ask-large-argv", { mode: "root", bind: "127.0.0.1" });
  cleanup.push(d.stop);
  const word = "\x01".repeat(90_000);
  const result = await run(d.home, d.addr, ["ask", "--attach", join(d.home, "missing-attachment"), "--", word, word]);
  expect(result).toMatchObject({ status: 1, json: { error: "body_too_large" } });
});

it("retains a persisted routing failure receipt but still exits nonzero", async () => {
  const d = await startDaemon("cli-ask-failed-route", { mode: "root", bind: "127.0.0.1" });
  cleanup.push(d.stop);
  const result = await run(d.home, d.addr, ["ask", "--async", "unroutable"]);
  expect(result.status).toBe(1);
  expect(result.json).toMatchObject({ error: expect.any(String), threadId: expect.any(String), orderId: expect.any(String), ...digest(Buffer.from("unroutable")) });
  expect((await d.daemon.orderResult(result.json.threadId, result.json.orderId))?.order?.body).toBe("unroutable");
});

it("rejects invalid inputs before initializing the Cafe Home", async () => {
  const home = tempDir(cleanup);
  const empty = join(home, "empty");
  const invalid = join(home, "invalid");
  const escaped = join(home, "escaped");
  writeFileSync(empty, "");
  writeFileSync(invalid, Buffer.from([0xc3, 0x28]));
  writeFileSync(escaped, "\x00".repeat(180_000));
  const cases: Array<[string[], number, string]> = [
    [["ask"], 1, "missingArgument"],
    [["ask", "--body-file", empty, ""], 2, "conflictingArgument"],
    [["ask", "--origin", "invalid"], 1, "missingArgument"],
    [["ask", "--origin", "invalid", "--body-file", empty, "text"], 2, "conflictingArgument"],
    [["ask", "--body-file", empty], 1, "empty_body"],
    [["ask", "--body-file", join(home, "missing")], 1, "body_read_failed"],
    [["ask", "--body-file", invalid], 1, "invalid_body_encoding"],
    [["ask", "--body-file", escaped], 1, "body_too_large"],
  ];
  if (process.platform !== "win32") {
    const fifo = join(home, "no-writer");
    execFileSync("mkfifo", [fifo]);
    cases.push([["ask", "--body-file", fifo], 1, "body_read_failed"]);
  }
  for (const [args, status, error] of cases) {
    expect(await run(home, "", args), args.join(" ")).toMatchObject({ status, json: { error } });
  }
  expect(existsSync(join(home, "config.yml"))).toBe(false);
});

it("stops reading at the limit without needing stdin EOF", async () => {
  const home = tempDir(cleanup);
  const result = await run(home, "", ["ask", "--body-file", "-"], Buffer.alloc(1024 * 1024 + 1, 0x61), true);
  expect(result).toMatchObject({ status: 1, json: { error: "body_too_large" } });
  expect(existsSync(join(home, "config.yml"))).toBe(false);
});
