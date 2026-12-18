import { expect, it } from "vitest";
import { dictFor } from "../packages/web/src/i18n.ts";
import { viewerReason } from "../packages/web/src/outcome.ts";
import { thread } from "./web-dom.tsx";

/** Spec 2026-12-19 one person §4.3: the line the Web shows instead of an action this viewer would be refused. */
it("names why an action is not offered, with the next step", () => {
  const here = thread({ from: { id: "cli:x", address: "cli@solo", host: "solo" } });
  expect(viewerReason(here, "solo", { keyless: true })).toBe("https");
  expect(viewerReason(here, "other-host", { keyless: false })).toBe("elsewhere");
  expect(viewerReason(here, "solo", { keyless: false })).toBe("link");
  expect(viewerReason(here, "solo", { keyless: false, linked: true })).toBe("other");
  // The task began on another Host: stop it there, whatever this browser's link.
  expect(viewerReason(here, "solo", { keyless: false, taskHost: "pc1" })).toBe("elsewhere");
  const agent = thread({ from: { id: "agent-1", address: "dev@solo", host: "solo" }, origin: "agent" });
  expect(viewerReason(agent, "solo", { keyless: false })).toBe("other");
  for (const lang of ["en", "zh"] as const) {
    const t = dictFor(lang);
    expect(t.viewerReason.link).toContain("cafe web");
    expect(t.viewerReason.elsewhere("mac-mini")).toContain("mac-mini");
  }
});
