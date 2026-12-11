import { describe, expect, it } from "vitest";
import { startDaemon, useCleanup } from "./helpers.ts";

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
