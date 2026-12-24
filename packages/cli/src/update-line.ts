import type { UpdateHealth } from "../../daemon/src/release/health.ts";
import type { DoctorCheck } from "./doctor.ts";

const clock = (at: number) => new Date(at).toTimeString().slice(0, 5);

export function holdLine(hold: NonNullable<UpdateHealth["hold"]>): string {
  if (hold.reason === "rolled_back") return `cafe ${hold.version} was rolled back here, so it is not installed again by itself; next: cafe update follow`;
  if (hold.reason === "kept") return hold.error ?? `cafe ${hold.version} was kept after a failed start check`;
  return `the update to cafe ${hold.version} failed (${hold.error ?? "see the daemon log"}); next: cafe update follow retries it`;
}

export function hubCheckFailure({ at, error }: NonNullable<UpdateHealth["lastError"]>): string {
  return `could not check the hub's release at ${clock(at)} (${error.split("\n")[0]})`;
}

export function updateProgressLine(updating: UpdateHealth["updating"]): string | undefined {
  if (!updating) return undefined;
  if (updating.state === "committing") return `updating to cafe ${updating.to} now`;
  if (updating.why === "busy") return `will update to cafe ${updating.to} (the hub's release) once no agent here is working`;
  if (updating.why === "maintenance") return `will update to cafe ${updating.to} once another cafe maintenance step here finishes`;
  return `waiting to update to cafe ${updating.to}`;
}

/** A manual drain needs a restart; a committing handover replaces the process itself. */
export function drainAdvice(h: { draining?: boolean; update?: UpdateHealth }): { handover: boolean; detail: string; next: string } | undefined {
  if (!h.draining) return undefined;
  if (h.update?.updating?.state === "committing") {
    return { handover: true, detail: `draining for the update to cafe ${h.update.updating.to}; not accepting new Orders`, next: "wait for the update to finish; check cafe update status" };
  }
  return { handover: false, detail: "draining; not accepting new Orders", next: "cafe daemon restart" };
}

/**
 * Round 172 (#27 A2, spec §3.8): what `cafe daemon status` says about updates, one line each, in plain
 * words; nothing when there is nothing to say.
 */
export function updateLines(u: UpdateHealth | undefined): string[] {
  if (!u) return [];
  const lines: string[] = [];
  const progress = updateProgressLine(u.updating);
  if (progress) lines.push(progress);
  if (u.hold) lines.push(holdLine(u.hold));
  if (u.lastError && !u.hold) lines.push(`${hubCheckFailure(u.lastError)}; retrying by itself`);
  if (u.blocked) lines.push(`follows its hub by hand only: ${u.blocked.replace(/\n/g, "; ")}`);
  if (u.staleSession) lines.push(`a terminal session here runs an older cafe${u.staleSession.version ? ` (${u.staleSession.version})` : ""}; restart that session to load this one (cafe cannot do it there: oh-my-pi, or a session opened with cafe 0.3.0 or older)`);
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
    return { name: "update", level: "warn", detail: `a terminal session here runs an older cafe${u.staleSession.version ? ` (${u.staleSession.version})` : ""} and is refused`, next: "restart oh-my-pi sessions, and pi or Claude Code sessions opened with cafe 0.3.0 or older; newer ones load it by themselves" };
  }
  return undefined;
}
