import { closeSync, fsyncSync, openSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { acquireWriterLease } from "../../packages/daemon/src/writer-lease.ts";

// The test coordinator owns this synthetic Home. This process models only receipt publication.
const [, , home, pause] = process.argv;
if (!home || !["before-rename", "before-directory-sync", "before-ack"].includes(pause ?? "")) {
  throw new Error("expected a fixture Home and a publication breakpoint");
}
const release = acquireWriterLease(home);
if (!release) throw new Error("the fixture could not acquire the writer lease");

function breakpoint(point: string): void {
  if (point !== pause) return;
  writeFileSync(1, `${point}\n`);
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10_000);
  throw new Error(`the fixture was not stopped at ${point}`);
}

try {
  const directory = join(home, "maintenance");
  const temp = join(directory, "state.next");
  const file = openSync(temp, "wx", 0o600);
  try {
    writeFileSync(file, JSON.stringify({ phase: "normal", receipt: { bootId: "candidate" } }));
    fsyncSync(file);
  } finally {
    closeSync(file);
  }
  breakpoint("before-rename");
  renameSync(temp, join(directory, "state.json"));
  breakpoint("before-directory-sync");
  const parent = openSync(directory, "r");
  try { fsyncSync(parent); } finally { closeSync(parent); }
  breakpoint("before-ack");
} finally {
  release();
}
