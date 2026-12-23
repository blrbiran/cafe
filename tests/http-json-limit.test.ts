import { readFileSync } from "node:fs";
import { request } from "node:http";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { startDaemon } from "./helpers.ts";

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!();
});

const maxBytes = 1024 * 1024;

function post(base: string, path: string, body: string, chunked: boolean) {
  return new Promise<{ status: number; body: any }>((resolve, reject) => {
    const req = request(`${base}${path}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: "Bearer t0k",
        "x-cafe-order-owner": "a".repeat(64),
        ...(chunked ? {} : { "content-length": Buffer.byteLength(body) }),
      },
    }, (res) => {
      res.setEncoding("utf8");
      let text = "";
      res.on("data", (chunk) => { text += chunk; });
      res.on("end", () => resolve({ status: res.statusCode!, body: JSON.parse(text) }));
      res.on("error", reject);
    });
    req.on("error", reject);
    req.setTimeout(3000, () => req.destroy(new Error("timed out waiting for JSON response")));
    if (chunked) {
      req.write(body.slice(0, body.length / 2));
      req.end(body.slice(body.length / 2));
    } else {
      // The declared length alone must be enough to reject the request.
      req.flushHeaders();
    }
  });
}

describe("HTTP JSON body limit", () => {
  it.each([
    ["/api/orders", "{"],
    ["/api/orders", " \n "],
    ["/api/prune", "{"],
  ])("classifies invalid JSON on %s without parser-specific output (%j)", async (path, body) => {
    const d = await startDaemon("json-invalid", { mode: "root", bind: "127.0.0.1" });
    cleanup.push(d.stop);
    const res = await fetch(`http://${d.addr}${path}`, {
      method: "POST", headers: { "content-type": "application/json", "x-cafe-order-owner": "a".repeat(64) }, body,
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: "bad_request", message: "invalid JSON body" });
    expect(d.daemon.store.threads.list(1)).toEqual([]);
  });
  it.each([
    ["/api/orders", false], ["/api/orders", true],
    ["/api/prune", false], ["/api/prune", true],
  ] as const)("rejects bodies above 1 MiB on %s (chunked=%s)", async (path, chunked) => {
    const d = await startDaemon("json-limit", { mode: "root", bind: "127.0.0.1" });
    cleanup.push(d.stop);
    const base = `http://${d.addr}`;
    const payload = JSON.stringify({ body: "a".repeat(maxBytes) });
    expect(await post(base, path, payload, chunked)).toMatchObject({ status: 413, body: { error: "body_too_large" } });
    expect(d.daemon.store.threads.list(1)).toEqual([]);
  });

  it("accepts a JSON body at the limit and persists the complete question", async () => {
    const d = await startDaemon("json-limit", { mode: "root", bind: "127.0.0.1" });
    cleanup.push(d.stop);
    const question = "a".repeat(maxBytes - Buffer.byteLength('{"body":""}'));
    const res = await post(`http://${d.addr}`, "/api/orders", JSON.stringify({ body: question }), true);
    expect(res.status).toBe(200);
    const created = d.daemon.thread(res.body.threadId)?.events.find((e) => e.event.type === "order.created")?.event;
    expect(created?.type === "order.created" && created.order.body).toBe(question);
  });
});

describe("HTTP management JSON objects", () => {
  it.each([
    "/api/prune", "/api/mirrors/abandon", "/api/channels/example/hidden", "/api/baristas",
    "/api/router", "/api/host", "/api/host/invites", "/api/hosts/rename", "/api/hosts/address",
    "/api/hosts/forget", "/api/hosts/test", "/api/hosts/reconnect", "/api/agents/rename",
    "/api/config", "/api/team-relocate", "/api/team-sync", "/api/team-start", "/api/team-paths", "/api/root", "/api/root/settings",
  ])("requires an object on %s", async (path) => {
    const d = await startDaemon("json-object", { mode: "root", bind: "127.0.0.1" });
    cleanup.push(d.stop);
    const operatorKey = readFileSync(join(d.home, "operator.key"), "utf8");
    for (const body of ["null", "[]", '"text"', "42", "true"]) {
      const res = await fetch(`http://${d.addr}${path}`, {
        method: "POST", headers: { "content-type": "application/json", "x-cafe-operator-key": operatorKey }, body,
      });
      expect({ status: res.status, body: await res.json() }, `request body ${body}`).toEqual({
        status: 400, body: { error: "bad_request", message: "expected a JSON object" },
      });
    }
  });

  it("rejects non-object clarification answers before resolving linked work", async () => {
    const d = await startDaemon("json-clarification-answer", { mode: "root", bind: "127.0.0.1" });
    cleanup.push(d.stop);
    const path = `http://${d.addr}/api/threads/parent/clarifications/child/answer`;
    for (const body of ["null", "[]", '"text"', "42", "true"]) {
      const res = await fetch(path, {
        method: "POST", headers: { "content-type": "application/json", "x-cafe-order-owner": "a".repeat(64) }, body,
      });
      expect({ status: res.status, body: await res.json() }, `request body ${body}`).toEqual({
        status: 400, body: { error: "bad_request", message: "expected a JSON object" },
      });
    }
    const empty = await fetch(path, { method: "POST" });
    expect(empty.status).toBe(400);
    expect(await empty.json()).toEqual({ error: "bad_request", message: "answer text must be 1–12000 characters" });
  });

  it("rejects malformed clarification fields before attempting to fetch remote evidence", async () => {
    const d = await startDaemon("json-clarification-fields", { mode: "root", bind: "127.0.0.1" });
    cleanup.push(d.stop);
    const catchUp = vi.spyOn(d.daemon, "catchUpClarification").mockRejectedValueOnce(new Error("fixture: evidence transfer unavailable"));
    try {
      const res = await fetch(`http://${d.addr}/api/threads/parent/clarifications/child/answer`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ clarificationOrderId: "published", text: 42 }),
      });
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: "bad_request", message: "answer text must be 1–12000 characters" });
      expect(catchUp).not.toHaveBeenCalled();
    } finally {
      catchUp.mockRestore();
    }
  });

  it("checks the operator credential before validating the invite body", async () => {
    const d = await startDaemon("json-invite-denied", { mode: "root", bind: "127.0.0.1" });
    cleanup.push(d.stop);
    const res = await fetch(`http://${d.addr}/api/host/invites`, {
      method: "POST", headers: { "content-type": "application/json" }, body: "null",
    });
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ error: "operator_required" });
  });

  it("creates an invite with a valid operator credential and no body", async () => {
    const d = await startDaemon("json-invite-empty", { mode: "root", bind: "127.0.0.1", config: { security: { mode: "tls", tls: { port: 0 } } } });
    cleanup.push(d.stop);
    const operatorKey = readFileSync(join(d.home, "operator.key"), "utf8");
    const res = await fetch(`http://${d.addr}/api/host/invites`, {
      method: "POST", headers: { "x-cafe-operator-key": operatorKey },
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ inviteCode: expect.stringMatching(/^[a-f0-9]{64}$/) });
  });

  it("keeps field validation for a management object", async () => {
    const d = await startDaemon("json-prune-fields", { mode: "root", bind: "127.0.0.1" });
    cleanup.push(d.stop);
    const res = await fetch(`http://${d.addr}/api/prune`, {
      method: "POST", headers: { "content-type": "application/json" }, body: "{}",
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "bad_request", message: "olderThanDays (>= 1) required" });
  });

  it("preserves an Order schema issue for a JSON null body", async () => {
    const d = await startDaemon("json-order-shape", { mode: "root", bind: "127.0.0.1" });
    cleanup.push(d.stop);
    const res = await fetch(`http://${d.addr}/api/orders`, {
      method: "POST", headers: { "content-type": "application/json", "x-cafe-order-owner": "a".repeat(64) }, body: "null",
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: "bad_request", issues: [{ path: "(root)", code: "invalid_type" }] });
  });
});
