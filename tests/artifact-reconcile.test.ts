import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { Store } from "../packages/daemon/src/store.ts";

// #186: a blob whose database row is gone (a restored backup, a manual DELETE) stayed on disk
// forever, and an artifacts directory with no rows was invisible. This reconciliation reports both
// so `cafe doctor`/gc can act; it never deletes.
const temp = () => mkdtempSync(join(tmpdir(), "cafe-artifacts-"));

describe("orphan artifact reconciliation (#186)", () => {
  it("lists a thread artifact whose blob is missing", () => {
    const store = new Store(temp());
    store.putThread({
      threadId: "t1", orderId: "o1", kind: "order", from: { id: "x", address: "x@h", host: "h" },
      targets: [], status: "done", summary: "s", summaryTurn: 1, createdAt: 1, file: "/t1.jsonl",
      turns: 1, replies: [], declines: [],
    } as never);
    store.artifacts.put({ id: "a1", threadId: "t1", host: "h", name: "a.txt", mime: "text/plain", size: 3, sha256: "x", createdAt: 1 });
    const report = store.artifacts.reconcile((a) => join(temp(), `${a.id}-${a.name}`));
    expect(report.missingBlob.map((a) => a.id)).toEqual(["a1"]);
  });

  it("reports no drift when the blob exists", () => {
    const store = new Store(temp());
    store.putThread({
      threadId: "t1", orderId: "o1", kind: "order", from: { id: "x", address: "x@h", host: "h" },
      targets: [], status: "done", summary: "s", summaryTurn: 1, createdAt: 1, file: "/t1.jsonl",
      turns: 1, replies: [], declines: [],
    } as never);
    store.artifacts.put({ id: "a1", threadId: "t1", host: "h", name: "a.txt", mime: "text/plain", size: 3, sha256: "x", createdAt: 1 });
    const report = store.artifacts.reconcile(() => "/definitely/present", () => true);
    expect(report.missingBlob).toEqual([]);
  });
});