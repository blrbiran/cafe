import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { quoteShellArg } from "@cafe/protocol/shell";

/**
 * Round 162 (spec 2026-12-19 codex session join §3.2, §3.4): `cafe codex install` makes a person's Codex TUI
 * sessions join cafe. Codex runs one command on `SessionStart` and `SessionEnd`; it keys the person's trust by
 * that command's text, so the text never changes: `/bin/sh '<CAFE_HOME>/codex/hook.sh'`. `hook.sh` is cafe's and
 * starts `bin/codex-hook.mjs` with the node and cafe recorded in `codex/hook.json`; the daemon keeps them
 * working (`refreshCodexHook`, the same argv rule as the Claude Code plugin's `cafe.json`).
 */
export const CODEX_EVENTS = ["SessionStart", "SessionEnd"] as const;

export const codexHome = (env: NodeJS.ProcessEnv = process.env): string => env.CODEX_HOME || join(homedir(), ".codex");

export interface CodexHookPlan {
  /** `$CODEX_HOME/hooks.json`. */
  hooksFile: string;
  script: string;
  /** `hook.json`: `{ argv: [node, codex-hook.mjs] }`. */
  argvFile: string;
  command: string;
  argv: string[];
}

export function codexHookPlan(cafeHome: string, argv: string[], env: NodeJS.ProcessEnv = process.env): CodexHookPlan {
  const dir = join(cafeHome, "codex");
  const script = join(dir, "hook.sh");
  return { hooksFile: join(codexHome(env), "hooks.json"), script, argvFile: join(dir, "hook.json"), command: `/bin/sh ${quoteShellArg(script)}`, argv };
}

const scriptText = (cafeHome: string, argv: string[]) =>
  "#!/bin/sh\n# cafe: joins this Codex session to cafe (cafe codex install). The cafe daemon rewrites this file.\n" +
  `CAFE_HOME=${quoteShellArg(cafeHome)} exec ${argv.map(quoteShellArg).join(" ")}\n`;

/** The argv the files hold, while its node and hook entry still exist. */
function workingArgv(plan: CodexHookPlan): string[] | undefined {
  try {
    const argv = (JSON.parse(readFileSync(plan.argvFile, "utf8")) as { argv?: unknown }).argv;
    if (Array.isArray(argv) && argv.length >= 2 && argv.every((a) => typeof a === "string") && existsSync(argv[0]) && existsSync(argv[1])) return argv as string[];
  } catch {
    // missing or unreadable
  }
  return undefined;
}

/** Writes `hook.sh` and `hook.json` for `argv`; true when anything changed. */
function writeScript(cafeHome: string, plan: CodexHookPlan, argv: string[]): boolean {
  let changed = false;
  for (const [path, text] of [[plan.argvFile, `${JSON.stringify({ argv }, null, 2)}\n`], [plan.script, scriptText(cafeHome, argv)]] as const) {
    if (existsSync(path) && readFileSync(path, "utf8") === text) continue;
    writeKeepingMode(path, text, 0o600);
    changed = true;
  }
  return changed;
}

/**
 * The daemon calls this at start: nothing unless the hook was installed; a working argv is kept (a dev checkout
 * or another release starting the daemon does not take the hook over), a broken one (node upgraded, cafe moved)
 * is replaced with `argv`. `hooks.json` is never touched here: its command does not change.
 */
export function refreshCodexHook(cafeHome: string, argv: string[]): "absent" | "unchanged" | "updated" {
  const plan = codexHookPlan(cafeHome, argv);
  if (!existsSync(plan.script) && !existsSync(plan.argvFile)) return "absent";
  return writeScript(cafeHome, plan, workingArgv(plan) ?? argv) ? "updated" : "unchanged";
}

type HooksDoc = { hooks?: Record<string, Array<{ hooks?: Array<{ type?: string; command?: string; timeout?: number }> } & Record<string, unknown>>> } & Record<string, unknown>;

function readHooks(file: string): HooksDoc {
  if (!existsSync(file)) return {};
  let doc: unknown;
  try {
    doc = JSON.parse(readFileSync(file, "utf8"));
  } catch (err) {
    throw new Error(`cannot read ${file}: ${(err as Error).message}; fix or move it, then run this again (nothing was changed)`);
  }
  if (!doc || typeof doc !== "object" || Array.isArray(doc) || ((doc as HooksDoc).hooks !== undefined && (typeof (doc as HooksDoc).hooks !== "object" || Array.isArray((doc as HooksDoc).hooks)))) {
    throw new Error(`${file} is not a Codex hooks file ({"hooks": {…}}); nothing was changed`);
  }
  return doc as HooksDoc;
}

/** `hooks.json` without cafe's command; with `add`, cafe's entry appended for each event. */
function edited(doc: HooksDoc, command: string, add: boolean): HooksDoc {
  const hooks: NonNullable<HooksDoc["hooks"]> = { ...(doc.hooks ?? {}) };
  for (const [event, groups] of Object.entries(hooks)) {
    if (!Array.isArray(groups)) continue;
    const kept = groups
      .map((g) => (Array.isArray(g?.hooks) ? { ...g, hooks: g.hooks.filter((h) => h?.command !== command) } : g))
      .filter((g) => !Array.isArray(g?.hooks) || g.hooks.length > 0);
    if (kept.length) hooks[event] = kept;
    else delete hooks[event];
  }
  if (add) for (const event of CODEX_EVENTS) hooks[event] = [...(hooks[event] ?? []), { hooks: [{ type: "command", command, timeout: 10 }] }];
  return { ...doc, hooks };
}

/** Where to write: a symlinked `hooks.json` (a dotfiles checkout) is written at its target. */
const target = (file: string) => (existsSync(file) && lstatSync(file).isSymbolicLink() ? realpathSync(file) : file);

function writeKeepingMode(path: string, text: string, mode: number): void {
  mkdirSync(dirname(path), { recursive: true });
  const keep = existsSync(path) ? statSync(path).mode & 0o777 : mode;
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, text, { mode: keep });
  chmodSync(tmp, keep);
  renameSync(tmp, path);
}

export interface CodexHookResult {
  hooksFile: string;
  command: string;
  /** The `hooks.json` text written (or that would be, with dry run). */
  text: string;
}

export function installCodexHook(cafeHome: string, plan: CodexHookPlan, dryRun = false): CodexHookResult {
  const file = target(plan.hooksFile);
  const text = `${JSON.stringify(edited(readHooks(file), plan.command, true), null, 2)}\n`;
  if (!dryRun) {
    writeScript(cafeHome, plan, workingArgv(plan) ?? plan.argv);
    writeKeepingMode(file, text, 0o644);
  }
  return { hooksFile: file, command: plan.command, text };
}

export function uninstallCodexHook(plan: CodexHookPlan): { hooksFile: string; removed: boolean } {
  const file = target(plan.hooksFile);
  const doc = readHooks(file);
  const before = JSON.stringify(doc.hooks ?? {});
  const next = edited(doc, plan.command, false);
  const removed = JSON.stringify(next.hooks) !== before;
  if (removed) writeKeepingMode(file, `${JSON.stringify(next, null, 2)}\n`, 0o644);
  rmSync(plan.script, { force: true });
  rmSync(plan.argvFile, { force: true });
  return { hooksFile: file, removed };
}

/** For `cafe doctor`: whether Codex sessions join, and whether the hook still runs. */
export function codexHookState(cafeHome: string, env: NodeJS.ProcessEnv = process.env): { state: "installed" | "absent" | "broken"; detail: string } {
  const plan = codexHookPlan(cafeHome, [], env);
  let listed = false;
  try {
    const hooks = readHooks(target(plan.hooksFile)).hooks ?? {};
    listed = CODEX_EVENTS.every((event) => (hooks[event] ?? []).some((g) => g?.hooks?.some((h) => h?.command === plan.command)));
  } catch (err) {
    return { state: "broken", detail: (err as Error).message };
  }
  if (!listed) return { state: "absent", detail: "Codex sessions do not join cafe by themselves (optional)" };
  if (!existsSync(plan.script) || !workingArgv(plan)) return { state: "broken", detail: `${plan.script} or the node / cafe it runs is missing` };
  return { state: "installed", detail: `Codex TUI sessions in a Barista directory join cafe (${plan.hooksFile})` };
}
