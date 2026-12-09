import { describe, expect, it } from "vitest";
import { Peer, type OutboundGate } from "@cafe/protocol/peer";

/**
 * #319 v16 §4.4 (rev.2 MINOR 1) and §3.2 (rev.3 MINOR 7): the three `Peer` primitives log shipping
 * needs — a request handler that answers in the step that changes the sender's state, a response
 * callback that runs in wire order, and a frame queued behind everything the group held.
 */
function socket() {
  const sent: string[] = [];
  return { sent, socket: { send: (data: string) => { sent.push(data); }, close: () => {} } };
}

describe("Peer primitives for log shipping (#319 v16)", () => {
  it("handleSync answers in the same synchronous step, with no microtask in between", () => {
    const { sent, socket: s } = socket();
    const peer = new Peer(s);
    let state = "catchup";
    peer.handleSync("log/page", (params, _peer, reply) => {
      state = "live";
      reply({ after: params.after, upTo: 7 });
    });
    void peer.receive(JSON.stringify({ id: 1, method: "log/page", params: { after: 3 } }));
    // Synchronously: no await between the state change and the response on the wire.
    expect(state).toBe("live");
    expect(sent.map((f) => JSON.parse(f))).toEqual([{ id: 1, result: { after: 3, upTo: 7 } }]);
  });

  it("handleSync can reply with a result encoded once, and reports a thrown error", () => {
    const { sent, socket: s } = socket();
    const peer = new Peer(s);
    peer.handleSync("raw", (_p, _peer, reply) => reply.raw(`{"entries":[{"env":{"a":1}}]}`));
    peer.handleSync("bad", () => { throw Object.assign(new Error("nope"), { code: "bad_request" }); });
    void peer.receive(JSON.stringify({ id: 1, method: "raw", params: {} }));
    void peer.receive(JSON.stringify({ id: 2, method: "bad", params: {} }));
    expect(sent.map((f) => JSON.parse(f))).toEqual([
      { id: 1, result: { entries: [{ env: { a: 1 } }] } },
      { id: 2, error: { code: "bad_request", message: "nope" } },
    ]);
  });

  it("a deferred handleSync reply is sent when the handler calls it later, once", async () => {
    const { sent, socket: s } = socket();
    const peer = new Peer(s);
    let later: ((r: unknown) => void) | undefined;
    peer.handleSync("wait", (_p, _peer, reply) => { later = reply; });
    void peer.receive(JSON.stringify({ id: 4, method: "wait", params: {} }));
    expect(sent).toEqual([]);
    later!({ ok: true });
    later!({ ok: false });
    expect(sent.map((f) => JSON.parse(f))).toEqual([{ id: 4, result: { ok: true } }]);
  });

  it("requestSync runs its callback inside receive(), before a frame that follows on the wire", () => {
    const { sent, socket: s } = socket();
    const peer = new Peer(s);
    const order: string[] = [];
    peer.requestSync("log/page", { after: 0 }, (error, result) => order.push(error ? `error:${error.message}` : `page:${(result as { upTo: number }).upTo}`), 0);
    peer.on("log/append", () => { order.push("append"); });
    const { id } = JSON.parse(sent[0]!) as { id: number };
    void peer.receive(JSON.stringify({ id, result: { upTo: 9 } }));
    void peer.receive(JSON.stringify({ method: "log/append", params: {} }));
    expect(order).toEqual(["page:9", "append"]);
  });

  it("requestSync reports an error response, a timeout and a closed link", async () => {
    const { sent, socket: s } = socket();
    const peer = new Peer(s);
    const got: string[] = [];
    peer.requestSync("a", {}, (error) => got.push(`a:${(error as { code?: string })?.code}`), 0);
    const { id } = JSON.parse(sent[0]!) as { id: number };
    void peer.receive(JSON.stringify({ id, error: { code: "mode_mismatch", message: "x" } }));
    peer.requestSync("b", {}, (error) => got.push(`b:${(error as { code?: string })?.code}`), 5);
    await new Promise((r) => setTimeout(r, 20));
    peer.requestSync("c", {}, (error) => got.push(`c:${(error as { code?: string })?.code}`), 0);
    peer.closed();
    peer.requestSync("d", {}, (error) => got.push(`d:${(error as { code?: string })?.code}`), 0);
    expect(got).toEqual(["a:mode_mismatch", "b:timeout", "c:closed", "d:closed"]);
  });

  it("enqueueAfterCommit queues behind the held frames, after a pending batch, whether or not the gate holds", () => {
    const { sent, socket: s } = socket();
    const peer = new Peer(s);
    const outbox: Array<() => void> = [];
    let held = true;
    const gate: OutboundGate = { held: () => held, defer: (send) => { outbox.push(send); } };
    peer.gate = gate;
    peer.notify("before", {});
    peer.notifyBatched("thread/events", `{"n":1}`);
    // The commit hook runs after `grouped` is cleared: the gate no longer says held.
    held = false;
    peer.enqueueAfterCommit(`{"method":"log/append","params":{}}`);
    expect(sent).toEqual([]);
    for (const send of outbox.splice(0)) send();
    expect(sent.map((f) => JSON.parse(f).method)).toEqual(["before", "thread/events", "log/append"]);
  });

  it("enqueueAfterCommit without a gate sends at once; on a closed peer it sends nothing", () => {
    const { sent, socket: s } = socket();
    const peer = new Peer(s);
    peer.enqueueAfterCommit(`{"method":"x"}`);
    expect(sent).toEqual([`{"method":"x"}`]);
    peer.closed();
    peer.enqueueAfterCommit(`{"method":"y"}`);
    expect(sent).toHaveLength(1);
  });
});
