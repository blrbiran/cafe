import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { join } from "node:path";
import { promisify } from "node:util";
import { PROTOCOL_VERSION } from "@cafe/protocol/version";
import { expect, it } from "vitest";
import { tempDir, useCleanup } from "./helpers.ts";

const exec = promisify(execFile);
const bin = join(import.meta.dirname, "../packages/cli/bin/cafe.js");
const cleanup = useCleanup();

type Handler = (req: IncomingMessage, res: ServerResponse) => void;
const send = (res: ServerResponse, data: unknown, status = 200) =>
  res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(data));
const json = (data: unknown, status = 200): Handler => (_req, res) => { send(res, data, status); };

async function fixture(routes: Record<string, Handler> = {}) {
  const home = tempDir(cleanup);
  const requests: string[] = [];
  const server = createServer((req, res) => {
    const key = `${req.method} ${req.url}`;
    requests.push(key);
    const handler = routes[key] ?? (key === "GET /api/health" ? json({ ok: true, protocolVersion: PROTOCOL_VERSION }) : undefined);
    if (handler) handler(req, res);
    else send(res, { error: "unexpected_request", message: key }, 404);
    req.resume();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanup.push(() => new Promise<void>((resolve) => { server.close(() => resolve()); server.closeAllConnections(); }));
  const env = { ...process.env, CAFE_HOME: home, CAFE_DAEMON: `127.0.0.1:${(server.address() as { port: number }).port}`, CAFE_TOKEN: "" };
  const run = (...args: string[]) => exec(process.execPath, [bin, ...args], { cwd: home, env, timeout: 10_000 })
    .then(({ stdout }) => ({ code: 0, stdout }), (error: { code?: number; stdout: string }) => {
      if (typeof error.code !== "number") throw error;
      return { code: error.code, stdout: error.stdout };
    });
  return { home, requests, run, runJson: async (...args: string[]) => {
    const { code, stdout } = await run(...args, "--json");
    return { code, value: JSON.parse(stdout) };
  } };
}

it.each(["--channel", "--host"])("team status documents and rejects %s without a team (#480)", async (flag) => {
  const cli = await fixture();
  const help = await cli.run("team", "status", "--help");
  const optionLine = help.stdout.split("\n").find((line) => line.trimStart().startsWith(`${flag} `));
  expect.soft(optionLine).toMatch(/requires <team>/);
  expect(await cli.runJson("team", "status", flag, "lab")).toMatchObject({ code: 1, value: {
    error: "missing_team", message: expect.stringContaining(`${flag} requires <team>`),
    next: expect.stringContaining("cafe team status --all"),
  } });
  expect(cli.requests).toEqual([]);
});

it.each(["ask", "reply"])("%s identifies an unreadable --attach file before any upload (#481)", async (command) => {
  const cli = await fixture();
  writeFileSync(join(cli.home, "operator.key"), "a".repeat(64), { mode: 0o600 });
  const args = command === "ask" ? ["ask", "test"] : ["reply", "T1", "test", "--agent", "dev", "--order", "O1"];
  // The missing path and an actual read error (a directory) must use the same envelope.
  for (const file of [join(cli.home, "missing.txt"), cli.home]) {
    const { code, value } = await cli.runJson(...args, "--attach", file);
    expect(code).toBe(1);
    expect(value).toMatchObject({ error: "attachment_read_failed", message: expect.stringContaining("--attach"), next: expect.stringMatching(/path.*permissions/) });
    expect(value.message).toContain(file);
  }
  expect(cli.requests.every((request) => request === "GET /api/health")).toBe(true);
});

it("reports a daemon upload rejection with its own error code, not a local read error (#481)", async () => {
  const cli = await fixture({
    "POST /api/artifacts/preflight": json({ ok: true }),
    "POST /api/artifacts?name=empty.txt&mime=text%2Fplain": json({ error: "bad_request", message: "bad_request: empty files are not accepted" }, 400),
  });
  const file = join(cli.home, "empty.txt");
  writeFileSync(file, "");
  expect(await cli.runJson("ask", "test", "--async", "--attach", file)).toEqual({ code: 1, value: {
    error: "bad_request", message: `cannot upload --attach ${JSON.stringify(file)}: empty files are not accepted`, next: "cafe ask --help",
  } });
  expect(cli.requests).toContain("POST /api/artifacts?name=empty.txt&mime=text%2Fplain");
  expect(cli.requests).not.toContain("POST /api/orders");
});

it.skipIf(process.platform === "win32")("lets the upload endpoint validate readable sources with no stat size", async () => {
  const cli = await fixture({
    "POST /api/artifacts/preflight": json({ ok: true }),
    "POST /api/artifacts?name=null&mime=application%2Foctet-stream": json({ error: "bad_request", message: "empty files are not accepted" }, 400),
  });
  expect(await cli.runJson("ask", "test", "--async", "--attach", "/dev/null")).toMatchObject({ code: 1, value: {
    error: "bad_request", message: expect.stringContaining("empty files are not accepted"),
  } });
  expect(cli.requests).toContain("POST /api/artifacts?name=null&mime=application%2Foctet-stream");
});

it("keeps the daemon's download error code out of the message (#481)", async () => {
  const cli = await fixture({ "GET /api/artifacts/A1": json({ error: "not_found", message: "not_found: unknown attachment A1" }, 404) });
  expect(await cli.runJson("thread", "T1", "--download", "A1")).toEqual({ code: 1, value: {
    error: "not_found", message: "download failed: unknown attachment A1", next: "cafe thread --help",
  } });
});

it("keeps successful attachment upload/download and no-overwrite behavior (#481)", async () => {
  const bytes = "file contents";
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const attachment = { id: "A1", name: "note.txt", mime: "text/plain", size: Buffer.byteLength(bytes), sha256 };
  const seen: unknown[] = [];
  const cli = await fixture({
    "POST /api/artifacts/preflight": json({ ok: true }),
    "POST /api/artifacts?name=note.txt&mime=text%2Fplain": (req, res) => {
      let body = "";
      req.setEncoding("utf8").on("data", (chunk) => { body += chunk; });
      req.on("end", () => { seen.push(body); send(res, { attachment }); });
    },
    "POST /api/orders": (req, res) => {
      let body = "";
      req.setEncoding("utf8").on("data", (chunk) => { body += chunk; });
      req.on("end", () => { seen.push(JSON.parse(body)); send(res, { threadId: "T1", orderId: "O1" }); });
    },
    "GET /api/artifacts/A1": (_req, res) => res.writeHead(200, { "content-disposition": 'attachment; filename="note.txt"', "x-cafe-sha256": sha256 }).end(bytes),
  });
  const file = join(cli.home, "note.txt");
  writeFileSync(file, bytes);
  expect(await cli.runJson("ask", "test", "--async", "--attach", file)).toMatchObject({ code: 0, value: { threadId: "T1" } });
  expect(seen).toEqual([bytes, expect.objectContaining({ attachments: [attachment] })]);
  const out = join(cli.home, "download");
  expect(await cli.runJson("thread", "T1", "--download", "A1", "--out", out)).toEqual({ code: 0, value: { path: join(out, "note.txt"), size: attachment.size, sha256 } });
  expect(readFileSync(join(out, "note.txt"), "utf8")).toBe(bytes);
  expect(await cli.runJson("thread", "T1", "--download", "A1")).toMatchObject({ code: 1, value: { error: "file_exists", message: expect.stringContaining("it was not replaced") } });
});

it.each([
  { raw: "#default", existing: ["lab"], warnings: [] },
  { raw: "#lab", existing: ["lab"], warnings: [] },
  { raw: "#fresh", existing: ["lab"], warnings: ["channel #fresh does not exist yet; this Order creates it."] },
  { raw: "fresh", existing: [], warnings: ["channel #fresh does not exist yet; this Order creates it."] },
])("warns only for a new channel when asked in $raw (#488)", async ({ raw, existing, warnings }) => {
  const cli = await fixture({
    "GET /api/channels?all=1": json(existing.map((name) => ({ name }))),
    "POST /api/orders": json({ threadId: "T1", orderId: "O1" }),
  });
  const { code, value } = await cli.runJson("ask", "test", "--to", "dev", "--channel", raw, "--async");
  expect(code).toBe(0);
  expect(value.warnings ?? []).toEqual(warnings);
});

it("still submits an Order if the channel catalog cannot be read (#488)", async () => {
  const cli = await fixture({
    "GET /api/channels?all=1": json({}), // A success response without a usable catalog is not evidence of absence.
    "POST /api/orders": json({ threadId: "T1", orderId: "O1" }),
  });
  const { code, value } = await cli.runJson("ask", "test", "--to", "dev", "--channel", "#fresh", "--async");
  expect(code).toBe(0);
  expect(value.warnings ?? []).toEqual([]);
});

it("refuses a reply without the daemon's exact override receipt", async () => {
  const cli = await fixture({
    "GET /api/threads/T1": json({ meta: { orderId: "O1" } }),
    "POST /api/threads/T1/orders/O1/reply": json({}),
  });
  writeFileSync(join(cli.home, "operator.key"), "a".repeat(64), { mode: 0o600 });
  expect(await cli.runJson("reply", "T1", "text", "--agent", "dev", "--order", "O1")).toEqual({ code: 1, value: {
    error: "invalid_receipt", message: expect.stringContaining("reply response"), next: "cafe thread T1 --order O1",
  } });
});

it("receipts the exact Order targeted by a successful default cancel (#491)", async () => {
  const cli = await fixture({
    "GET /api/threads/T1": json({ meta: { orderId: "CURRENT" } }),
    "POST /api/threads/T1/orders/CURRENT/cancel": json({}),
  });
  expect(await cli.runJson("cancel", "T1")).toEqual({ code: 0, value: { threadId: "T1", orderId: "CURRENT", cancelled: true } });
  expect(await cli.run("cancel", "T1")).toEqual({ code: 0, stdout: "cancelled T1\n" });
});

it("receipts a successful explicit operator cancel without losing its diagnostics (#491)", async () => {
  const diagnostics = {
    cascaded: [{ threadId: "T2", orderId: "O2" }],
    notInThisDaemon: [{ threadId: "T3", orderId: "O3", host: "away" }],
    partial: true, recovered: ["dev#1@local"],
    linkedWork: { active: [{ threadId: "T4", orderId: "O4", host: "away" }], limited: false },
  };
  const cli = await fixture({ "POST /api/threads/T1/orders/O1/cancel": json(diagnostics) });
  writeFileSync(join(cli.home, "operator.key"), "a".repeat(64), { mode: 0o600 });
  expect(await cli.runJson("cancel", "T1", "--order", "O1", "--operator")).toEqual({ code: 0, value: {
    threadId: "T1", orderId: "O1", cancelled: true, ...diagnostics,
  } });
});

it.each(["stale_order", "not_order_owner"])("returns %s instead of a success receipt for a refused cancel (#491)", async (error) => {
  const cli = await fixture({ "POST /api/threads/T1/orders/O1/cancel": json({ error, message: "refused" }, 400) });
  expect(await cli.runJson("cancel", "T1", "--order", "O1")).toEqual({ code: 1, value: { error, message: "refused" } });
});
