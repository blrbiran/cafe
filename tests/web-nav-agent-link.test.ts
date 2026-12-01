import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { hashFor } from "../packages/web/src/route.ts";

// #259: the sidebar's team row is a link, but each member row was a <div>: it looked clickable and
// did nothing. The routing and filter already exist (#255: `#/?agent=<id>`), so the row itself must
// navigate to this Agent's conversations while keeping the current channel.
const web = join(import.meta.dirname, "..", "packages", "web", "src");
const shell = readFileSync(join(web, "Shell.tsx"), "utf8");

describe("sidebar Agent row navigates to its conversations (#259)", () => {
  it("builds a feed route carrying the agent and the current channel", () => {
    expect(hashFor({ page: "feed", filter: "all", channel: "teamlab", agent: "A1" })).toBe("#/?channel=teamlab&agent=A1");
    expect(hashFor({ page: "feed", filter: "all", channel: "default", agent: "A1" })).toBe("#/?agent=A1");
  });

  it("renders the member row as an anchor, not a menu-only div", () => {
    const start = shell.indexOf("function NavAgent(");
    const body = shell.slice(start, shell.indexOf("export function Shell("));
    expect(body).toMatch(/<a[\s\S]*className="nav-subagent/);
    expect(body).toMatch(/hashFor\(\{\s*page: "feed"[^}]*agent: a\.agentId/);
    // The menu trigger must not be swallowed by the row's navigation.
    expect(body).toMatch(/e\.stopPropagation\(\)/);
  });
});
