import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { readKeyFile } from "../packages/daemon/src/key-file.ts";
import { runCafe } from "./cli-runner.ts";
import { restartableRoot } from "./harness/pair.ts";
import { startDaemon, tempDir, useCleanup } from "./helpers.ts";

const cleanup = useCleanup();
const KEY = "ab".repeat(32);

describe("local keys (#548)", () => {
  it("reads a regular file of 64 hex characters, tightens loose permissions, and refuses anything else", () => {
    const dir = tempDir(cleanup, "cafe-key-");
    const file = join(dir, "k");
    expect(() => readKeyFile(file)).toThrow(expect.objectContaining({ reason: "missing" }));
    writeFileSync(file, KEY, { mode: 0o600 });
    chmodSync(file, 0o644);
    const notes: string[] = [];
    expect(readKeyFile(file, (m) => notes.push(m))).toBe(KEY);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(notes).toHaveLength(1);
    symlinkSync(file, join(dir, "link"));
    mkdirSync(join(dir, "dir"));
    writeFileSync(join(dir, "bad"), `${KEY}zz`, { mode: 0o600 });
    for (const name of ["link", "dir", "bad"]) {
      expect(() => readKeyFile(join(dir, name)), name).toThrow(expect.objectContaining({ reason: "invalid", message: expect.not.stringContaining(KEY) }));
    }
  });

  it("the CLI names each problem with a code and a next step", async () => {
    const d = await startDaemon("keycodes", { mode: "root" });
    cleanup.push(d.stop);
    const cafe = async (addr: string, ...args: string[]) => JSON.parse((await runCafe(["--json", ...args], { cwd: d.home, addr, env: { CAFE_HOME: d.home } })).stdout);
    expect(await cafe("192.0.2.1:4777", "team", "paths")).toMatchObject({ error: "wrong_host", next: "run this command there" });
    const operator = join(d.home, "operator.key");
    writeFileSync(operator, "nonsense", { mode: 0o600 });
    expect(await cafe(d.addr, "team", "paths")).toMatchObject({ error: "operator_key_invalid", next: expect.stringContaining("cafe operator rotate --reset --yes") });
    rmSync(operator);
    expect(await cafe(d.addr, "team", "paths")).toMatchObject({ error: "operator_key_missing", next: expect.stringContaining("cafe operator rotate --reset --yes") });
    expect(await cafe(d.addr, "operator", "rotate", "--reset", "--yes")).toMatchObject({ rotated: true });
    expect(await cafe(d.addr, "team", "paths")).toEqual([]);
    writeFileSync(join(d.home, "order-owner.key"), "nonsense", { mode: 0o600 });
    expect(await cafe(d.addr, "ask", "--async", "hi")).toMatchObject({ error: "owner_key_invalid", next: expect.stringContaining("move it away") });
  }, 60_000);

  it("a daemon that lost its operator key still starts, trusts no other key, and can reset it", async () => {
    const root = await restartableRoot({ host: "lost-key" });
    cleanup.push(root.close);
    const operator = join(root.home, "operator.key");
    const key = readFileSync(operator, "utf8");
    await root.stop();
    renameSync(operator, `${operator}.moved`);
    await root.restart();
    const d = root.current();
    expect(d.daemon.verifyOperatorCredential(KEY)).toBe(false);
    expect(d.daemon.verifyOperatorCredential(key)).toBe(true); // restoring the file is enough
    expect((await fetch(`http://${d.addr}/api/operator/rotate`, { method: "POST", headers: { "x-cafe-operator-reset": "1" } })).status).toBe(200);
    expect(d.daemon.verifyOperatorCredential(readFileSync(operator, "utf8"))).toBe(true);
    expect(d.daemon.verifyOperatorCredential(key)).toBe(false);
  });
});
