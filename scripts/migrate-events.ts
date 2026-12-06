#!/usr/bin/env node
// Round 84 T5 (#319 P2): import a home's JSONL journals into the `events` authority.
//
// Safety: refuses any home it did not itself create unless `--home <path>` is passed explicitly, and
// always requires the daemon to be stopped (it takes the writer lease). It never rewrites or deletes
// a journal; a Thread that does not import cleanly stays on the jsonl authority and is reported.
//
//   node scripts/migrate-events.ts --home /path/to/home [--repair-tail] [--json]
import { realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { acquireWriterLease } from "../packages/daemon/src/writer-lease.ts";
import { Store } from "../packages/daemon/src/store.ts";
import { migrateAllThreads } from "../packages/daemon/src/events-migration.ts";

const args = process.argv.slice(2);
const homeArg = args.includes("--home") ? args[args.indexOf("--home") + 1] : undefined;
const json = args.includes("--json");
if (!homeArg) {
  // Only an isolated scratch home is safe to default to; never touch ~/.cafe implicitly.
  const scratch = realpathSync(tmpdir());
  console.error(`refusing to migrate without --home (a scratch home under ${scratch} is the only safe default). Pass --home <path> for a specific home.`);
  process.exit(2);
}
const release = acquireWriterLease(homeArg);
if (!release) {
  console.error(`another daemon holds the writer lease for ${homeArg}; stop it first`);
  process.exit(3);
}
try {
  const store = new Store(homeArg, { authority: "sqlite" });
  try {
    const result = migrateAllThreads(store, { log: (m) => (json ? console.error(m) : console.log(m)) });
    if (json) console.log(JSON.stringify(result));
    else {
      console.log(`migrated ${result.migrated}, skipped ${result.skipped} (already sqlite), failed ${result.failed.length}`);
      for (const f of result.failed.slice(0, 20)) console.log(`  ${f.threadId}: ${f.reason} at line ${f.line} (byte ${f.byte}) — ${f.detail}`);
    }
    process.exitCode = result.failed.length ? 1 : 0;
  } finally {
    store.close();
  }
} finally {
  release();
}