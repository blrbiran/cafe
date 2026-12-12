import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { runCafe } from "./cli-runner.ts";
import { startDaemon, tempDir, useCleanup } from "./helpers.ts";

const cleanup = useCleanup();

type ValidationBody = { error: string; message: string; issues: Array<{ path: string; code: string; message: string }> };

async function reject(addr: string, body: unknown): Promise<{ status: number; body: ValidationBody }> {
  const res = await fetch(`http://${addr}/api/orders`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-cafe-order-owner": "a".repeat(64) },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
}

describe("POST /api/orders validation errors are one line with bounded issues (#383)", () => {
  it("folds an enum issue into a human line and keeps the structured issue", async () => {
    const d = await startDaemon("validation-enum", { mode: "root", bind: "127.0.0.1" });
    cleanup.push(d.stop);

    const { status, body } = await reject(d.addr, { body: "x", collect: "bogus" });
    expect(status).toBe(400);
    expect(body).toEqual({
      error: "bad_request",
      message: "collect: Expected 'any' | 'all'",
      issues: [{ path: "collect", code: "invalid_enum_value", message: "Expected 'any' | 'all'" }],
    });
  });

  it("rejects an empty body with one line and creates no Thread", async () => {
    const d = await startDaemon("validation-empty", { mode: "root", bind: "127.0.0.1" });
    cleanup.push(d.stop);

    const { status, body } = await reject(d.addr, { body: "" });
    expect(status).toBe(400);
    expect(body.error).toBe("bad_request");
    expect(body.message).toContain("body");
    expect(body.message).toContain("at least 1 character");
    expect(body.message).not.toContain("\n");
    expect(body.issues).toEqual([expect.objectContaining({ path: "body", code: "too_small" })]);

    expect(await (await fetch(`http://${d.addr}/api/threads`)).json()).toEqual([]);
  });

  it("joins deadline and channel issues on one line", async () => {
    const d = await startDaemon("validation-fields", { mode: "root", bind: "127.0.0.1" });
    cleanup.push(d.stop);

    const { status, body } = await reject(d.addr, { body: "x", deadlineMs: -5, channel: "has space" });
    expect(status).toBe(400);
    expect(body.issues).toMatchObject([
      { path: "channel", code: "invalid_string", message: "channel names use a-z, 0-9, _ and -, at most 64 chars" },
      { path: "deadlineMs", code: "too_small" },
    ]);
    expect(body.message).toBe(body.issues.map(({ path, message }) => `${path}: ${message}`).join("; "));
    expect(body.message).not.toMatch(/[\r\n]/);
  });

  it("bounds the issue count and never echoes a runaway enum value", async () => {
    const d = await startDaemon("validation-bounds", { mode: "root", bind: "127.0.0.1" });
    cleanup.push(d.stop);

    const rejectedValue = `private-marker\n${"z".repeat(4000)}`;
    const { status, body } = await reject(d.addr, {
      body: 1,
      kind: "nope",
      channel: "bad space",
      collect: rejectedValue,
      to: 1,
      parentOrderId: 1,
      parentThreadId: 1,
      escalate: "yes",
      threadId: 1,
      deadlineMs: 0,
      as: 1,
      origin: "nope",
      via: 1,
      attachments: 1,
      broadcast: "yes",
      replaceOrderId: "",
      idempotencyKey: "x".repeat(300),
    });
    expect(status).toBe(400);
    expect(body.issues).toHaveLength(8);
    expect(body.message).toMatch(/and \d+ more issues/);
    expect(body.message.length).toBeLessThanOrEqual(512);
    expect(body.message).not.toContain("\n");
    for (const issue of body.issues) {
      expect(issue.message.length).toBeLessThanOrEqual(200);
      expect(issue.message).not.toContain("\n");
      expect(issue.path.length).toBeLessThanOrEqual(80);
    }
    expect(JSON.stringify(body)).not.toContain("private-marker");
    expect(JSON.stringify(body)).not.toContain("z".repeat(100));
  });

  it("adds no issues field to a handwritten bad_request", async () => {
    const d = await startDaemon("validation-other", { mode: "root", bind: "127.0.0.1" });
    cleanup.push(d.stop);

    const res = await fetch(`http://${d.addr}/api/channels/default/hidden`, { method: "POST", body: "{}" });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "bad_request", message: "hidden (true or false) required" });
  });
});

// #391: the same shape reached the agent/peer RPC entry points as Zod's raw multi-line JSON.
async function rpcAfterInitialize(addr: string, method: string, params: unknown): Promise<{ error?: { code: string; message: string; issues?: unknown } }> {
  const { WebSocket } = await import("ws");
  const { Peer } = await import("@cafe/protocol/peer");
  const { PROTOCOL_VERSION } = await import("@cafe/protocol");
  const ws = new WebSocket(`ws://${addr}/ws`);
  const peer = new Peer(ws);
  ws.on("message", (data: unknown) => void peer.receive(String(data)));
  ws.on("close", () => peer.closed());
  await new Promise<void>((resolve, reject) => {
    ws.once("open", () => resolve());
    ws.once("error", reject);
  });
  try {
    await peer.request("initialize", { protocolVersion: PROTOCOL_VERSION, kind: "agent", token: "t0k", name: "probe", host: "probe-host" }, 3000);
    await peer.request(method, params, 3000);
    return {};
  } catch (err) {
    return { error: err as { code: string; message: string; issues?: unknown } };
  } finally {
    ws.terminate();
  }
}

describe("agent RPC validation errors are one line with issues (#391)", () => {
  it("order/create folds the enum issue into one line and keeps issues[] on the wire", async () => {
    const d = await startDaemon("rpc-validation-order", { mode: "root", bind: "127.0.0.1" });
    cleanup.push(d.stop);

    const { error } = await rpcAfterInitialize(d.addr, "order/create", { body: "x", collect: "bogus" });
    expect(error?.code).toBe("bad_request");
    expect(error?.message).toBe("collect: Expected 'any' | 'all'");
    expect(error?.message).not.toContain("\n");
    expect(error?.issues).toEqual([{ path: "collect", code: "invalid_enum_value", message: "Expected 'any' | 'all'" }]);
    expect(await (await fetch(`http://${d.addr}/api/threads`)).json()).toEqual([]);
  });

  it("publishRoster reports a malformed TeamLaunchSpec as one line with issues[]", async () => {
    const d = await startDaemon("rpc-validation-team", { mode: "root", bind: "127.0.0.1" });
    cleanup.push(d.stop);

    // publishRoster() is the daemon-side entry the roster paths share; a bad spec must not echo raw Zod JSON.
    let thrown: { code?: string; message?: string; issues?: unknown } | undefined;
    try {
      d.daemon.publishRoster("/tmp/nope", { name: "t", channel: "bad space", members: "nope" } as never);
    } catch (err) {
      thrown = err as { code?: string; message?: string; issues?: unknown };
    }
    expect(thrown?.code).toBe("bad_request");
    expect(thrown?.message ?? "").not.toContain("\n");
    expect(thrown?.message ?? "").toMatch(/channel/);
    expect(Array.isArray(thrown?.issues)).toBe(true);
  });
});

it.each([true, false])("team start reports Zod paths for an invalid roster (explicit directory: %s)", async (explicit) => {
  const home = tempDir(cleanup);
  const d = await startDaemon("cli-validation-team", { mode: "root", bind: "127.0.0.1", home });
  cleanup.push(d.stop);
  writeFileSync(join(home, ".cafe"), "name: example\nteam:\n  name: example\n  members: invalid\n");
  const result = await runCafe(["--json", "team", "start", ...(explicit ? ["--dir", home] : [])], {
    cwd: home, home, addr: d.addr,
  });
  expect(result.status).toBe(1);
  const body = JSON.parse(result.stdout);
  expect(body).toMatchObject({
    error: "bad_request",
    message: expect.stringContaining("team.members"),
    issues: [expect.objectContaining({ path: "team.members", code: "invalid_type" })],
  });
  expect(body.message).not.toMatch(/[\r\n]/);
  expect(body.message.length).toBeLessThanOrEqual(512);
});
