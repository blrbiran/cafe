import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { PROTOCOL_VERSION } from "@cafe/protocol/version";
import { barista, identity, startDaemon, tempDir } from "./helpers.ts";

const bin = join(import.meta.dirname, "../packages/cli/bin/cafe.js");
const cleanup: Array<() => unknown> = [];
afterEach(async () => { while (cleanup.length) await cleanup.pop()!(); });

function run(home: string, addr: string, args: string[], input?: Buffer, keepPipeOpen = false, backpressure = false) {
  return new Promise<{ status: number | null; json: Record<string, any> }>((resolve, reject) => {
    const child = spawn(process.execPath, [bin, "--json", ...args], {
      env: { ...process.env, CAFE_HOME: home, CAFE_DAEMON: addr, CAFE_TOKEN: addr ? "t0k" : "" },
      timeout: 7000,
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => { stdout += chunk; });
    if (backpressure) {
      child.stdout.pause();
      // Wait for the error write to start, not a fixed interval since process spawn.
      child.stdout.once("readable", () => { setTimeout(() => child.stdout.resume(), 150).unref(); });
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

it.each([
  [["ask", "--timeout", "2147484", "--body-file", "missing.txt"], "--timeout"],
  [["ask", "--timeout", "-1", "--body-file", "missing.txt"], "--timeout"],
  [["ask", "--timeout", " ", "--body-file", "missing.txt"], "--timeout"],
  [["ask", "--timeout", "0.0001", "--body-file", "missing.txt"], "--timeout"],
  [["ask", "--deadline", "1.5", "--body-file", "missing.txt"], "--deadline"],
  [["wait", "T1", "--report-wait", "nan"], "--report-wait"],
  [["channel", "threads", "fixture", "--after", "9007199254740990.5"], "--after"],
  [["channel", "threads", "fixture", "--after", "nan"], "--after"],
  [["daemon", "drain", "--timeout", "-1"], "--timeout"],
] as Array<[string[], string]>)("rejects invalid numeric options before doing IO (%j)", async (args, flag) => {
  const d = await waitFixture({});
  const result = await run(d.home, d.addr, args);
  expect(result.status).not.toBe(0);
  expect(result.json).toMatchObject({ error: "invalidArgument", message: expect.stringContaining(flag) });
  expect(d.requests).toEqual([]);
});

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

/** Fake only the transport boundary: real CLI fetch, abort, signal and pipe/process lifecycle. */
async function waitFixture(opts: { holdDetail?: boolean; question?: string }) {
  const home = tempDir(cleanup);
  const requests: string[] = [];
  const server = createServer((req, res) => {
    requests.push(req.url!);
    req.resume();
    const send = (data: unknown) => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(data));
    if (req.url === "/api/health") return send({ ok: true, protocolVersion: PROTOCOL_VERSION });
    if (req.url === "/api/orders") return send({ threadId: "T1", orderId: "O1" });
    if (req.url === "/api/agents") return send([]);
    if (req.url === "/api/threads/T1") return opts.holdDetail ? undefined : send({ meta: { orderId: "O1" } });
    if (req.url === "/api/threads?parent=T1" && opts.question !== undefined) return send([{
      threadId: "C1", orderId: "Q1", parentThreadId: "T1", parentOrderId: "O1", turns: 1,
      from: { address: "review@fixture" }, clarification: { question: opts.question },
    }]);
    if (req.url?.startsWith("/api/threads/T1/stream?")) {
      res.writeHead(200, { "content-type": "text/event-stream" }).flushHeaders();
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanup.push(() => new Promise<void>((resolve) => { server.close(() => resolve()); server.closeAllConnections(); }));
  return { home, addr: `127.0.0.1:${(server.address() as { port: number }).port}`, requests };
}

it("flushes the complete receipt and error to a slow stdout pipe", async () => {
  const d = await waitFixture({ question: "Which branch? " + "x".repeat(700_000) + " end-of-question" });
  const result = await run(d.home, d.addr, ["ask", "--timeout", "1", "parent question"], undefined, false, true);
  expect(result.status).toBe(1);
  expect(result.json).toMatchObject({ error: "failed", threadId: "T1", orderId: "O1", ...digest(Buffer.from("parent question")) });
  expect(result.json.message).toContain("end-of-question");
});

it("exits after a passive wait timeout even when Thread detail never returns", async () => {
  const d = await waitFixture({ holdDetail: true });
  const result = await run(d.home, d.addr, ["ask", "--wait-timeout", "0.5", "pending"]);
  expect(result).toMatchObject({ status: 0, json: { threadId: "T1", orderId: "O1", status: "working", ...digest(Buffer.from("pending")) } });
  expect(d.requests).toContain("/api/threads/T1");
  expect(d.requests.some((url) => url.endsWith("/cancel"))).toBe(false);
});

it("bounds a resumed wait without guessing state or cancelling an unobserved Order", async () => {
  const d = await waitFixture({ holdDetail: true });
  const result = await run(d.home, d.addr, ["wait", "T1", "--order", "O1", "--wait-timeout", "0.5"]);
  expect(result).toMatchObject({ status: 1, json: { threadId: "T1", orderId: "O1", status: "unknown" } });
  expect(result.json).not.toHaveProperty("orderStatus");
  expect(d.requests).toContain("/api/threads/T1");
  expect(d.requests.some((url) => url.endsWith("/cancel"))).toBe(false);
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
  const whitespace = join(home, "whitespace");
  const escaped = join(home, "escaped");
  const tooLargeWithEnvelope = join(home, "near-limit");
  writeFileSync(tooLargeWithEnvelope, Buffer.alloc(1024 * 1024 - 11, 0x61));
  writeFileSync(empty, "");
  writeFileSync(whitespace, " \n\t");
  writeFileSync(invalid, Buffer.from([0xc3, 0x28]));
  writeFileSync(escaped, "\x00".repeat(180_000));
  const cases: Array<[string[], number, string]> = [
    [["ask"], 1, "missing_body"],
    [["ask", "--body-file", empty, ""], 2, "conflictingArgument"],
    [["ask", "--origin", "invalid"], 1, "missing_body"],
    [["ask", "--origin", "invalid", "--body-file", empty, "text"], 2, "conflictingArgument"],
    [["ask", "--body-file", empty], 1, "empty_body"],
    [["ask", ""], 1, "empty_body"],
    [["ask", "--notice", " \t\n"], 1, "empty_body"],
    [["ask", "--body-file", whitespace], 1, "empty_body"],
    [["ask", "--body-file", join(home, "missing")], 1, "body_read_failed"],
    [["ask", "--body-file", invalid], 1, "invalid_body_encoding"],
    [["ask", "--body-file", escaped], 1, "body_too_large"],
    [["ask", "--body-file", tooLargeWithEnvelope, "--attach", join(home, "missing")], 1, "body_too_large"],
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

it("--replace keeps the files, says so, and a wait on the old question names the new one (Round 193)", async () => {
  const d = await startDaemon("cli-ask-replace", { mode: "root", bind: "127.0.0.1" });
  cleanup.push(d.stop);
  const agent = await barista(d.addr, identity("review"), async (h) => { await h.ack(); });
  cleanup.push(() => agent.client.close());
  const file = join(d.home, "spec.txt");
  writeFileSync(file, "the spec");
  const old = await run(d.home, d.addr, ["ask", "--to", "review", "--attach", file, "--async", "dark theme"]);
  const { threadId, orderId } = old.json;
  // CAFE_DAEMON is this machine's own, which --replace asks for.
  const edited = await run(d.home, d.addr, ["ask", "--thread", threadId, "--replace", "--async", "blue theme"]);
  expect(edited.json).toMatchObject({ threadId, warnings: ["the files of the replaced question stay with the new one: spec.txt"] });
  const waited = await run(d.home, d.addr, ["wait", threadId, "--order", orderId]);
  expect(waited.json).toMatchObject({ status: "cancelled", replacedBy: edited.json.orderId });
});
