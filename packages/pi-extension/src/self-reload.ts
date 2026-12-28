import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { ChannelDigest, Order } from "@cafe/protocol";
import type { AgentResumeState, CafeClient, OrderHandle } from "@cafe/protocol/client";
import { reloads } from "@cafe/protocol/self-reload";
import type { CancelledOrder } from "./cafe.ts";

export const RELOAD_COMMAND = "cafe-reload";

/** What the old code leaves for the new one. The slot is on `globalThis`: a reload keeps the process. */
const SLOT = Symbol.for("cafe.pi-reload");

export type Pair = { threadId: string; orderId: string };
/**
 * Round 188: an open session's place in its conversations, as plain data. It always goes from older to
 * newer code: a later format gets a new `v` and still reads this one.
 */
export interface Handover {
  v: 1;
  /** The Agent this session is; only the asker may read an Order's results. */
  resume?: AgentResumeState;
  asked: Array<Pair & { handedBack?: boolean; concluded?: boolean; seenIds: string[]; collected?: Array<[string, string]> }>;
  reports: Array<Pair & { closedAt: number; woke: boolean; seen: string[] }>;
  delegations: Array<{ parentThreadId: string; parentOrderId: string; childThreadId: string; /** The round it waits for; absent before Round 197. */ childOrderId?: string; wokeAt?: number; lastReply?: string; lastDecline?: string; replyShown?: boolean; closed?: boolean; finals?: string[] }>;
  lastDelegationWake?: string;
  lastAsked: Array<[string, string]>;
  lastFinished?: Pair & { from: string; at: number };
  /** Orders received and not started. Members with a queue file get theirs from the daemon again. */
  queue: Array<{ order: Order; attachments?: OrderHandle["attachments"]; arrivedAt: number; held?: true }>;
  /** An observer's failures and waiting members it has not reviewed, and those it has. */
  observed: {
    failed: Array<[string, Pick<ChannelDigest["threads"][number], "threadId" | "summary">]>;
    waiting: Array<[string, NonNullable<ChannelDigest["waiting"]>[number], string]>;
    seenOrders: string[];
    seenWaits: string[];
  };
  /** Results that arrived but have not woken the model yet. */
  wakes: Array<{ message: { customType: string; content: string; display: boolean; details?: unknown }; pairs: Pair[]; notice: string; parent?: Pair; /** Round 192: its run had begun, or it comes again after such a run was cut off. */ run?: "begun" | "again" }>;
  /** Round 192: what the continued conversation still shows and the model must leave alone. */
  over?: { withdrawn: Array<[string, string]>; cancelled: CancelledOrder[]; untold: CancelledOrder[] };
}

function leaveHandover(h: Handover): void {
  (globalThis as Record<symbol, unknown>)[SLOT] = structuredClone(h);
}

/** Taken once, on `session_start` with reason `reload`. The slot is empty unless a reload is running. */
export function takeHandover(): Handover | undefined {
  const slots = globalThis as Record<symbol, unknown>;
  const left = slots[SLOT] as Handover | undefined;
  delete slots[SLOT];
  return left?.v === 1 ? left : undefined;
}

/**
 * Round 187: this machine's daemon moved to a newer protocol, so this extension's code is out of date
 * and the file it was loaded from is not. pi reloads extensions in place and keeps the conversation.
 * Only a command handler may reload, so cafe dispatches a command of its own once `ready` allows.
 *
 * omp cannot: its reload keeps the loaded extension code, and it sends the command to the model.
 */
export function selfReload(pi: ExtensionAPI, opts: { supported: boolean; ready(): boolean; handover(): Handover; notice(): void }) {
  let pending = false;
  let client: CafeClient | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  if (opts.supported) {
    pi.registerCommand(RELOAD_COMMAND, {
      description: "internal: cafe loads its new version",
      handler: async (_args, ctx) => {
        if (!pending) return;
        leaveHandover(opts.handover());
        // pi can refuse (it is compacting). The next conversation in this process must not find it.
        try { await ctx.reload(); } finally { takeHandover(); }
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
