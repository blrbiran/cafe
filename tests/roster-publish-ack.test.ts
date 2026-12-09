import { describe, expect, it } from "vitest";
import { TeamSpec } from "@cafe/protocol";
import { FAST, startDaemon, useCleanup, waitFor } from "./helpers.ts";
import { restartableRoot } from "./harness/pair.ts";

const cleanup = useCleanup();
const spec = TeamSpec.parse({ name: "lab", channel: "lab", members: [{ name: "dev", duty: "developer", dir: ".", mode: "headless" }] });

describe("a child's roster is published when the Root acknowledges it (#319 v14 A)", () => {
  it("reports pending until the Root answers, and again for a revision the Root has not seen", async () => {
    // The Root restarts on the same home below.
    const restartable = await restartableRoot({ host: "ack-root", timing: FAST });
    cleanup.push(restartable.close);
    const root = restartable.current();
    const child = await startDaemon("ack-child", { config: { root: root.addr }, timing: FAST });
    cleanup.push(child.stop);
    await waitFor(() => child.daemon.rootOnline);

    child.daemon.publishRoster(child.home, spec);
    await child.daemon.rosterPublished(child.home);
    expect(child.daemon.teamPublishPending(child.home)).toBe(false);
    expect(root.daemon.rosterBook.get("ack-child/lab/lab")?.members.map((m) => m.name)).toEqual(["dev"]);

    // With the Root away the new revision cannot be acknowledged; reconnecting publishes it.
    await restartable.stop();
    await waitFor(() => !child.daemon.rootOnline);
    child.daemon.publishRoster(child.home, TeamSpec.parse({ ...spec, members: [...spec.members, { name: "qa", duty: "tester", dir: ".", mode: "headless" }] }));
    expect(child.daemon.teamPublishPending(child.home)).toBe(true);
    await restartable.restart();
    const back = restartable.current();
    await waitFor(() => !child.daemon.teamPublishPending(child.home), 10_000);
    expect(back.daemon.rosterBook.get("ack-child/lab/lab")?.members.map((m) => m.name).sort()).toEqual(["dev", "qa"]);
  }, 30_000);
});
