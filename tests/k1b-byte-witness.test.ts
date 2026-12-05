import { mkdtempSync, writeFileSync, appendFileSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { expect, it } from "vitest";

const prior = Buffer.from('{"eventId":"prior-1","text":"旧轮"}\n');
const changedPrior = Buffer.from('{"eventId":"prior-2","text":"旧轮"}\n');
const next = Buffer.from('{"eventId":"create-1","text":"新轮🙂"}\n');

function journal(run: (file: string) => void) {
  const home = mkdtempSync(join(tmpdir(), "cafe-witness-bytes-"));
  try { run(join(home, "test-journal.jsonl")); }
  finally { rmSync(home, { recursive: true, force: true }); }
}

it("distinguishes exact new frames, zero bytes and both types of tear", async () => {
  const { prepareWitness, checkWitness } = await import("./fixtures/k1b-byte-witness.ts");
  for (const original of [null, prior]) {
    for (const [bytes, expected] of [
      [null, "unwritten"], [next, "complete"], [next.subarray(0, -1), "unknown"], [next.subarray(0, -4), "unknown"],
      [Buffer.from(next.toString().replace("create-1", "create-2")), "unknown"],
      [Buffer.concat([next, next]), "unknown"],
    ] as const) {
      journal((file) => {
        if (original) writeFileSync(file, original, { flag: "wx" });
        const w = prepareWitness(file, next);
        if (bytes) appendFileSync(file, bytes);
        expect(checkWitness(file, w)).toBe(expected);
      });
    }
  }
  journal((file) => {
    const w = prepareWitness(file, next);
    writeFileSync(file, "", { flag: "wx" });
    expect(checkWitness(file, w)).toBe("unknown");
  });
});

it("refuses equal-length prior rewrites and replacement files", async () => {
  const { prepareWitness, checkWitness } = await import("./fixtures/k1b-byte-witness.ts");
  for (const suffix of [Buffer.alloc(0), next]) {
    journal((file) => {
      writeFileSync(file, prior, { flag: "wx" });
      const w = prepareWitness(file, next);
      expect(changedPrior.length).toBe(prior.length);
      writeFileSync(file, Buffer.concat([changedPrior, suffix]), { flag: "r+" });
      expect(checkWitness(file, w)).toBe("unknown");
    });
  }
  journal((file) => {
    writeFileSync(file, prior, { flag: "wx" });
    const w = prepareWitness(file, next);
    renameSync(file, `${file}.original`);
    writeFileSync(file, Buffer.concat([prior, next]), { flag: "wx" });
    expect(checkWitness(file, w)).toBe("unknown");
  });
});

it("refuses excessive or partial pre-existing frames before reserving", async () => {
  const { prepareWitness } = await import("./fixtures/k1b-byte-witness.ts");
  journal((file) => {
    expect(() => prepareWitness(file, Buffer.alloc(65_537, 10))).toThrow(/frame/);
    writeFileSync(file, prior.subarray(0, -1), { flag: "wx" });
    expect(() => prepareWitness(file, next)).toThrow(/anchor/);
  });
  journal((file) => {
    writeFileSync(file, Buffer.concat([Buffer.alloc(65_536, 0x61), Buffer.from("\n")]), { flag: "wx" });
    expect(() => prepareWitness(file, next)).toThrow(/anchor/);
  });
});
