import { tmpdir } from "node:os";
import { realpathSync } from "node:fs";
import { describe, expect, it } from "vitest";

// #265: `npx vitest run` and `npm test` must be the same environment. The isolation used to live
// only in scripts/test.mjs, so a bare vitest run could fall through to the person's ~/.cafe,
// their running daemon or their CAFE_TOKEN.
describe("test isolation (#265)", () => {
  it("never points a test at the person's home, daemon or token", () => {
    const home = process.env.CAFE_HOME;
    expect(home, "CAFE_HOME must be a scratch directory").toBeTruthy();
    expect(realpathSync(home!).startsWith(realpathSync(tmpdir()))).toBe(true);
    expect(process.env.CAFE_DAEMON).toBe("127.0.0.1:1");
    expect(process.env.CAFE_TOKEN).toBeUndefined();
    expect(process.env.CAFE_DISCOVERY).toBe("0");
  });
});
