import { spawn } from "node:child_process";
import { once } from "node:events";
import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { describe, expect, it } from "vitest";
import { acquireWriterLease } from "../packages/daemon/src/writer-lease.ts";
import { tempDir, useCleanup } from "./helpers.ts";

const claimed = { phase: "claimed", bootId: "candidate" };
const activated = { phase: "normal", receipt: { bootId: "candidate" } };

describe("B2 control-record publication at process exit", () => {
  const cleanup = useCleanup();

  it.each([
    ["before-rename", claimed],
    ["before-directory-sync", activated],
    ["before-ack", activated],
  ])("recovers the complete record after %s", async (point, expected) => {
    const home = tempDir(cleanup, "cafe-b2-record-");
    const directory = join(home, "maintenance");
    mkdirSync(directory);
    const state = join(directory, "state.json");
    writeFileSync(state, JSON.stringify(claimed), { flag: "wx" });
    const readState = () => JSON.parse(readFileSync(state, "utf8"));

    const child = spawn(process.execPath, [join(import.meta.dirname, "fixtures/b2-record-writer.ts"), home, point]);
    const exited = once(child, "close");
    const output = createInterface({ input: child.stdout });
    let errorOutput = "";
    child.stderr.on("data", (chunk) => { errorOutput += String(chunk); });
    cleanup.push(async () => {
      child.kill("SIGKILL");
      await exited.catch(() => undefined);
      output.close();
    });
    const observed = await Promise.race([
      once(output, "line", { signal: AbortSignal.timeout(10_000) }).then(([line]) => String(line)),
      exited.then(([code, signal]) => `exited (${code ?? signal}): ${errorOutput}`),
    ]);
    expect(observed).toBe(point);
    const competingLease = acquireWriterLease(home);
    competingLease?.();
    expect(competingLease).toBeUndefined();
    expect(child.kill("SIGKILL")).toBe(true);
    expect(await exited).toEqual([null, "SIGKILL"]);
    const recoveredLease = acquireWriterLease(home);
    expect(recoveredLease).toBeTypeOf("function");
    try {
      expect(readState()).toEqual(expected);
      if (point === "before-directory-sync") {
        const fd = openSync(directory, "r");
        try { fsyncSync(fd); } finally { closeSync(fd); }
        expect(readState()).toEqual(activated);
      }
    } finally {
      recoveredLease?.();
    }
  });
});
