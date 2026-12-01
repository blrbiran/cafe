import { mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { entryScriptOf, pageIsStale } from "../packages/web/src/webBuild.ts";
import { sourceNewerThanBuild } from "../packages/daemon/src/server.ts";
import { startDaemon } from "./helpers.ts";

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => { while (cleanup.length) await cleanup.pop()!(); });

const html = (entry: string) => `<!doctype html><html><head><script type="module" crossorigin src="${entry}"></script></head><body></body></html>`;

// #266: an open tab keeps running the bundle it loaded; `webStale` compared only disk vs daemon
// memory. The snapshot now names the entry script the daemon serves, so the page can tell
// "your page is older than the server" and offer a reload.
describe("web build the page runs vs the build the daemon serves (#266)", () => {
  it("names the served entry script in the snapshot", async () => {
    const web = mkdtempSync(join(tmpdir(), "cafe-webdist-"));
    cleanup.push(() => rmSync(web, { recursive: true, force: true }));
    writeFileSync(join(web, "index.html"), html("/index-NEW123.js"));
    const d = await startDaemon("web-entry", { mode: "root", webDist: web });
    cleanup.push(d.stop);
    const snap = await (await fetch(`http://${d.addr}/api/snapshot`)).json() as { webEntry?: string; webStale?: boolean };
    expect(snap.webEntry).toBe("/index-NEW123.js");
    expect(snap.webStale).toBeUndefined();
  });

  it("reads the entry script from HTML and compares only real builds", () => {
    expect(entryScriptOf(html("/index-A.js"))).toBe("/index-A.js");
    expect(entryScriptOf("<html></html>")).toBeUndefined();
    expect(pageIsStale("/index-A.js", "/index-B.js")).toBe(true);
    expect(pageIsStale("/index-A.js", "/index-A.js")).toBe(false);
    // Nothing to compare (dev server, no build on the daemon, older daemon): no banner.
    expect(pageIsStale(undefined, "/index-B.js")).toBe(false);
    expect(pageIsStale("/index-A.js", undefined)).toBe(false);
    // A full URL from the DOM compares by path.
    expect(pageIsStale("http://127.0.0.1:4777/index-A.js", "/index-A.js")).toBe(false);
  });
});

// #266 (round 57): in a source checkout, Web source newer than the built dist means every page shows
// an older UI while the served-vs-disk check stays green. Doctor says to build, then restart.
describe("Web source newer than its build (#266)", () => {
  const checkout = () => {
    const root = mkdtempSync(join(tmpdir(), "cafe-webpkg-"));
    cleanup.push(() => rmSync(root, { recursive: true, force: true }));
    mkdirSync(join(root, "dist"));
    mkdirSync(join(root, "src", "pages"), { recursive: true });
    writeFileSync(join(root, "src", "pages", "Feed.tsx"), "x");
    writeFileSync(join(root, "dist", "index.html"), html("/index-A.js"));
    return root;
  };
  const age = (p: string, secondsAgo: number) => { const t = new Date(Date.now() - secondsAgo * 1000); utimesSync(p, t, t); };

  it("is false for a fresh build and for a release with no src next to it", () => {
    const root = checkout();
    age(join(root, "src", "pages", "Feed.tsx"), 60);
    expect(sourceNewerThanBuild(join(root, "dist"))).toBe(false);
    rmSync(join(root, "src"), { recursive: true });
    expect(sourceNewerThanBuild(join(root, "dist"))).toBe(false);
  });

  it("never throws on a dangling symlink in src (doctor must still answer)", () => {
    const root = checkout();
    age(join(root, "src", "pages", "Feed.tsx"), 60);
    symlinkSync(join(root, "src", "gone.tsx"), join(root, "src", "pages", ".#Feed.tsx"));
    age(join(root, "dist", "index.html"), 0);
    expect(() => sourceNewerThanBuild(join(root, "dist"))).not.toThrow();
  });

  it("tells doctor to build, then restart, when a source file changed after the build", async () => {
    const root = checkout();
    age(join(root, "dist", "index.html"), 60);
    const d = await startDaemon("web-src", { mode: "root", webDist: join(root, "dist") });
    cleanup.push(d.stop);
    expect(sourceNewerThanBuild(join(root, "dist"))).toBe(true);
    const doc = await (await fetch(`http://${d.addr}/api/doctor`)).json() as { checks: { name: string; level: string; next?: string }[] };
    const web = doc.checks.find((c) => c.name === "web");
    expect(web?.level).toBe("warn");
    expect(web?.next).toBe("npm run build:web, then cafe daemon restart");
  });
});
