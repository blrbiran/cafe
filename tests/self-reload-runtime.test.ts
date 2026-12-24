import { spawn } from "node:child_process";
import { mkdirSync, readFileSync, readlinkSync, symlinkSync, writeFileSync } from "node:fs";
import { delimiter, join, sep } from "node:path";
import { describe, expect, it } from "vitest";
import { PROTOCOL_VERSION } from "@cafe/protocol";
import { findExecutable } from "../packages/daemon/src/proc/executable.ts";
import { startDaemon, tempDir, useCleanup, waitFor } from "./helpers.ts";

/** The installed pi, no model call. Opt-in like readonly-runtime.test.ts: `CAFE_TEST_REAL_RUNTIMES=1`. */
const cleanup = useCleanup();
const BUNDLED = new URL("../release/dist/pi-extension.js", import.meta.url).pathname;
const PATH = (process.env.PATH ?? "").split(delimiter).filter((dir) => dir && !dir.includes(`${sep}node_modules${sep}`)).join(delimiter);

describe.runIf(process.env.CAFE_TEST_REAL_RUNTIMES === "1")("an open session across an update", () => {
  it("real Pi: a session with an older protocol loads the new extension by itself", async () => {
    const bin = findExecutable("pi", PATH);
    expect(bin, `no installed pi on ${PATH}`).toBeTruthy();
    const dir = tempDir(cleanup, "cafe-reload-pi-");
    const link = join(dir, "cafe.js");
    const code = readFileSync(BUNDLED, "utf8");
    const old = code.replace(new RegExp(`PROTOCOL_VERSION = ${PROTOCOL_VERSION};`), `PROTOCOL_VERSION = ${PROTOCOL_VERSION - 1};`);
    expect(old).not.toBe(code);
    // Once it is loaded, the link points at the new release, as after an update.
    writeFileSync(join(dir, "old.js"), `${old}
import { symlinkSync as pointTo, unlinkSync as drop } from "node:fs"; drop(${JSON.stringify(link)}); pointTo(${JSON.stringify(BUNDLED)}, ${JSON.stringify(link)});
`);
    symlinkSync(join(dir, "old.js"), link);
    const work = join(dir, "work");
    mkdirSync(work);
    writeFileSync(join(work, ".cafe"), "name: falcon\nrole: barista\n");
    const root = await startDaemon("root", { mode: "root" });
    cleanup.push(root.stop);
    const child = spawn(bin!, ["--mode", "rpc", "--no-session", "--no-extensions", "-e", link], {
      cwd: work,
      env: { HOME: dir, PATH, TMPDIR: process.env.TMPDIR, CAFE_HOME: join(dir, "home"), CAFE_DAEMON: root.addr, CAFE_TOKEN: "t0k" },
      stdio: ["pipe", "pipe", "pipe"],
    });
    cleanup.push(() => { child.kill("SIGKILL"); });
    let out = "";
    child.stdout.on("data", (d) => { out += d; });
    child.stderr.on("data", (d) => { out += d; });
    await waitFor(() => root.daemon.registry.all().some((r) => r.name === "falcon"), 40_000).catch((e) => { throw new Error(`${e.message}\n${out.slice(-3000)}`); });
    expect(readlinkSync(link)).toBe(BUNDLED);
    expect(child.exitCode).toBeNull();
    expect(out).not.toContain('"agent_start"'); // the command never became a prompt
    expect(root.daemon.registry.all().filter((r) => r.name === "falcon")).toHaveLength(1);
  }, 90_000);
});
