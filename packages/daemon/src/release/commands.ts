import { existsSync } from "node:fs";
import { join } from "node:path";
import { RpcError } from "@cafe/protocol/peer";
import { PROTOCOL_VERSION, compareVersions } from "@cafe/protocol/version";
import { NOT_A_CHILD, type FollowController, type FollowOutcome } from "./follow.ts";
import type { Handover } from "./handover.ts";
import { describeRelease, stageRelease } from "./stage.ts";
import { readUpdateState, releasesDir, type UpdateState } from "./state.ts";

/**
 * Round 172 (#27 A2, spec §3.7): what `POST /api/update/{follow,apply,rollback}` do. Each answers once
 * the release passed its preflight (`{ to }`, 202: the process is about to be replaced) or with why not.
 */
type Host = { home: string; handover?: Handover; follow?: FollowController };

function handoverOf(d: Host): Handover {
  if (!d.handover) throw new RpcError("update_unsupported", "this daemon was not started by cafe daemon run, so it cannot update itself in place");
  return d.handover;
}

/** `cafe update follow`: one check now, ignoring a hold and the quiet moment. */
const notAChild = () => new RpcError("not_a_child", "this machine does not use a hub (it is the hub, or on its own), so there is no hub release to follow\nnext: install the new release here (npm install -g @blrbiran/cafe, then any cafe command), or cafe update apply --file <release.tgz>");

export async function followNow(d: Host): Promise<FollowOutcome> {
  if (!d.follow) throw notAChild();
  const outcome = await d.follow.check("manual");
  if (outcome.kind === "blocked" && outcome.reason === NOT_A_CHILD) throw notAChild();
  if (outcome.kind === "blocked") throw new RpcError("follow_blocked", outcome.reason);
  if (outcome.kind === "failed") throw new RpcError("follow_failed", outcome.error);
  if (outcome.kind === "busy") throw new RpcError("update_busy", "an update of this machine is already in progress");
  return outcome;
}

/** `cafe update apply`: a release file of this daemon's protocol. */
export async function applyFile(d: Host, file: string, sha256?: string): Promise<{ to: string; warning?: string }> {
  // A child runs its hub's release: an apply here would be followed back within seconds (walkthrough P2-3).
  if (d.follow?.follows()) throw new RpcError("follows_hub", "this machine runs its hub's release and follows it by itself\nnext: update the hub (cafe update apply there, or install the new release on it); this machine follows");
  const handover = handoverOf(d);
  let warning: string | undefined;
  const started = await handover.start(async () => {
    const staged = await stageRelease(d.home, { file, sha256, protocol: PROTOCOL_VERSION, ownProtocol: PROTOCOL_VERSION });
    if (compareVersions(staged.version, handover.version) < 0) throw new RpcError("older_release", `cafe ${staged.version} is older than the running ${handover.version}\nnext: cafe update rollback goes back to the previous release`);
    warning = staged.warning;
    return staged;
  }, { reason: "apply", waitQuiet: false });
  return { ...started, ...(warning ? { warning } : {}) };
}

/**
 * The release a rollback returns to: `current` when a newer install has taken over from it (`running`),
 * `lastGood` after a refused fallback, else `previousGood`.
 */
export function rollbackTarget(s: UpdateState, running: string | undefined): string | undefined {
  if (s.current && s.current === s.lastGood && running && compareVersions(running, s.current) > 0) return s.current;
  return s.current && s.lastGood && s.current !== s.lastGood ? s.lastGood : s.previousGood;
}

/** `cafe update rollback` with a running daemon: a handover to the previous release (spec §3.7). */
export async function rollbackNow(d: Host): Promise<{ to: string }> {
  const to = rollbackTarget(readUpdateState(d.home), d.handover?.version);
  const dir = to && join(releasesDir(d.home), to);
  if (!to || !dir || !existsSync(dir)) {
    if (readUpdateState(d.home).current) throw new RpcError("no_rollback", "the release before this one is the cafe installed on this machine\nnext: cafe daemon stop, then cafe update rollback (it switches back to the installed cafe and starts it)");
    throw new RpcError("no_rollback", "npm replaced the release before this one; only a copy of its database may be left\nnext: cafe daemon stop, then cafe update rollback --restore");
  }
  return handoverOf(d).start(() => describeRelease(dir, d.home), { reason: "rollback", waitQuiet: false });
}
