import { describe, expect, it } from "vitest";
import { proxyHint } from "../packages/cli/src/doctor.ts";

// #106: on a network where only an HTTP/SOCKS proxy reaches the Root, cafe dials directly and times
// out while the browser and curl work. Doctor now notices a configured proxy and says so plainly,
// instead of letting the person conclude the address is good and something else is wrong.
describe("proxy hint in doctor (#106)", () => {
  it("names the proxy variables when the Root is unreachable and a proxy is set", () => {
    const hint = proxyHint({ https_proxy: "http://proxy:8080" }, false);
    expect(hint).toBeDefined();
    expect(hint).toContain("https_proxy");
    expect(hint).toContain("does not use a system proxy");
  });

  it("stays silent when no proxy is configured", () => {
    expect(proxyHint({}, false)).toBeUndefined();
  });

  it("stays silent when the Root is reachable", () => {
    expect(proxyHint({ https_proxy: "http://proxy:8080" }, true)).toBeUndefined();
  });

  it("recognises the upper-case variables too", () => {
    expect(proxyHint({ HTTP_PROXY: "http://p:1", ALL_PROXY: "socks5://p:2" }, false)).toContain("ALL_PROXY");
  });
});