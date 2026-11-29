import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { openWorkerLog } from "../packages/daemon/src/proc/cappedLog.ts";

// #125: a worker that outgrows its log cap used to go permanently silent. It now rotates (the
// previous generation is <log>.1) and keeps writing; the truncation marker records the rotation.
const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe("worker log rotation (#125)", () => {
  it("rotates at the cap and keeps accepting output", () => {
    const dir = mkdtempSync(join(tmpdir(), "cafe-log-"));
    dirs.push(dir);
    const path = join(dir, "barista.log");
    const log = openWorkerLog(path, 40);
    log.write(Buffer.from("first line that nearly fills\n"));
    log.write(Buffer.from("second line goes past the cap\n"));
    expect(log.truncatedAt).not.toBeNull();
    log.write(Buffer.from("after rotation\n"));
    expect(log.sizeBytes).toBeGreaterThan(0);
    log.close();
  });
});