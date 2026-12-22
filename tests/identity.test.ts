import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { agentAddressFormatter, hostLabel } from "@cafe/protocol/names";
import { loadConfig } from "../packages/daemon/src/config.ts";
import { barista, customer, identity, startDaemon, tempDir, untilClosed, waitFor, useCleanup } from "./helpers.ts";
import { rootChild } from "./harness/pair.ts";
import { startEnrolledChild } from "./tls-helpers.ts";

const cleanup = useCleanup();

describe("host display names", () => {
  it("renames a Host without changing its internal id, and keeps the old name as an alias", async () => {
    const root = await startDaemon("root", { mode: "root" });
    cleanup.push(root.stop);
    const rec = root.daemon.setHostIdentity("hub");
    expect(rec.host).toBe("root");
    expect(rec.displayName).toBe("hub");
    expect(rec.legacyAliases).toContain("root");
    expect(rec.aliases).not.toContain("root");
    expect(root.daemon.snapshot()).toMatchObject({ host: "root", displayName: "hub" });
  });

  it("resolves an address that uses a host alias", async () => {
    const root = await startDaemon("root", { mode: "root" });
    cleanup.push(root.stop);
    const b = await barista(root.addr, identity("widgets"));
    cleanup.push(() => b.client.close());
    const c = await customer(root.addr);
    cleanup.push(() => c.close());
    root.daemon.setHostIdentity("hub", ["root-alias"]);

    const res = await c.ask({ body: "hello", to: "widgets@root-alias" });
    const events = await untilClosed(c, res.threadId, res.orderId);
    expect(events.find((e) => e.event.type === "order.replied")?.event).toMatchObject({ text: "widgets says: hello" });
  });
});

describe("routable Host labels", () => {
  it("routes the shown address despite a presentation name and malformed saved aliases", async () => {
    const root = await startDaemon("desk", { mode: "root", config: { displayName: "研发 电脑", aliases: ["lab_1.local", "bad@name", "has space"] } });
    cleanup.push(root.stop);
    const b = await barista(root.addr, identity("widgets"));
    cleanup.push(() => b.client.close());
    const c = await customer(root.addr);
    cleanup.push(() => c.close());

    const address = () => agentAddressFormatter(root.daemon.daemons(), [b.rec])(b.rec);
    expect(address()).toBe("widgets#1@lab_1.local");
    const first = await c.ask({ body: "alias", to: address() });
    expect((await untilClosed(c, first.threadId, first.orderId)).some((e) => e.event.type === "order.replied")).toBe(true);

    root.daemon.setHostIdentity(undefined, [], ["lab_1.local", "bad@name"]);
    expect(hostLabel("desk", root.daemon.daemons())).toBe("研发 电脑");
    expect(address()).toBe("widgets#1@desk");
    const second = await c.ask({ body: "stable", to: address() });
    expect((await untilClosed(c, second.threadId, second.orderId)).some((e) => e.event.type === "order.replied")).toBe(true);

    const renamed = root.daemon.setHostIdentity("  lab-two  ");
    expect(renamed.legacyAliases).not.toContain("研发 电脑");
    expect(address()).toBe("widgets#1@lab-two");
  });

  it("does not print an alias that shadows a stable Host or is shared by multiple Hosts", async () => {
    const { root, child, close } = await rootChild({
      rootConfig: { aliases: ["pc1", "shared"] },
      childHost: "pc1", childConfig: { displayName: "开发机", aliases: ["shared"] },
    });
    cleanup.push(close);
    const b = await barista(child.addr, identity("widgets"));
    cleanup.push(() => b.client.close());
    await waitFor(() => root.daemon.registry.all().some((r) => r.agentId === b.rec.agentId));
    const c = await customer(root.addr);
    cleanup.push(() => c.close());

    const addressOf = agentAddressFormatter(root.daemon.daemons(), root.daemon.registry.all());
    expect(addressOf({ ...b.rec, host: "root", address: "widgets#1@root" })).toBe("widgets#1@root");
    const address = addressOf(b.rec);
    expect(address).toBe("widgets#1@pc1");
    const order = await c.ask({ body: "child", to: address });
    expect((await untilClosed(c, order.threadId, order.orderId)).some((e) => e.event.type === "order.replied")).toBe(true);
  });

  it("routes to a TLS sibling's stable address even when its machine record is missing", async () => {
    const root = await startDaemon("hub", { mode: "root", config: { security: { mode: "tls", tls: { port: 0 } } } });
    cleanup.push(root.stop);
    const source = await startEnrolledChild(root, "source", { home: tempDir(cleanup), config: { aliases: ["target"] } });
    cleanup.push(source.stop);
    const target = await startEnrolledChild(root, "target", { home: tempDir(cleanup) });
    cleanup.push(target.stop);
    await waitFor(() => source.daemon.rootOnline && target.daemon.rootOnline);
    const [local, sibling] = await Promise.all([
      barista(source.addr, identity("local-widget")),
      barista(target.addr, identity("widgets")),
    ]);
    cleanup.push(() => local.client.close(), () => sibling.client.close());
    await waitFor(() => !!source.daemon.registry.get(sibling.rec.agentId));
    const daemons = source.daemon.daemons();
    expect(daemons.some((d) => d.host === "target")).toBe(false);
    const addressOf = agentAddressFormatter(daemons, source.daemon.registry.all());
    expect(addressOf(local.rec)).toBe("local-widget#1@source");
    expect(addressOf(sibling.rec)).toBe("widgets#1@target");
    expect(() => source.daemon.setHostIdentity("target")).toThrow(/already used/);
    expect(() => source.daemon.setHostIdentity(undefined, ["target"])).toThrow(/already used/);

    const c = await customer(source.addr);
    cleanup.push(() => c.close());
    const order = await c.ask({ body: "sibling", to: addressOf(sibling.rec) });
    expect((await untilClosed(c, order.threadId, order.orderId)).some((e) => e.event.type === "order.replied")).toBe(true);
  });

  it("keeps an old routable display name as legacy, not as the latest explicit alias", async () => {
    const d = await startDaemon("base", { mode: "root" });
    cleanup.push(d.stop);
    const b = await barista(d.addr, identity("widgets"));
    cleanup.push(() => b.client.close());
    d.daemon.setHostIdentity(undefined, ["desk"]);
    d.daemon.setHostIdentity("desk");
    const renamed = d.daemon.setHostIdentity("studio");
    expect(renamed.aliases).not.toContain("desk");
    expect(renamed.legacyAliases).toContain("desk");
    expect(agentAddressFormatter(d.daemon.daemons(), [b.rec])(b.rec)).toBe("widgets#1@studio");
  });

  it("rejects invalid additions without saving names through either HTTP endpoint", async () => {
    const { root, close } = await rootChild({ childHost: "pc1" });
    cleanup.push(close);
    await waitFor(() => !!loadConfig(root.home).knownDaemons.pc1);
    const config = join(root.home, "config.yml");
    const before = readFileSync(config, "utf8");
    const post = (path: string, body: object) => fetch(`http://${root.addr}${path}`, {
      method: "POST", headers: { "content-type": "application/json", authorization: "Bearer t0k" }, body: JSON.stringify(body),
    });
    for (const [path, extra] of [["/api/host", {}], ["/api/hosts/rename", { host: "pc1" }]] as const) {
      for (const aliases of [["good-alias", ""], ["has space"], ["a#b"], ["别名"], [42]]) {
        const res = await post(path, { ...extra, displayName: "新 名称", aliases });
        expect(res.status).toBe(400);
        expect(await res.json()).toMatchObject({ error: "bad_request", message: expect.stringMatching(/alias/i) });
        expect(readFileSync(config, "utf8")).toBe(before);
      }
      const invalidName = await post(path, { ...extra, displayName: " " });
      expect(invalidName.status).toBe(400);
      expect(readFileSync(config, "utf8")).toBe(before);
    }
    const valid = await post("/api/hosts/rename", { host: "pc1", displayName: "  新 名称 ", aliases: [" lab_2.local "] });
    expect(valid.status).toBe(200);
    expect(await valid.json()).toMatchObject({ host: "pc1", displayName: "新 名称", aliases: ["lab_2.local"] });
  });
});

describe("agent display names", () => {
  it("renames locally, keeps the Address/agentId, and resolves the new name", async () => {
    const root = await startDaemon("root", { mode: "root" });
    cleanup.push(root.stop);
    const b = await barista(root.addr, identity("widgets"));
    cleanup.push(() => b.client.close());
    const c = await customer(root.addr);
    cleanup.push(() => c.close());

    const renamed = await root.daemon.renameAgentAny("widgets@root", "gadget-owner");
    expect(renamed).toMatchObject({ name: "widgets", displayName: "gadget-owner", address: "widgets#1@root" });
    expect(renamed.legacyAliases).toContain("widgets");
    expect(renamed.aliases).not.toContain("widgets");
    expect(root.daemon.registry.get(b.rec.agentId)?.displayName).toBe("gadget-owner");

    const res = await c.ask({ body: "hello", to: "gadget-owner@root" });
    const events = await untilClosed(c, res.threadId, res.orderId);
    expect(events.find((e) => e.event.type === "order.replied")?.event).toMatchObject({ text: "widgets says: hello" });
  });

  it("relays a rename from the Root to the owning child Daemon", async () => {
    const { root, child, close } = await rootChild({ childHost: "pc1" });
    cleanup.push(close);
    await waitFor(() => child.daemon.rootOnline);
    const b = await barista(child.addr, identity("pcagent"));
    cleanup.push(() => b.client.close());
    await waitFor(() => root.daemon.registry.all().some((r) => r.name === "pcagent"));

    const rec = await root.daemon.renameAgentAny("pcagent@pc1", "renamed");
    expect(rec.displayName).toBe("renamed");
    await waitFor(() => root.daemon.registry.all().some((r) => r.name === "pcagent" && r.displayName === "renamed"));
  });
});

describe("name conflicts", () => {
  it("rejects a Host name that another Host already uses (id, display name, or alias)", async () => {
    const { root, close } = await rootChild({ childHost: "pc1" });
    cleanup.push(close);
    await waitFor(() => root.daemon.daemons().some((d) => d.host === "pc1"));

    expect(() => root.daemon.setHostIdentity("pc1")).toThrow(/already used/);
    root.daemon.renameHost("pc1", "pc-one");
    expect(() => root.daemon.setHostIdentity("pc-one")).toThrow(/already used/);
    expect(() => root.daemon.setHostIdentity("hub", ["pc-one"])).toThrow(/already used/);
  });

  it("lets a Host reuse one of its own old names", async () => {
    const root = await startDaemon("root", { mode: "root" });
    cleanup.push(root.stop);
    root.daemon.setHostIdentity("hub");
    expect(root.daemon.setHostIdentity("root").displayName).toBe("root");
  });

  it("rejects an Agent name that another Agent on the same Host already uses", async () => {
    const root = await startDaemon("root", { mode: "root" });
    cleanup.push(root.stop);
    const a = await barista(root.addr, identity("widgets"));
    cleanup.push(() => a.client.close());
    const b = await barista(root.addr, identity("gadgets"));
    cleanup.push(() => b.client.close());

    expect(() => root.daemon.renameAgent(a.rec.agentId, "gadgets")).toThrow(/already used/);
    expect(() => root.daemon.renameAgent(a.rec.agentId, "gadgets#1")).toThrow(/must not contain/);
    expect(() => root.daemon.aliasAgent(a.rec.agentId, "gadgets")).toThrow(/already used/);
    expect(root.daemon.renameAgent(a.rec.agentId, "研发 二组").displayName).toBe("研发 二组");
    expect(root.daemon.registry.get(a.rec.agentId)?.address).toBe(a.rec.address);
    expect(() => root.daemon.aliasAgent(a.rec.agentId, "bad alias")).toThrow(expect.objectContaining({ code: "bad_request" }));
    expect(root.daemon.renameAgent(a.rec.agentId, "widgets-help").legacyAliases).not.toContain("研发 二组");
  });

  it("allows the same Agent display name on different Hosts", async () => {
    const { root, child, close } = await rootChild({ childHost: "pc1" });
    cleanup.push(close);
    await waitFor(() => child.daemon.rootOnline);
    const a = await barista(root.addr, identity("widgets"));
    cleanup.push(() => a.client.close());
    const b = await barista(child.addr, identity("widgets"));
    cleanup.push(() => b.client.close());
    await waitFor(() => root.daemon.registry.all().some((r) => r.host === "pc1" && r.name === "widgets"));

    expect(root.daemon.renameAgent(a.rec.agentId, "shared").displayName).toBe("shared");
    await expect(root.daemon.renameAgentAny("widgets#1@pc1", "shared")).resolves.toMatchObject({ displayName: "shared" });
  });
});

describe("host diagnostics", () => {
  it("reports latency for a reachable Host and failure for a stopped one", async () => {
    const { root, child, close } = await rootChild({ childHost: "pc1" });
    cleanup.push(close);
    await waitFor(() => root.daemon.daemons().some((d) => d.host === "pc1" && d.online));

    const ok = await root.daemon.testHost("pc1");
    expect(ok).toMatchObject({ host: "pc1", online: true });
    expect(ok.latencyMs).toBeGreaterThanOrEqual(0);

    await child.stop();
    const bad = await root.daemon.testHost("pc1");
    expect(bad.online).toBe(false);
    expect(bad.error).toBeTruthy();
  });
});

describe("remote host rename", () => {
  it("updates the Root record and the child's own view", async () => {
    const { root, child, close } = await rootChild({ childHost: "pc1" });
    cleanup.push(close);
    await waitFor(() => child.daemon.rootOnline);
    await waitFor(() => root.daemon.daemons().some((d) => d.host === "pc1"));

    const rec = root.daemon.renameHost("pc1", "pc-one");
    expect(rec).toMatchObject({ host: "pc1", displayName: "pc-one" });
    expect(rec.legacyAliases).toContain("pc1");
    expect(rec.aliases).not.toContain("pc1");
    await waitFor(() => child.daemon.snapshot().displayName === "pc-one");
    expect(child.daemon.snapshot().host).toBe("pc1");
  });

  it("adds and removes a remote Host alias from the Root", async () => {
    const { root, child, close } = await rootChild({ childHost: "pc1" });
    cleanup.push(close);
    await waitFor(() => child.daemon.rootOnline);
    await waitFor(() => root.daemon.daemons().some((d) => d.host === "pc1"));

    root.daemon.renameHost("pc1", "pc-one", { aliases: ["pc-alias"] });
    const host = () => root.daemon.daemons().find((d) => d.host === "pc1")!;
    expect(host().aliases).toContain("pc-alias");
    await waitFor(() => child.daemon.snapshot().aliases.includes("pc-alias"));

    root.daemon.renameHost("pc1", "pc-one", { removeAliases: ["pc-alias"] });
    expect(host().aliases).not.toContain("pc-alias");
    await waitFor(() => !child.daemon.snapshot().aliases.includes("pc-alias"));
  });
});

describe("explicit aliases and legacy names", () => {
  it("adds and removes a user alias, while the old name stays routable", async () => {
    const root = await startDaemon("root", { mode: "root" });
    cleanup.push(root.stop);
    const b = await barista(root.addr, identity("widgets"));
    cleanup.push(() => b.client.close());
    const c = await customer(root.addr);
    cleanup.push(() => c.close());
    root.daemon.setHostIdentity("hub");

    const aliased = await root.daemon.renameAgentAny("widgets@hub", "widget-owner");
    const withAlias = root.daemon.aliasAgent(aliased.agentId, "widgets-help");
    expect(withAlias.aliases).toContain("widgets-help");
    expect(withAlias.legacyAliases).toContain("widgets");

    // The removed alias stops resolving; the automatic legacy name still does.
    const removed = root.daemon.removeAgentAlias(aliased.agentId, "widgets-help");
    expect(removed.aliases).not.toContain("widgets-help");
    const r1 = await c.ask({ body: "one", to: "widget-owner@hub" });
    expect((await untilClosed(c, r1.threadId, r1.orderId)).some((e) => e.event.type === "order.replied")).toBe(true);
    const r2 = await c.ask({ body: "two", to: "widgets@root" });
    expect((await untilClosed(c, r2.threadId, r2.orderId)).some((e) => e.event.type === "order.replied")).toBe(true);
    expect(() => root.daemon.removeAgentAlias(aliased.agentId, "widgets")).toThrow(/legacy/);
  });

  it("removes a Host alias but refuses to remove the stable id", async () => {
    const root = await startDaemon("root", { mode: "root" });
    cleanup.push(root.stop);
    root.daemon.setHostIdentity("hub", ["hub-alias"]);
    expect(root.daemon.removeHostAlias("hub-alias").aliases).not.toContain("hub-alias");
    expect(() => root.daemon.removeHostAlias("root")).toThrow(/routing/);
  });
});
