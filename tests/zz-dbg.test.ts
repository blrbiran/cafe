import { mkdtempSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "vitest";
import { Store } from "../packages/daemon/src/store.ts";
const at = 1_735_689_600_000;
const env = (when: number, event: any) => ({ eventId: `${event.type}-${when}`, threadId: "marker-thread", orderId: "marker-order", host: "h1", at: when, event });
describe("dbg", () => {
  it("x", () => {
    const dir = mkdtempSync(join(tmpdir(), "cafe-dbg-"));
    const store = new Store(join(dir, "db"));
    let n = 0;
    for (const options of [{ malformed: true }, { trailingLf: false }]) {
      const file = join(dir, `journal-${++n}.jsonl`);
      let text = [env(at + 1, { type: "order.reported", agentId: "agent", text: "done" }), env(at + 2, { type: "order.replied", agentId: "agent", final: true, text: "answer" })].map((r) => JSON.stringify(r)).join("\n");
      if ((options as any).malformed) text = `${text}\n{not json`;
      writeFileSync(file, text);
      console.log("opt", JSON.stringify(options), "1st", JSON.stringify(store.readOrderResultMarkers(file, "marker-order")));
      console.log("opt", JSON.stringify(options), "2nd", JSON.stringify(store.readOrderResultMarkers(file, "marker-order")));
      console.log("rows", JSON.stringify((store as any).db.prepare("SELECT thread_id, seq, event_id, type, final_answer FROM events").all()));
      console.log("je", JSON.stringify((store as any).db.prepare("SELECT thread_id, export_seq, imported_signature, exported_signature FROM journal_export").all()));
      console.log("tail", JSON.stringify(readFileSync(file, "utf8").slice(-16)));
    }
  });
});
