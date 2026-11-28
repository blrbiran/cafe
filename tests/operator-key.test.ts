import { chmodSync, mkdtempSync, readFileSync, statSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { startDaemon } from "./helpers.ts";

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => { while (cleanup.length) await cleanup.pop()!(); });

const rotate = (addr: string, headers: Record<string, string>) =>
  fetch(`http://${addr}/api/operator/rotate`, { method: "POST", headers });

describe("operator key recovery (#216)", () => {
  it("tightens a loose operator key instead of refusing to start", async () => {
    const home = mkdtempSync(join(tmpdir(), "cafe-operator-mode-"));
    cleanup.push(() => rmSync(home, { recursive: true, force: true }));
    const first = await startDaemon("operator-mode", { home, mode: "root" });
    await first.stop();
    chmodSync(join(home, "operator.key"), 0o644);
    const second = await startDaemon("operator-mode", { home, mode: "root" });
    cleanup.push(second.stop);
    expect(statSync(join(home, "operator.key")).mode & 0o777).toBe(0o600);
  });

  it("rotates with the current key and resets only when explicit", async () => {
    const d = await startDaemon("operator-rotate", { mode: "root" });
    cleanup.push(d.stop);
    const path = join(d.home, "operator.key");
    const oldKey = readFileSync(path, "utf8").trim();

    expect((await rotate(d.addr, { "x-cafe-operator-key": "0".repeat(64) })).status).toBe(400);
    expect((await rotate(d.addr, { "x-cafe-operator-key": oldKey })).status).toBe(200);
    const newKey = readFileSync(path, "utf8").trim();
    expect(newKey).not.toBe(oldKey);
    expect(d.daemon.verifyOperatorCredential(oldKey)).toBe(false);
    expect(d.daemon.verifyOperatorCredential(newKey)).toBe(true);

    expect((await rotate(d.addr, { "x-cafe-operator-key": newKey, "x-cafe-operator-reset": "0" })).status).toBe(200);
    const third = readFileSync(path, "utf8").trim();
    expect(third).not.toBe(newKey);

    // A missing key with an existing digest fails closed unless reset is explicit.
    rmSync(path);
    expect((await rotate(d.addr, { "x-cafe-operator-reset": "0" })).status).toBe(400);
    expect((await rotate(d.addr, { "x-cafe-operator-reset": "1" })).status).toBe(200);
    expect(d.daemon.verifyOperatorCredential(readFileSync(path, "utf8").trim())).toBe(true);
  });
});
