import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { AgentResumeStore } from "@cafe/protocol/client";
import type { Handover } from "./self-reload.ts";

/** Round 192: a background member, whose conversation and work cafe continues after it restarts the process. */
export const isBackground = (): boolean => process.env.CAFE_HEADLESS === "1";

/** Put before a wake whose run the last process did not finish. */
export const CUT_OFF_WAKE = "Cafe restarted and cut off your last run, which was about the message below. Look at what that run already did, then go on from there; do not repeat a step that is finished.\n\n";

/** The previous process's place in its conversations. An unreadable or unknown one is a new start. */
export function savedWork(store: AgentResumeStore | undefined): Handover | undefined {
  const saved = store?.work?.load() as Handover | undefined;
  if (!saved) return undefined;
  const lists = [saved.asked, saved.reports, saved.delegations, saved.lastAsked, saved.wakes, saved.observed?.failed, saved.observed?.waiting, saved.observed?.seenOrders, saved.observed?.seenWaits];
  if (saved.v !== 1 || !lists.every(Array.isArray)) throw new Error("the saved state has an unknown format");
  // The queue has a file of its own.
  return { ...saved, queue: [] };
}

/**
 * Keeps `.work` equal to the session's state: at most one write per turn of the event loop, none when
 * nothing changed. `close` writes the last one: what arrives while the session is ending has not
 * reached it, and the next process hears it again from the daemon.
 */
export function workFile(snapshot: () => Handover | undefined, failed: (message: string) => void) {
  let store: AgentResumeStore["work"];
  let last: string | undefined;
  let scheduled = false;
  let warned = false;
  const write = () => {
    scheduled = false;
    if (!store) return;
    try {
      const work = snapshot();
      const next = work && JSON.stringify(work);
      if (!next || next === last) return;
      store.save(work);
      last = next;
    } catch (error) {
      if (!warned) failed((error as Error).message);
      warned = true;
    }
  };
  return {
    open(s: AgentResumeStore["work"]): void { store = s; last = undefined; },
    changed(): void {
      if (!store || scheduled) return;
      scheduled = true;
      setImmediate(write);
    },
    close(): void { write(); store = undefined; },
  };
}

/**
 * The first to hear that this process ends. pi aborts the run and only later says the session is over,
 * and would start the next Order in between; omp says nothing at all.
 */
export function onTerminate(fn: () => void): () => void {
  const listener = () => {
    fn();
    // With no other listener, ours must not be what keeps the process alive.
    if (process.listenerCount("SIGTERM") === 1) process.exit(143);
  };
  process.prependListener("SIGTERM", listener);
  return () => { process.off("SIGTERM", listener); };
}

/** A continued conversation brings its old model with it; a member uses the person's current default. */
export async function useDefaultModel(pi: ExtensionAPI, ctx: ExtensionContext): Promise<void> {
  if (process.argv.some((arg) => /^--(model|provider)(=|$)/.test(arg))) return;
  try {
    let wanted: string | undefined;
    let level: string | undefined;
    const omp = (pi as unknown as { pi?: { settings?: { getModelRole?(role: string): string | undefined } } }).pi;
    if (omp) {
      [, wanted, level] = /^(.+?)(?::(off|minimal|low|medium|high|xhigh|max))?$/.exec(omp.settings?.getModelRole?.("default") ?? "") ?? [];
    } else {
      const { SettingsManager } = await import("@earendil-works/pi-coding-agent");
      const settings = SettingsManager.create(ctx.cwd);
      const [provider, id] = [settings.getDefaultProvider(), settings.getDefaultModel()];
      if (provider && id) {
        wanted = `${provider}/${id}`;
        level = settings.getModelThinkingLevel?.(provider, id) ?? settings.getDefaultThinkingLevel();
      }
    }
    const slash = wanted?.indexOf("/") ?? -1;
    if (!wanted || slash < 1) return;
    if (`${ctx.model?.provider}/${ctx.model?.id}` !== wanted) {
      const model = ctx.modelRegistry.find(wanted.slice(0, slash), wanted.slice(slash + 1));
      if (!model || !await pi.setModel(model)) return;
    }
    if (level && pi.getThinkingLevel() !== level) pi.setThinkingLevel(level as Parameters<ExtensionAPI["setThinkingLevel"]>[0]);
  } catch {
    // The conversation's own model still works.
  }
}
