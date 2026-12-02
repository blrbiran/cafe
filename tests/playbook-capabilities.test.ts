import { describe, expect, it } from "vitest";
import { renderTeamPlaybook } from "@cafe/protocol";

// #200: the playbook is pushed over the network and hot-updates, but a member's tool schema is frozen
// at process start. A live omp member therefore received "use delegate: true" while its own
// cafe_ask had no such flag (it then retried with wrong casing and lost two turns). The playbook now
// renders the delegate line from what the member declared at registration.
const base = {
  team: "lab",
  channel: "lab",
  orchestrator: "orch",
  roster: [
    { name: "orch", duty: "orchestrator", online: true },
    { name: "dev", duty: "developer", online: true },
  ],
};

describe("playbook renders only declared tool capabilities (#200)", () => {
  it("names delegate: true when the member declared it", () => {
    const text = renderTeamPlaybook({ ...base, self: { name: "orch", duty: "orchestrator", online: true, toolFeatures: ["ask", "delegate"] } });
    expect(text).toContain("delegate: true");
  });

  it("does not name delegate when the member declared its capabilities without it", () => {
    const text = renderTeamPlaybook({ ...base, self: { name: "orch", duty: "orchestrator", online: true, toolFeatures: ["ask"] } });
    expect(text).not.toContain("delegate: true");
    expect(text).toMatch(/no delegate option/);
  });

  it("keeps today's wording plus a self-check when the member declared nothing (older client)", () => {
    const text = renderTeamPlaybook({ ...base, self: { name: "orch", duty: "orchestrator", online: true } });
    expect(text).toContain("delegate: true");
    expect(text).toMatch(/lists a delegate parameter/);
  });
});
