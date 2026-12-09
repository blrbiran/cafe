import { describe, expect, it } from "vitest";
import { Peer } from "@cafe/protocol/peer";

const tick = () => new Promise<void>((resolve) => queueMicrotask(resolve));

describe("batched Host pushes (#319 v14 §3.C′)", () => {
  it("sends the items of one turn as one frame and keeps frame order on the link", async () => {
    const frames: string[] = [];
    const peer = new Peer({ send: (data: string) => { frames.push(data); }, close() {} });
    peer.notifyBatched("thread/events", JSON.stringify({ eventId: "a" }));
    peer.notifyBatched("thread/events", JSON.stringify({ eventId: "b" }));
    peer.notify("order/relay", { x: 1 });
    peer.notifyBatched("thread/events", JSON.stringify({ eventId: "c" }));
    await tick();
    expect(frames.map((f) => JSON.parse(f))).toEqual([
      { method: "thread/events", params: { events: [{ eventId: "a" }, { eventId: "b" }] } },
      { method: "order/relay", params: { x: 1 } },
      { method: "thread/events", params: { events: [{ eventId: "c" }] } },
    ]);
  });

  it("holds a batch behind the outbound gate like any other frame", async () => {
    const frames: string[] = [];
    const peer = new Peer({ send: (data: string) => { frames.push(data); }, close() {} });
    const held: Array<() => void> = [];
    let gated = true;
    peer.gate = { held: () => gated, defer: (fn) => { held.push(fn); } };
    peer.notifyBatched("thread/events", "{\"eventId\":\"a\"}");
    await tick();
    expect(frames).toEqual([]);
    gated = false;
    for (const fn of held.splice(0)) fn();
    expect(frames).toHaveLength(1);
  });
});
