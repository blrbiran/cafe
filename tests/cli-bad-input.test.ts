import { execFile } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { stringify } from "yaml";
import { orderWaitHttpError } from "../packages/cli/src/errors.ts";
import { makeDirectory } from "../packages/daemon/src/path-errors.ts";
import { barista, identity, startDaemon, tempDir, useCleanup } from "./helpers.ts";
import { unknownConfigKeys } from "../packages/daemon/src/config.ts";

const cleanup = useCleanup();
const BIN = join(import.meta.dirname, "..", "packages", "cli", "bin", "cafe.js");

function runner(home: string, addr = "127.0.0.1:1") {
  return (...args: string[]) => new Promise<{ code: number; json: any; stderr: string }>((resolve) => {
    execFile(process.execPath, [BIN, ...args, "--json"], {
      env: { ...process.env, CAFE_HOME: home, CAFE_DAEMON: addr, CAFE_DISCOVERY: "0", CAFE_TOKEN: "t0k" }, timeout: 20_000,
    }, (error, stdout, stderr) => {
      let json: any;
      try { json = JSON.parse(stdout); } catch { json = undefined; }
      resolve({ code: error ? Number((error as { code?: unknown }).code) || 1 : 0, json, stderr });
    });
  });
}

/** Node's own words must never be the answer to a person's mistake. */
const RAW = /ENOENT|EEXIST|ENOTDIR|ERR_|TimeoutNaN|options\.port/;

describe("CLI input errors", () => {
  it("#507 refuses an empty name or ID before any request", async () => {
    const run = runner(tempDir(cleanup));
    const all = await Promise.all([
      ["channel", "hide", ""], ["channel", "unhide", " "], ["channel", "threads", ""], ["team", "revoke-path", ""],
      ["team", "release-tui", "", "--closed"], ["thread", ""],
      // An option given empty is not an option left out: `--to ""` used to go to whoever the router chose.
      ["ask", "hi", "--to", ""], ["ask", "hi", "--thread", " "], ["inbox", "--as", ""], ["threads", "--channel", ""], ["search", "x", "--channel", ""],
      ["cancel", "t", "--order", ""], ["thread", "t", "--download", "a", "--out", " "], ["team", "start", ""], ["init", "x", "-y", "--name", ""],
    ].map((args) => run(...args)));
    for (const r of all) expect(r).toMatchObject({ code: 1, json: { error: "bad_request", message: expect.stringContaining("must not be empty"), next: expect.stringMatching(/^cafe .+ --help$/) } });
  });

  it("keeps an empty description, and refuses an ID of dots", async () => {
    const d = await startDaemon("dots", { mode: "root" });
    cleanup.push(d.stop);
    const run = runner(d.home, d.addr);
    expect((await run("init", join(d.home, "a"), "-y", "--description", "", "--tags", "")).code).toBe(0);
    for (const args of [["channel", "threads", ".."], ["thread", "."], ["delete", ".."]]) {
      expect((await run(...args)).json).toMatchObject({ error: "bad_request", message: expect.stringContaining("is not a name or ID"), next: expect.any(String) });
    }
  });

  it("#522/#524 refuses numbers no timer or listener can use, without starting anything", async () => {
    const run = runner(tempDir(cleanup));
    const all = await Promise.all([
      ...["70000", "abc", "-1"].map((v) => run("daemon", "run", "--port", v)),
      ...["abc", "-1", "1.5"].map((v) => run("serve", "--exec", "true", "--timeout", v)),
      ...["abc", "-1", "1.5"].map((v) => run("root", "discover", "--timeout", v)),
    ]);
    for (const r of all) {
      expect(r.code).not.toBe(0);
      expect(r.json).toMatchObject({ error: "invalidArgument", message: expect.stringContaining("expected a whole number between"), next: expect.stringContaining("--help") });
      expect(JSON.stringify(r.json) + r.stderr).not.toMatch(RAW);
    }
  });

  it("#508 validates cafe init before it creates the directory", async () => {
    const dir = tempDir(cleanup);
    const run = runner(tempDir(cleanup));
    for (const args of [["--role", "bogus"], ["--concurrency", "0"]]) {
      const r = await run("init", join(dir, "new"), "-y", ...args);
      expect(r).toMatchObject({ code: 1, json: { error: "bad_request", issues: expect.any(Array), next: "cafe init --help" } });
      expect(existsSync(join(dir, "new"))).toBe(false);
    }
    writeFileSync(join(dir, "file"), "");
    const under = await run("init", join(dir, "file", "child"), "-y");
    expect(under.json).toMatchObject({ error: "bad_request", next: expect.any(String) });
    expect(under.json.message).not.toMatch(RAW);
    expect((await run("init", join(dir, "a", "b"), "-y")).code).toBe(0);
  });

  it("#509/#523/#525/#503 names what is missing", async () => {
    const d = await startDaemon("bad-input", { mode: "root" });
    cleanup.push(d.stop);
    const run = runner(d.home, d.addr);
    const gone = join(d.home, "nope");
    for (const args of [["team", "paths", gone], ["team", "trust-path", gone, "orch", gone], ["team", "relocate", gone, gone, "--yes"]]) {
      const r = await run(...args);
      expect(r.json).toMatchObject({ error: "bad_request", message: expect.stringContaining("does not exist"), next: expect.any(String) });
      expect(r.json.message).not.toMatch(RAW);
    }
    for (const args of [["host", "address", "ghost", "--clear"], ["host", "address", "ghost", "10.0.0.9:4777"]]) {
      expect((await run(...args)).json).toMatchObject({ error: "not_found", message: "no machine 'ghost'", next: expect.any(String) });
    }
    expect(d.daemon.config.pinnedDaemons).toEqual({});
    const messages = await Promise.all([["thread", "nope"], ["delete", "nope"], ["abandon-copy", "nope"], ["ask", "hi", "--thread", "nope"]].map((args) => run(...args)));
    for (const r of messages) expect(r.json).toMatchObject({ error: "not_found", message: "no Thread nope here (unknown ID, or not on this Host)" });

    // An unknown Thread is the first thing wrong, whatever Order is named with it.
    const withOrder = await Promise.all([["wait", "nope", "--order", "x"], ["stop", "nope", "--order", "x"], ["cancel", "nope", "--order", "x"], ["tail", "--thread", "nope"]].map((args) => run(...args)));
    for (const r of withOrder) expect(r.json).toMatchObject({ error: "not_found", message: expect.stringContaining("no Thread nope here") });
    expect((await run("host", "address", "toString", "--clear")).json).toMatchObject({ error: "not_found" });

    const team = join(d.home, "team");
    mkdirSync(team);
    writeFileSync(join(team, ".cafe"), stringify({ name: "mini", description: "", role: "barista", team: { name: "mini", channel: "mini", members: [{ name: "lead", duty: "orchestrator" }] } }));
    expect((await run("team", "status", "--dir", team)).json).toEqual({ team: "mini", channel: "mini", published: false, next: `cafe team start --dir ${team}` });
  }, 60_000);
});

describe("shared wording", () => {
  it("#505 explains a download directory that cannot be used", () => {
    const dir = tempDir(cleanup);
    writeFileSync(join(dir, "file"), "");
    for (const path of [join(dir, "file"), join(dir, "file", "x")]) {
      expect(() => makeDirectory(path)).toThrow(expect.objectContaining({ code: "bad_request", message: expect.stringMatching(/not a directory[\s\S]*\nnext: choose a directory/) }));
    }
    makeDirectory(join(dir, "a", "b"));
    makeDirectory(join(dir, "a", "b"));
    chmodSync(join(dir, "a", "b"), 0o555);
    if (process.getuid?.() !== 0) expect(() => makeDirectory(join(dir, "a", "b"))).toThrow(/no permission to use[\s\S]*\nnext: choose a directory/);
    chmodSync(join(dir, "a", "b"), 0o755);
  });

  it("#511 keeps the code out of a wait error's message", async () => {
    const body = JSON.stringify({ error: "order_not_in_thread", message: "Order x is not in Thread y." });
    expect(await orderWaitHttpError(new Response(body, { status: 400 }), "wait")).toMatchObject({ code: "order_not_in_thread", message: "Order x is not in Thread y.", status: 400 });
  });

  it("#499 says a display name with spaces is not an address, and gives the address", async () => {
    const d = await startDaemon("display-name", { mode: "root" });
    cleanup.push(d.stop);
    const w = await barista(d.addr, identity("alpha"), async (h) => { await h.ack(); });
    cleanup.push(() => w.client.close());
    const run = runner(d.home, d.addr);
    expect((await run("agent", "rename", "alpha", "two words")).code).toBe(0);
    expect((await run("ask", "--to", "two words#1@display-name", "ping")).json.next).toBe('"two words" is a display name, not an address; ask it with --to alpha#1@display-name');
  });
});

describe("unknown settings in config.yml (#520)", () => {
  it("names each one with the closest setting, and leaves map entries alone", async () => {
    const home = tempDir(cleanup);
    const file = join(home, "config.yml");
    writeFileSync(file, stringify({ token: "t0k", attachments: { maxMb: 1, maxcount: 9 }, retention: { day: 30 }, zzzzzz: 1, knownDaemons: { laptop: "h:1" }, hostNames: { laptop: { displayName: "x" } } }));
    expect(unknownConfigKeys(home)).toEqual([
      "unknown setting attachments.maxcount is ignored; did you mean attachments.maxCount?",
      "unknown setting retention.day is ignored; did you mean retention.days?",
      "unknown setting zzzzzz is ignored",
    ]);
    const before = readFileSync(file, "utf8");
    const r = await runner(home)("config", "get", "attachments");
    expect(r.json).toMatchObject({ maxMb: 1, maxCount: 10 });
    expect(r.stderr).toContain("attachments.maxcount is ignored");
    expect(readFileSync(file, "utf8")).toBe(before);
  });
});
