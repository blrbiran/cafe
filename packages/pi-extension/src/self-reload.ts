import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

export const RELOAD_COMMAND = "cafe-reload";
/** Attempts of this pi, across reloads; a successful connection removes it. Same rule as the CLI's `self-replace.ts`. */
const RELOADS_ENV = "CAFE_RELOADS";
const DELAYS_MS = [0, 10_000, 60_000, 5 * 60_000];
const attempts = () => Number(process.env[RELOADS_ENV]) || 0;

/**
 * Round 187: this machine's daemon moved to a newer protocol, so this extension's code is out of date
 * and the file it was loaded from is not. pi reloads extensions in place and keeps the conversation.
 * Only a command handler may reload, so cafe dispatches a command of its own once `ready` allows.
 *
 * omp cannot: its reload keeps the loaded extension code, and it sends the command to the model.
 */
export function selfReload(pi: ExtensionAPI, opts: { supported: boolean; ready(): boolean; before(): void; status(text: string): void }) {
  let pending = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  if (opts.supported) {
    pi.registerCommand(RELOAD_COMMAND, {
      description: "internal: cafe loads its new version",
      handler: async (_args, ctx) => {
        if (!pending) return;
        opts.before();
        await ctx.reload();
      },
    });
    // A pi that does not dispatch the command must not send its text to the model.
    pi.on("input", (event) => event.text === `/${RELOAD_COMMAND}` ? { action: "handled" as const } : undefined);
  }
  const wait = (ms: number) => { timer = setTimeout(tick, ms); (timer as { unref?: () => void }).unref?.(); };
  const tick = () => {
    if (!pending) return;
    if (attempts() >= DELAYS_MS.length) return opts.status("the newer version did not load; restart this session");
    if (!opts.ready()) return wait(1_000);
    process.env[RELOADS_ENV] = String(attempts() + 1);
    pi.sendUserMessage(`/${RELOAD_COMMAND}`, { expandPromptTemplates: true });
    // Still here later: pi did not reload (it was compacting, or does not know the option).
    wait(DELAYS_MS[attempts()] ?? 10_000);
  };
  return {
    outdated: {
      canReplace: () => opts.supported && attempts() < DELAYS_MS.length,
      replace: () => {
        if (pending) return;
        pending = true;
        opts.status("a newer version is on this machine; loading it when this session is idle");
        wait(DELAYS_MS[attempts()]!);
      },
    },
    /** This is the new code of a session that reloaded itself. */
    reloaded: () => attempts() > 0,
    get pending() { return pending; },
    connected(): void { delete process.env[RELOADS_ENV]; },
    /** The session ends or is being reloaded. */
    stop(): void { pending = false; clearTimeout(timer); },
  };
}

/** Text the person is typing would survive a reload, but not without a flicker under their hands. */
export function typing(ctx: ExtensionContext | undefined): boolean {
  try { return !!(ctx?.ui as { getEditorText?: () => string } | undefined)?.getEditorText?.()?.trim(); } catch { return false; }
}
