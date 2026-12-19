import { describe, expect, it } from "vitest";
import { barista, customer, identity, startDaemon, untilClosed, useCleanup } from "./helpers.ts";
import { askerOf } from "../packages/web/src/outcome.ts";
import { dictFor } from "../packages/web/src/i18n.ts";

const cleanup = useCleanup();

describe("order provenance", () => {
  it("marks a registered Agent's Order as relayed", async () => {
    const root = await startDaemon("root", { mode: "root" });
    cleanup.push(root.stop);
    const b = await barista(root.addr, identity("widgets"));
    cleanup.push(() => b.client.close());
    const a = await barista(root.addr, identity("asker", { description: "asks questions" }));
    cleanup.push(() => a.client.close());

    const res = await a.client.ask({ body: "please check the deploy", to: b.rec.address });
    await untilClosed(a.client, res.threadId, res.orderId);
    const meta = root.daemon.thread(res.threadId)!.meta;
    expect(meta.origin).toBe("agent");
    expect(meta.via?.address).toBe(a.rec.address);
    expect(meta.from.address).toBe(a.rec.address);
    expect(meta.provenanceVerified).toBe(true);
  });

  it("keeps an explicit origin and via from the caller", async () => {
    const root = await startDaemon("root", { mode: "root" });
    cleanup.push(root.stop);
    const b = await barista(root.addr, identity("widgets"));
    cleanup.push(() => b.client.close());
    const c = await customer(root.addr);
    cleanup.push(() => c.close());

    const res = await c.ask({ body: "relayed with a name", origin: "agent", via: { address: "claude#1@mac" } });
    await untilClosed(c, res.threadId, res.orderId);
    const meta = root.daemon.thread(res.threadId)!.meta;
    expect(meta.origin).toBe("agent");
    expect(meta.via).toEqual({ address: "claude#1@mac" });
    expect(meta.provenanceVerified).toBe(false);
    // No person's credential on this link: the relay stays a claim (Round 165).
    expect(meta.personSent).toBeUndefined();
    expect(askerOf(dictFor("en"), meta).verb).toBe("claimed relay (unverified)");
  });

  it("defaults a web Order to human with no via", async () => {
    const root = await startDaemon("root", { mode: "root" });
    cleanup.push(root.stop);
    const res = await root.daemon.createOrder({ body: "asked from the web", kind: "order", as: "web", origin: "human" });
    const meta = root.daemon.thread(res.threadId)!.meta;
    expect(meta.origin).toBe("human");
    expect(meta.via).toBeUndefined();
    expect(meta.provenanceVerified).toBe(false);
  });

  it("labels a claimed Agent relay as unverified in Web provenance", () => {
    const display = askerOf(dictFor("en"), {
      from: { address: "mcp@root" },
      origin: "agent",
      via: { address: "claimed-agent@remote" },
      provenanceVerified: false,
    });
    expect(display).toEqual({ who: "claimed-agent@remote", verb: "claimed relay (unverified)" });
  });

  // Round 165 walkthrough: every question a person's own Claude Code asked showed "claimed relay
  // (unverified)". Sent with the person's credential, the person is accountable; the agent is a description.
  it("an agent-run CLI with the person's own credential is a relay, not an unverified claim", async () => {
    const root = await startDaemon("root", { mode: "root" });
    cleanup.push(root.stop);
    const res = await fetch(`http://${root.addr}/api/orders`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-cafe-order-owner": "b".repeat(64) },
      body: JSON.stringify({ body: "where are the tests?", as: "claude-code", origin: "agent" }),
    }).then((r) => r.json()) as { threadId: string };
    const meta = root.daemon.thread(res.threadId)!.meta;
    expect(meta).toMatchObject({ origin: "agent", provenanceVerified: false, personSent: true });
    expect(askerOf(dictFor("en"), meta).verb).toBe("relayed");
  });
});
