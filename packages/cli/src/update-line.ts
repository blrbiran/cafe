import type { UpdateHealth } from "../../daemon/src/release/health.ts";
import type { DoctorCheck } from "./doctor.ts";

const clock = (at: number) => new Date(at).toTimeString().slice(0, 5);

/**
 * Round 172 (#27 A2, spec §3.8): what `cafe daemon status` says about updates, one line each, in plain
 * words; nothing when there is nothing to say.
 */
export function updateLines(u: UpdateHealth | undefined): string[] {
  if (!u) return [];
  const lines: string[] = [];
  if (u.updating?.state === "committing") lines.push(`updating to cafe ${u.updating.to} now`);
  else if (u.updating?.why === "busy") lines.push(`will update to cafe ${u.updating.to} (the hub's release) once no agent here is working`);
  else if (u.updating?.why === "maintenance") lines.push(`will update to cafe ${u.updating.to} once another cafe maintenance step here finishes`);
  if (u.hold?.reason === "rolled_back") lines.push(`cafe ${u.hold.version} was rolled back here, so it is not installed again by itself; next: cafe update follow`);
  else if (u.hold?.reason === "kept") lines.push(`${u.hold.error ?? `cafe ${u.hold.version} was kept after a failed start check`}`);
  else if (u.hold) lines.push(`the update to cafe ${u.hold.version} failed (${u.hold.error ?? "see the daemon log"}); next: cafe update follow retries it`);
  if (u.lastError && !u.hold) lines.push(`could not check the hub's release at ${clock(u.lastError.at)} (${u.lastError.error.split("\n")[0]}); retrying by itself`);
  if (u.blocked) lines.push(`follows its hub by hand only: ${u.blocked.replace(/\n/g, "; ")}`);
  if (u.staleSession) lines.push(`a terminal session here runs an older cafe${u.staleSession.version ? ` (${u.staleSession.version})` : ""}; restart pi, oh-my-pi and Claude Code sessions to load this one`);
  return lines;
}

/** `cafe doctor`: a held failed update or a stale terminal session is a warning with its next step. */
export function updateCheck(u: UpdateHealth | undefined): DoctorCheck | undefined {
  if (u?.hold?.reason === "kept") {
    return { name: "update", level: "warn", detail: u.hold.error ?? `cafe ${u.hold.version} was kept after a failed start check`, next: "watch it (cafe daemon status); cafe update rollback --restore goes back, losing what was written since; the hub's next release replaces it" };
  }
  if (u?.hold?.reason === "failed") {
    return { name: "update", level: "warn", detail: `the update to cafe ${u.hold.version} failed: ${u.hold.error ?? "see the daemon log"}`, next: "cafe update follow (retries it), or cafe update status" };
  }
  if (u?.staleSession) {
    return { name: "update", level: "warn", detail: `a terminal session here runs an older cafe${u.staleSession.version ? ` (${u.staleSession.version})` : ""} and is refused`, next: "restart the pi, oh-my-pi and Claude Code sessions on this machine" };
  }
  return undefined;
}
