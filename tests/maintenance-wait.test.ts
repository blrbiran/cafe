import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { acquireMaintenanceLock, maintenanceHeld } from "../packages/daemon/src/release/maintenance-lock.ts";

// Round 171 (#27 review C4/N1): while an update holds this Home's maintenance lock, a daemon starter
// (an implicit start, a TUI session's `daemon start --auto`) waits instead of bringing the old daemon
// back mid-update. The updater's own starts (`daemon run`, the job) are never held back.
const root = resolve(import.meta.dirname, "..");
const homes: string[] = [];
const kids: Array<{ kill(): void }> = [];
afterEach(() => {
  for (const k of kids.splice(0)) k.kill();
  for (const h of homes.splice(0)) rmSync(h, { recursive: true, force: true });
});

function home(): string {
  const h = mkdtempSync(join(tmpdir(), "cafe-maint-"));
  homes.push(h);
  return h;
}

async function freePort(): Promise<number> {
  const s = createServer();
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", () => r()));
  const port = (s.address() as { port: number }).port;
  await new Promise<void>((r) => s.close(() => r()));
  return port;
}

/** Another process that holds the maintenance lock until killed; resolves once it holds it. */
async function holder(h: string): Promise<void> {
  const code = `import { acquireMaintenanceLock } from ${JSON.stringify(join(root, "packages/daemon/src/release/maintenance-lock.ts"))};
acquireMaintenanceLock(${JSON.stringify(h)}); process.stdout.write("held\\n"); setInterval(() => {}, 1000);`;
  const kid = spawn(process.execPath, ["--input-type=module", "-e", code], { stdio: ["ignore", "pipe", "inherit"] });
  kids.push(kid);
  await new Promise<void>((r) => kid.stdout.on("data", (d: Buffer) => d.toString().includes("held") && r()));
}

describe("daemon starters wait for maintenance", () => {
  it("is held only by another process", async () => {
    const h = home();
    expect(maintenanceHeld(h)).toBe(false);
    const release = acquireMaintenanceLock(h);
    expect(maintenanceHeld(h)).toBe(false); // this process's own update never waits for itself
    release();
    await holder(h);
    expect(maintenanceHeld(h)).toBe(true);
  });

  it("an implicit start waits, then refuses with daemon_updating while the update still runs", async () => {
    const h = home();
    writeFileSync(join(h, "config.yml"), `port: ${await freePort()}\nsecurity:\n  mode: plaintext\n`);
    await holder(h);
    const env: Record<string, string | undefined> = { ...process.env, CAFE_HOME: h, CAFE_MAINTENANCE_WAIT_MS: "800" };
    delete env.CAFE_DAEMON;
    delete env.CAFE_TOKEN;
    const r = spawnSync(process.execPath, [join(root, "packages/cli/bin/cafe.js"), "--json", "threads"], { env, encoding: "utf8", timeout: 30_000 });
    expect(r.stderr).toContain("waiting for the update to finish");
    const body = JSON.parse(r.stdout);
    expect(body.error).toBe("daemon_updating");
    expect(body.next).toBe("cafe update status, then try again");
  });

  it("cafe daemon restart waits for the update before stopping anything (code review I2)", async () => {
    const h = home();
    writeFileSync(join(h, "config.yml"), `port: ${await freePort()}\nsecurity:\n  mode: plaintext\n`);
    await holder(h);
    const env: Record<string, string | undefined> = { ...process.env, CAFE_HOME: h, CAFE_MAINTENANCE_WAIT_MS: "800" };
    delete env.CAFE_DAEMON;
    delete env.CAFE_TOKEN;
    const r = spawnSync(process.execPath, [join(root, "packages/cli/bin/cafe.js"), "--json", "daemon", "restart"], { env, encoding: "utf8", timeout: 30_000 });
    expect(r.stderr).toContain("waiting for the update to finish");
    expect(JSON.parse(r.stdout).error).toBe("daemon_updating");
  });
});
