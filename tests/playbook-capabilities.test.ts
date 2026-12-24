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

  it("names delegate for every member: there is no older build to describe (Round 169)", () => {
    for (const toolFeatures of [["ask"], undefined]) {
      const text = renderTeamPlaybook({ ...base, self: { name: "orch", duty: "orchestrator", online: true, ...(toolFeatures ? { toolFeatures } : {}) } });
      expect(text).toContain("delegate: true");
      expect(text).not.toMatch(/older build|no delegate option/);
    }
  });

  // #552: resultPending is named only to a front door that can report later.
  it("tells the front door to queue an unrelated request, with the tool only when it has it", () => {
    const text = (runtime: string, access?: "read-only" | "write") => renderTeamPlaybook({ ...base, runtime, self: { name: "orch", duty: "orchestrator", online: true, ...(access ? { access } : {}) } });
    expect(text("pi")).toContain("cafe_reply({ finalResult: true, resultPending: true })");
    expect(text("codex")).toContain("the asker can follow up in this conversation");
    expect(text("codex")).not.toContain("resultPending");
    expect(text("pi", "read-only")).toContain("Have a member that can write add it");
    expect(renderTeamPlaybook({ ...base, self: { name: "dev", duty: "developer", online: true } })).not.toContain("waits its turn");
  });

  // #546: a Codex or Claude Code member was told to use a parameter it does not have.
  it("tells a member without the tool to ask in its answer, and names escalate only to one that has it", () => {
    const text = (runtime?: string, toolFeatures?: string[]) => renderTeamPlaybook({ ...base, runtime, self: { name: "dev", duty: "developer", online: true, ...(toolFeatures ? { toolFeatures } : {}) } });
    for (const without of [text("codex"), text("claude"), text("command"), text("pi", ["ask"])]) {
      expect(without).not.toContain("escalate: true");
      expect(without).toContain("end the turn there");
    }
    for (const having of [text(), text("pi"), text("omp"), text("/opt/bin/omp"), text("pi", ["ask", "escalate"])]) {
      expect(having).toContain("escalate: true");
      expect(having).not.toContain("end the turn there");
    }
  });
});
