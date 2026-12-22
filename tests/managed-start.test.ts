import { appendFileSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { awaitManagedStart, startupReason, stdoutLogMark } from "../packages/cli/src/context.ts";

// Round 164: install, start and restart through the autostart job report the daemon's own reason as soon as
// it printed one, instead of waiting out the timeout and pointing at a log path.
describe("managed start outcome", () => {
  it("reads only the daemon's lines written after the mark", () => {
    const home = mkdtempSync(join(tmpdir(), "cafe-managed-"));
    const file = join(home, "daemon.stdout.log");
    writeFileSync(file, "cafe: an old failure\n");
    const mark = stdoutLogMark(home);
    expect(mark).toEqual({ file, from: 21 });
    expect(startupReason(file, mark.from)).toBeUndefined();
    appendFileSync(file, "(node:1) a warning\ncafe: port 4777 is already in use (another program)\n");
    expect(startupReason(file, mark.from)).toEqual({ message: "port 4777 is already in use (another program)" });
    expect(stdoutLogMark(join(home, "missing"))).toEqual({ file: join(home, "missing", "daemon.stdout.log"), from: 0 });
  });

  it("stops waiting once the daemon said why it cannot start, and says the job keeps trying", async () => {
    const home = mkdtempSync(join(tmpdir(), "cafe-managed-"));
    const mark = stdoutLogMark(home);
    writeFileSync(mark.file, "cafe: port 4777 is already in use\n");
    const started = Date.now();
    const error = await awaitManagedStart(home, mark, "installed /x/dev.cafe.daemon.plist", async () => false).catch((e) => e);
    expect(Date.now() - started).toBeLessThan(2000);
    expect(error).toMatchObject({ code: "daemon_not_started" });
    expect(error.message).toMatch(/^installed \/x\/dev\.cafe\.daemon\.plist, but the daemon could not start: port 4777 is already in use\n/);
    expect(error.message).toMatch(/tries again every 10 s, so it starts by itself once that is fixed \(cafe daemon uninstall stops the retries\)/);
    expect(error.message).toContain(join(home, "daemon.log"));
  });

  it("keeps the repair step with its own startup failure, not an older failure", async () => {
    const home = mkdtempSync(join(tmpdir(), "cafe-managed-"));
    const mark = stdoutLogMark(home);
    writeFileSync(mark.file, "cafe: an older error\nnext: an unrelated fix\ncafe: bad_config: token is missing\nnext: restore the hub's token\n");
    const error = await awaitManagedStart(home, mark, "started", async () => false).catch((e) => e);
    expect(error.message).toContain("bad_config: token is missing");
    expect(error.message).toContain("next: restore the hub's token");
    expect(error.message).not.toContain("an unrelated fix");
  });

  it("reads failure advice written during the last health probe", async () => {
    const home = mkdtempSync(join(tmpdir(), "cafe-managed-"));
    const mark = stdoutLogMark(home);
    const oldBudget = process.env.CAFE_DAEMON_START_WAIT_MS;
    process.env.CAFE_DAEMON_START_WAIT_MS = "30";
    let probes = 0;
    try {
      await expect(awaitManagedStart(home, mark, "started", async () => {
        if (++probes === 2) writeFileSync(mark.file, "cafe: bad_config: token is missing\nnext: restore the hub's token\n");
        return false;
      })).rejects.toThrow("next: restore the hub's token");
    } finally {
      if (oldBudget === undefined) delete process.env.CAFE_DAEMON_START_WAIT_MS;
      else process.env.CAFE_DAEMON_START_WAIT_MS = oldBudget;
    }
  });

  it("keeps waiting when the job's daemon lost the lease to another daemon of this Home", async () => {
    const home = mkdtempSync(join(tmpdir(), "cafe-managed-"));
    const mark = stdoutLogMark(home);
    writeFileSync(mark.file, `cafe: another cafe daemon is already running for ${home}\n`);
    writeFileSync(join(home, "daemon.lock"), String(process.pid));
    let calls = 0;
    await expect(awaitManagedStart(home, mark, "started", async () => ++calls > 3)).resolves.toBeUndefined();
    expect(calls).toBeGreaterThan(3);
  });

  it("returns once the daemon answers", async () => {
    const home = mkdtempSync(join(tmpdir(), "cafe-managed-"));
    let calls = 0;
    await expect(awaitManagedStart(home, stdoutLogMark(home), "installed", async () => ++calls > 2)).resolves.toBeUndefined();
  });
});
