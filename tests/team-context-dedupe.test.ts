import { describe, expect, it } from "vitest";
import type { TeamContext } from "@cafe/protocol";
import { CafeClient } from "@cafe/protocol/client";

const context = (overrides: Partial<TeamContext> = {}): TeamContext => ({
  team: "shop",
  channel: "shop",
  revision: 1,
  self: { name: "dev", duty: "developer", mode: "tui" },
  orchestrator: "lead",
  roster: [
    { name: "lead", duty: "orchestrator", online: true },
    { name: "dev", duty: "developer", online: false },
  ],
  playbook: "the shop playbook",
  ...overrides,
});

/** #188: a reconnect must not re-render the full orientation card. */
describe("team context delivery", () => {
  it("notifies once for the same playbook even when revision or online state changes", () => {
    const client = new CafeClient({ daemon: "127.0.0.1:1" });
    const seen: number[] = [];
    client.onTeamContext((ctx) => seen.push(ctx.revision ?? 0));

    (client as unknown as { setTeamContext(ctx?: TeamContext): void }).setTeamContext(context({ revision: 1 }));
    (client as unknown as { setTeamContext(ctx?: TeamContext): void }).setTeamContext(context({ revision: 2 }));
    (client as unknown as { setTeamContext(ctx?: TeamContext): void }).setTeamContext(context({
      revision: 3,
      self: { name: "dev", duty: "developer", mode: "tui" },
      roster: [
        { name: "lead", duty: "orchestrator", online: true },
        { name: "dev", duty: "developer", online: true },
      ],
    }));

    expect(seen).toEqual([1]);
    expect(client.teamContext?.revision).toBe(3);
  });

  it("sends a new card when the playbook or the member's duty changes", () => {
    const client = new CafeClient({ daemon: "127.0.0.1:1" });
    let calls = 0;
    client.onTeamContext(() => void calls++);

    const set = (client as unknown as { setTeamContext(ctx?: TeamContext): void }).setTeamContext.bind(client);
    set(context());
    set(context({ playbook: "a different playbook" }));
    set(context({ playbook: "a different playbook", self: { name: "dev", duty: "reviewer", mode: "tui" } }));

    expect(calls).toBe(3);
  });
});
