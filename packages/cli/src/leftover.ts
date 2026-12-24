import type { LeftoverProcess } from "@cafe/protocol/views";
import { api, time } from "./context.ts";

/** What stopped background agents left running (#553). `undefined`: not known, which never fails the stop that asked. */
export async function readLeftover(of: { rosterDirs?: string[]; dir?: string }): Promise<LeftoverProcess[] | undefined> {
  const query = new URLSearchParams([...(of.rosterDirs ?? []).map((dir) => ["rosterDir", dir]), ...(of.dir ? [["dir", of.dir]] : [])]);
  return api<{ leftover: LeftoverProcess[] }>(`/api/leftovers?${query}`).then((r) => r.leftover, () => undefined);
}

export const leftoverText = (p: LeftoverProcess) => `${p.pid}  ${p.command}  (${p.member ?? p.dir ?? "a background agent"}, since ${time(p.startedAt)})`;

/** No command to end them: only a person knows whether one is still in use. Nothing to say when none was found. */
export function leftoverLines(leftover: LeftoverProcess[] | undefined): string[] {
  if (!leftover) return ["could not check whether a stopped agent left programs running\nnext: cafe doctor"];
  return leftover.length ? ["still running, started by an agent that has stopped since (Cafe does not end them; someone may be using one):", ...leftover.map((p) => `  ${leftoverText(p)}`)] : [];
}
