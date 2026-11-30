import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// #136: browsers request /favicon.ico even when <link rel="icon"> points at an SVG. The file was
// missing, so the daemon answered 404 JSON and an old cached icon could never be replaced.
const repo = join(dirname(fileURLToPath(import.meta.url)), "..");

describe("favicon fallback (#136)", () => {
  it("ships a real /favicon.ico", () => {
    const ico = join(repo, "packages/web/public/favicon.ico");
    expect(existsSync(ico)).toBe(true);
    const bytes = readFileSync(ico);
    // ICO: reserved 0, type 1, one image.
    expect(bytes.readUInt16LE(0)).toBe(0);
    expect(bytes.readUInt16LE(2)).toBe(1);
    expect(bytes.readUInt16LE(4)).toBeGreaterThanOrEqual(1);
  });

  it("declares the scalable SVG and still ships /favicon.ico as a fallback", () => {
    const html = readFileSync(join(repo, "packages/web/index.html"), "utf8");
    // #251: the SVG is the declared icon (it scales crisply at 16 px). The single-size .ico used to
    // be declared too, which let a browser choose the raster; it now only serves the implicit
    // /favicon.ico request (#136).
    expect(html).toMatch(/rel="icon"[^>]*href="\/icon\.svg"/);
    expect(html).toMatch(/sizes="any"/);
    expect(html).not.toMatch(/rel="icon"[^>]*href="\/favicon\.ico"/);
    expect(existsSync(join(repo, "packages/web/public/favicon.ico"))).toBe(true);
  });
});
describe("icon URL carries a content fingerprint (#136)", () => {
  it("serves /icon-<hash>.svg immutably and rewrites the HTML link to it", async () => {
    const { mkdtempSync, mkdirSync, copyFileSync, writeFileSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { startDaemon } = await import("./helpers.ts");
    const dist = mkdtempSync(join(tmpdir(), "cafe-webdist-"));
    mkdirSync(join(dist, "assets"), { recursive: true });
    // A minimal built UI: one stable-named icon plus an index that names it.
    copyFileSync(join(repo, "packages/web/public/icon.svg"), join(dist, "icon.svg"));
    writeFileSync(join(dist, "index.html"), '<!doctype html><html><head><link rel="icon" type="image/svg+xml" sizes="any" href="/icon.svg" /></head><body></body></html>');
    const d = await startDaemon("favicon-hash", { mode: "root", webDist: dist });
    try {
      const html = await (await fetch(`http://${d.addr}/`)).text();
      const href = /rel="icon"[^>]*href="([^"]+)"/.exec(html)?.[1];
      expect(href).toMatch(/^\/icon-[0-9a-f]{10}\.svg$/);
      const icon = await fetch(`http://${d.addr}${href}`);
      expect(icon.status).toBe(200);
      expect(icon.headers.get("cache-control")).toContain("immutable");
    } finally {
      await d.stop();
    }
  });
});
