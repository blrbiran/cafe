import { afterEach, describe, expect, it } from "vitest";
import { request as httpRequest } from "node:http";
import { WebSocket } from "ws";
import { startDaemon } from "./helpers.ts";

// Browser-facing protections (#65): a loopback request must not be usable by an arbitrary web page
// (CSRF) and must not be readable through DNS rebinding. CLI/MCP traffic has no Origin and keeps working.
const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!();
});

interface RawResponse {
  status: number;
  body: string;
}

/** A request whose Host/Origin headers can be chosen freely (fetch refuses to set Host). */
function raw(addr: string, opts: { method?: string; path: string; headers?: Record<string, string>; body?: string }): Promise<RawResponse> {
  const [host, port] = addr.split(":");
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      { host: "127.0.0.1", port: Number(port), method: opts.method ?? "GET", path: opts.path, headers: { host: `${host}:${port}`, ...opts.headers } },
      (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (c) => (body += c));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
      },
    );
    req.on("error", reject);
    req.end(opts.body);
  });
}

function wsHandshake(addr: string, origin?: string): Promise<"open" | "rejected"> {
  return new Promise((resolve) => {
    const ws = new WebSocket(`ws://${addr}/ws`, origin ? { origin } : {});
    const done = (r: "open" | "rejected") => {
      clearTimeout(t);
      try {
        ws.terminate();
      } catch {
        // already closed
      }
      resolve(r);
    };
    const t = setTimeout(() => done("rejected"), 2000);
    ws.on("open", () => done("open"));
    ws.on("error", () => done("rejected"));
    ws.on("unexpected-response", () => done("rejected"));
  });
}

describe("browser-facing auth (#65)", () => {
  it("rejects a cross-site write carrying an Origin and does not create a Thread", async () => {
    const d = await startDaemon("pc1");
    cleanup.push(d.stop);
    const res = await raw(d.addr, {
      method: "POST",
      path: "/api/orders",
      headers: { origin: "https://evil.example", "content-type": "text/plain" },
      body: JSON.stringify({ body: "csrf probe" }),
    });
    expect(res.status).toBe(403);
    expect(d.daemon.store.threads.list(10)).toHaveLength(0);
  });

  it("rejects a DNS-rebinding Host header on a loopback read", async () => {
    const d = await startDaemon("pc1");
    cleanup.push(d.stop);
    const [host, port] = d.addr.split(":");
    const bad = await raw(d.addr, { path: "/api/threads?limit=1", headers: { host: "evil.example" } });
    expect(bad.status).toBe(403);
    const good = await raw(d.addr, { path: "/api/threads?limit=1", headers: { host: `${host}:${port}` } });
    expect(good.status).toBe(200);
  });

  it("allows the Web UI's own same-origin write", async () => {
    const d = await startDaemon("pc1");
    cleanup.push(d.stop);
    const res = await raw(d.addr, {
      method: "POST",
      path: "/api/orders",
      headers: { origin: `http://${d.addr}`, "content-type": "application/json" },
      body: JSON.stringify({ body: "hello", to: "nobody" }),
    });
    // 200 or a routing error, but never a CSRF rejection.
    expect(res.status).not.toBe(403);
  });

  it("allows CLI traffic without an Origin", async () => {
    const d = await startDaemon("pc1");
    cleanup.push(d.stop);
    const res = await raw(d.addr, { path: "/api/health" });
    expect(res.status).toBe(200);
  });

  it("rejects a cross-origin WebSocket upgrade", async () => {
    const d = await startDaemon("pc1");
    cleanup.push(d.stop);
    expect(await wsHandshake(d.addr, "https://evil.example")).toBe("rejected");
    expect(await wsHandshake(d.addr, `http://${d.addr}`)).toBe("open");
  });

  // The first pass compared only the Origin hostname, so any scheme/port on a trusted host got in.
  // Same-origin means scheme+host+port equal to the Host header the request arrived on.
  it("rejects a write from a different port on the same hostname", async () => {
    const d = await startDaemon("pc1");
    cleanup.push(d.stop);
    const res = await raw(d.addr, {
      method: "POST",
      path: "/api/orders",
      headers: { origin: `http://${d.addr.split(":")[0]}:1`, "content-type": "application/json" },
      body: JSON.stringify({ body: "port probe" }),
    });
    expect(res.status).toBe(403);
    expect(JSON.parse(res.body).error).toBe("forbidden_origin");
    expect(d.daemon.store.threads.list(10)).toHaveLength(0);
  });

  it("rejects a write from a different scheme on the same host and port", async () => {
    const d = await startDaemon("pc1");
    cleanup.push(d.stop);
    const res = await raw(d.addr, {
      method: "POST",
      path: "/api/orders",
      headers: { origin: `https://${d.addr}`, "content-type": "application/json" },
      body: JSON.stringify({ body: "scheme probe" }),
    });
    expect(res.status).toBe(403);
  });

  it("still accepts the UI served on an advertised address", async () => {
    const d = await startDaemon("pc1", { config: { advertise: "127.0.0.1" } });
    cleanup.push(d.stop);
    const res = await raw(d.addr, {
      method: "POST",
      path: "/api/orders",
      headers: { origin: `http://${d.addr}`, "content-type": "application/json" },
      body: JSON.stringify({ body: "same origin", to: "nobody" }),
    });
    expect(res.status).not.toBe(403);
  });
});

describe("/api/baristas only starts cafe's own agents (#65)", () => {
  it("rejects an arbitrary executable or extra argv", async () => {
    const d = await startDaemon("pc1");
    cleanup.push(d.stop);
    const post = (body: Record<string, unknown>) =>
      raw(d.addr, { method: "POST", path: "/api/baristas", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const err = async (body: Record<string, unknown>) => {
      const res = await post(body);
      // `bad_request` proves validation ran; `unavailable` would only mean no supervisor in tests.
      expect(res.status, res.body).toBe(400);
      const parsed = JSON.parse(res.body) as { error: string; message?: string };
      expect(parsed.error, res.body).toBe("bad_request");
      return parsed;
    };
    const shell = await err({ dir: "/tmp", bin: "/bin/sh", args: ["-c", "id"] });
    expect(shell.message).toContain("unknown field");
    await err({ dir: "/tmp", agent: "codex", args: ["--dangerous"] });
    await err({ dir: "/tmp", agent: "sh" });
    await err({ agent: "codex" });
  });
});