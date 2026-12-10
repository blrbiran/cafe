import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "../packages/daemon/src/store.ts";
import { closed, envelope, heartbeat, replied, type EventInput } from "./fixtures/envelopes.ts";
import { openStore } from "./harness/store.ts";

// #67: indexEvent wrote a `search_indexed` row for every event, heartbeats included — 2.9–4.6× the
// cost of the JSONL append itself, for text nobody can search.
const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});
function store(): Store {
  const d = mkdtempSync(join(tmpdir(), "cafe-idx-"));
  dirs.push(d);
  return openStore(d);
}

const at = Date.now();
const env = (id: string, event: EventInput) => envelope(event, { eventId: id, host: "root", at });
const reply = (id: string, text: string) => env(id, replied(text));

describe("search index skips events with no text (#67)", () => {
  it("does not index heartbeats, acks or closes", () => {
    const s = store();
    s.search.indexEvent(env("h1", heartbeat()), (x) => x);
    s.search.indexEvent(env("a1", { type: "order.acked", agentId: "a" }), (x) => x);
    s.search.indexEvent(env("c1", closed()), (x) => x);
    expect(s.search.countIndexed()).toBe(0);
    expect(s.search.isIndexed("h1")).toBe(false);
  });

  it("still indexes questions and replies, and stays idempotent", () => {
    const s = store();
    s.searchAddressOf = (x) => x;
    // The index is a projection of `events`; an indexed row is always also an event row (#319 v18 §3.C).
    const file = s.threadFile("t1", at);
    s.appendEvent(file, reply("r1", "the brown fox"));
    s.search.indexEvent(reply("r1", "the brown fox"), (x) => x);
    s.search.indexEvent(reply("r1", "the brown fox"), (x) => x);
    expect(s.search.countIndexed()).toBe(1);
    expect(s.search.searchIndex("brown fox", 10).hits).toHaveLength(1);
    expect(s.search.searchIndex("brown fox", 10).hits[0]).toMatchObject({ eventId: "r1", threadId: "t1" });
  });
});