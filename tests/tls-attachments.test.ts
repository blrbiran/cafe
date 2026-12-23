import { createServer, connect } from "node:net";
import { expect, it } from "vitest";
import { barista, customer, identity, startDaemon, untilClosed, waitFor, useCleanup } from "./helpers.ts";
import { startEnrolledChild } from "./tls-helpers.ts";

const cleanup = useCleanup();
const FILE = "a file only the two machines may read";

/** Everything that reaches the hub's plaintext port, as text. */
async function recordingProxy(target: string): Promise<{ addr: string; seen: () => string }> {
  const [host, port] = target.split(":");
  let seen = "";
  const server = createServer((client) => {
    const upstream = connect(Number(port), host);
    client.on("data", (d) => { seen += d.toString("latin1"); });
    client.pipe(upstream).pipe(client);
    client.on("error", () => upstream.destroy());
    upstream.on("error", () => client.destroy());
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanup.push(() => new Promise<void>((resolve) => { server.close(() => resolve()); }));
  return { addr: `127.0.0.1:${(server.address() as { port: number }).port}`, seen: () => seen };
}

async function upload(addr: string) {
  const res = await fetch(`http://${addr}/api/artifacts?name=secret.txt&mime=text/plain`, { method: "POST", body: FILE });
  expect(res.status).toBe(200);
  return ((await res.json()) as { attachment: { id: string; name: string; mime: string; size: number; sha256: string } }).attachment;
}

it("a hub downloads from an online machine whose pin never answered", async () => {
  const root = await startDaemon("atthub", { mode: "root", config: { pinnedDaemons: { attkid: "127.0.0.1:1" }, security: { mode: "tls", tls: { port: 0 } } } });
  cleanup.push(root.stop);
  const child = await startEnrolledChild(root, "attkid");
  cleanup.push(child.stop);
  await waitFor(() => root.daemon.daemons().some((d) => d.host === "attkid" && d.online && d.url.startsWith("wss://")), 10_000);
  const attachment = await upload(child.addr);
  root.daemon.store.artifacts.put({ ...attachment, host: "attkid", createdAt: Date.now() });
  const res = await fetch(`http://${root.addr}/api/artifacts/${attachment.id}`);
  expect(await res.text()).toBe(FILE);
});

/**
 * #535: the child knew its hub as `ws://…`, so a download went to `http://`: refused by the TLS port, and
 * on the main port it carried the network token and the file in the clear.
 */
it.each(["TLS port", "main port"])("a child downloads the hub's attachment over TLS when `root` names the %s", async (named) => {
  const root = await startDaemon("atthub", { mode: "root", config: { security: { mode: "tls", tls: { port: 0 } } } });
  cleanup.push(root.stop);
  const proxy = await recordingProxy(root.addr);
  const addr = named === "TLS port" ? `127.0.0.1:${root.server.tlsPort}` : proxy.addr;
  const child = await startEnrolledChild({ home: root.home, addr: root.addr, server: root.server, daemon: root.daemon }, "attkid", { config: { root: addr } });
  cleanup.push(child.stop);
  await waitFor(() => child.daemon.rootOnline, 10_000);
  expect(child.daemon.daemons().find((d) => d.isRoot)?.url).toBe(`wss://127.0.0.1:${root.server.tlsPort}`);

  const b = await barista(child.addr, identity("reader", { description: "reads files" }));
  cleanup.push(() => b.client.close());
  await waitFor(() => root.daemon.registry.all().some((a) => a.name === "reader" && a.status !== "offline"));
  const c = await customer(root.addr);
  cleanup.push(() => c.close());
  const attachment = await upload(root.addr);
  const asked = await c.ask({ body: "read it", to: "reader", attachments: [attachment] });
  const events = await untilClosed(c, asked.threadId, asked.orderId);
  expect(events.map((e) => e.event.type)).toContain("order.replied");
  expect(child.daemon.artifacts.read(attachment.id)).toBeTruthy();

  // The same blob through the child's own download route, before it holds a copy.
  child.daemon.store.artifacts.put({ ...attachment, id: "elsewhere", host: "atthub", createdAt: Date.now() });
  const gone = await fetch(`http://${child.addr}/api/artifacts/elsewhere`);
  expect(await gone.json()).toMatchObject({ error: "attachment_unavailable" });

  expect(proxy.seen()).not.toMatch(/authorization|api\/artifacts/i);
});
