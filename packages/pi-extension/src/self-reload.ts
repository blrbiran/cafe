import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { CafeClient } from "@cafe/protocol/client";
import { reloads } from "@cafe/protocol/self-reload";

export const RELOAD_COMMAND = "cafe-reload";

/**
 * Round 187: this machine's daemon moved to a newer protocol, so this extension's code is out of date
 * and the file it was loaded from is not. pi reloads extensions in place and keeps the conversation.
 * Only a command handler may reload, so cafe dispatches a command of its own once `ready` allows.
 *
 * omp cannot: its reload keeps the loaded extension code, and it sends the command to the model.
 */
export function selfReload(pi: ExtensionAPI, opts: { supported: boolean; ready(): boolean; before(): void; notice(): void }) {
  let pending = false;
  let told = false;
  let client: CafeClient | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  if (opts.supported) {
    pi.registerCommand(RELOAD_COMMAND, {
      description: "internal: cafe loads its new version",
      handler: async (_args, ctx) => {
        if (!pending) return;
        if (!told) opts.before();
        told = true;
        await ctx.reload();
      },
    });
    // A pi that does not dispatch the command must not send its text to the model.
    pi.on("input", (event) => event.text === `/${RELOAD_COMMAND}` ? { action: "handled" as const } : undefined);
  }
  const wait = (ms: number) => { timer = setTimeout(tick, ms); (timer as { unref?: () => void }).unref?.(); };
  const tick = () => {
    if (!pending) return;
    if (reloads.delay() === undefined) {
      // pi never reloaded. Dial again as an ordinary old session: the daemon then says what to do and lists it.
      pending = false;
      client?.redial();
      return;
    }
    if (!opts.ready()) return wait(1_000);
    reloads.add();
    pi.sendUserMessage(`/${RELOAD_COMMAND}`, { expandPromptTemplates: true });
    // Still here later: pi did not reload (it was compacting, or does not know the option).
    wait(reloads.delay() ?? 10_000);
  };
  return {
    outdated: {
      canReplace: () => opts.supported && reloads.delay() !== undefined,
      replace: () => {
        if (pending) return;
        pending = true;
        opts.notice();
        wait(reloads.delay()!);
      },
    },
    watch(c: CafeClient): void {
      client = c;
      c.onConnect(() => reloads.reset());
    },
    get pending() { return pending; },
    /** The session ends or is being reloaded. */
    stop(): void { pending = false; client = undefined; clearTimeout(timer); },
  };
}

/** Text the person is typing would survive a reload, but not without a flicker under their hands. */
export function typing(ctx: ExtensionContext | undefined): boolean {
  try { return !!(ctx?.ui as { getEditorText?: () => string } | undefined)?.getEditorText?.()?.trim(); } catch { return false; }
}
