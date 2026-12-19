import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { closeSync, constants, existsSync, fstatSync, linkSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, renameSync, rmdirSync, unlinkSync, writeFileSync, type Stats } from "node:fs";
import { basename, join, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { CafeFile } from "@cafe/protocol";
import { CAFE_FILE_NAME } from "@cafe/protocol/cafe-file";
import { parseCafeFile, readCafeFile } from "@cafe/protocol/cafe-file";
import { loadConfig } from "../../daemon/src/config.ts";
import { quoteShellArg } from "./shell.ts";

export interface InitOptions {
  dir?: string;
  name?: string;
  description?: string;
  tags?: string;
  scope?: string;
  role?: string;
  concurrency?: string;
  yes?: boolean;
  force?: boolean;
  /** Append `.cafe` to the directory's .gitignore (never silent: tracked rosters are a person's choice). */
  gitignore?: boolean;
  /** Ask the person (default: only when stdin is a TTY and --yes is absent). */
  interactive?: boolean;
}

export interface InitResult {
  file: string;
  identity?: CafeFile;
  next: string[];
  backupFile?: string;
  /** `.cafe` is tracked by git: merging branches can rewrite the roster (#191). */
  gitTracked?: boolean;
  /** `.cafe` was added to .gitignore by this run. */
  gitignoreFile?: string;
  /** Only `.gitignore` was touched; an existing `.cafe` was left as-is (#231). */
  gitignoreOnly?: boolean;
}

function list(value: string | undefined): string[] {
  return value ? value.split(",").map((s) => s.trim()).filter(Boolean) : [];
}

function yamlString(value: string): string {
  return JSON.stringify(value);
}

// #384: start --root sets the mode but returns early when a daemon is already running.
export const HUB_OPTION_ADVICE = "Optional for a multi-machine setup. To make this machine the hub (Root), run `cafe daemon start --root` if the daemon is stopped. If it is running, run `cafe config set mode root` followed by `cafe daemon restart`.";

function initHubAdvice(): string | undefined {
  if (process.env.CAFE_DAEMON) return undefined;
  try {
    const config = loadConfig();
    if (config.root || config.security.tls.rootHostId) return undefined;
    if (config.mode === "root") {
      return "If `cafe daemon status` still shows `mode: daemon`, run `cafe daemon restart` to apply the saved hub mode.";
    }
    return HUB_OPTION_ADVICE;
  } catch {
    // Creating a project identity does not require a readable daemon configuration.
    return undefined;
  }
}

function sameIdentityFile(current: Stats, original: Stats): boolean {
  return current.isFile() && current.dev === original.dev && current.ino === original.ino && current.ctimeMs === original.ctimeMs;
}

/** Whether `.cafe` is tracked by a Git worktree containing `dir` (merging branches can rewrite it). */
export function cafeFileIsGitTracked(dir: string): boolean {
  const probe = spawnSync("git", ["-C", dir, "ls-files", "--error-unmatch", "--", CAFE_FILE_NAME], { encoding: "utf8", timeout: 5000 });
  return probe.status === 0;
}

function isGitWorktree(dir: string): boolean {
  return spawnSync("git", ["-C", dir, "rev-parse", "--is-inside-work-tree"], { encoding: "utf8", timeout: 5000 }).status === 0;
}

function cafeFileIsIgnored(dir: string): boolean {
  return spawnSync("git", ["-C", dir, "check-ignore", "--quiet", "--", CAFE_FILE_NAME], { encoding: "utf8", timeout: 5000 }).status === 0;
}

/** Append `.cafe` to the directory's .gitignore unless it is already there. */
function addToGitignore(dir: string): string | undefined {
  const file = join(dir, ".gitignore");
  const current = existsSync(file) ? readFileSync(file, "utf8") : "";
  if (current.split(/\r?\n/).some((line) => line.trim() === CAFE_FILE_NAME)) return undefined;
  writeFileSync(file, `${current}${current && !current.endsWith("\n") ? "\n" : ""}${CAFE_FILE_NAME}\n`, { mode: 0o644 });
  return file;
}

export async function runInit(opts: InitOptions = {}): Promise<InitResult> {
  const dir = resolve(opts.dir ?? ".");
  const file = join(dir, ".cafe");
  const existing = lstatSync(file, { throwIfNoEntry: false });
  if (existing?.isDirectory()) throw new Error(`${file} is a directory (cafe's data directory); refusing to replace it`);
  // #231: `--gitignore` is its own action. When `.cafe` already exists and no --force is given,
  // only add the ignore entry — that is exactly what the "tracked by git" warning tells a person
  // to run, so it must not fail with "already exists".
  if (existing && !opts.force && opts.gitignore) {
    if (!existing.isFile()) throw new Error(`${file} is not a regular file; edit it in place`);
    const gitignoreFile = addToGitignore(dir);
    return {
      file,
      next: gitignoreFile
        ? [`committed .cafe is still tracked; run \`git rm --cached ${CAFE_FILE_NAME}\` to stop branch merges rewriting this roster`]
        : [`${file} is already ignored`],
      ...(cafeFileIsGitTracked(dir) ? { gitTracked: true } : {}),
      ...(gitignoreFile ? { gitignoreFile } : {}),
      gitignoreOnly: true,
    };
  }
  if (existing && !opts.force) throw new Error(`${file} already exists; edit it in place, or pass --force to replace a standalone identity`);
  if (existing && !existing.isFile()) throw new Error(`${file} is not a regular file; edit it in place`);

  let original: Buffer | undefined;
  if (existing) {
    let current: ReturnType<typeof readCafeFile>;
    try {
      const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        if (!sameIdentityFile(fstatSync(fd), existing)) throw new Error(`${file} changed while preparing the replacement`);
        original = readFileSync(fd);
      } finally {
        closeSync(fd);
      }
      current = parseCafeFile(original.toString("utf8"), file);
    } catch (err) {
      throw new Error(`Repair ${file} in place before running init again. Original kept. ${(err as Error).message}`);
    }
    if (current.team) {
      const count = current.team.members.length;
      throw new Error(`${file} contains a team roster for ${current.team.name} (${count} ${count === 1 ? "member" : "members"}). Original kept. Run cafe team status --dir ${quoteShellArg(dir)} to inspect it, then edit the roster in place.`);
    }
  }

  let name = opts.name;
  let description = opts.description;
  let tags = opts.tags;
  let scope = opts.scope;
  let role = opts.role;
  let concurrency = opts.concurrency;

  mkdirSync(dir, { recursive: true });
  const ask = !opts.yes && opts.interactive !== false && process.stdin.isTTY && process.stdout.isTTY;
  if (ask) {
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    try {
      const question = async (label: string, def: string) => (await rl.question(`${label} (${def}): `)).trim() || def;
      name = await question("name", name || basename(dir));
      description = await question("description", description || "");
      tags = await question("tags, comma-separated", tags || "");
      scope = await question("scope, comma-separated paths", scope || "");
      role = await question("role (barista/customer)", role || "barista");
      concurrency = await question("concurrency (headless workers)", concurrency || "1");
    } finally {
      rl.close();
    }
  }

  name = (name ?? basename(dir)).trim();
  const identity = CafeFile.safeParse({
    name,
    description: description ?? "",
    tags: list(tags),
    scope: list(scope),
    role: role ?? "barista",
    concurrency: Number(concurrency ?? 1),
  });
  if (!identity.success) {
    const issues = identity.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; ");
    throw new Error(`invalid .cafe: ${issues}`);
  }

  const id = identity.data;
  const content = `# Agent identity for cafe. ${basename(dir)} answers Orders matching this description.
# See \`cafe --help\` and the cafe skill. Edit this file, then reconnect the agent.
name: ${yamlString(id.name)}
description: ${yamlString(id.description)}
tags: [${id.tags.map(yamlString).join(", ")}]
scope: [${id.scope.map(yamlString).join(", ")}]
role: ${id.role}
concurrency: ${id.concurrency}
`;
  // Validate the serialized document before it can replace the old file.
  const scratch = mkdtempSync(join(dir, ".cafe-init-"));
  const candidate = join(scratch, ".cafe");
  const stagedBackup = join(scratch, "original");
  let backupFile: string | undefined;
  try {
    writeFileSync(candidate, content, { mode: existing ? existing.mode & 0o777 : 0o644, flag: "wx" });
    readCafeFile(candidate);
    if (existing && original) {
      const checkOriginal = () => {
        if (!sameIdentityFile(lstatSync(file), existing)) {
          throw new Error(`${file} changed while preparing the replacement; edit it in place`);
        }
      };
      checkOriginal();
      const backup = `${file}.bak.${randomUUID()}`;
      writeFileSync(stagedBackup, original, { mode: 0o600, flag: "wx", flush: true });
      linkSync(stagedBackup, backup);
      backupFile = backup;
      checkOriginal();
      renameSync(candidate, file);
    } else {
      writeFileSync(file, content, { mode: 0o644, flag: "wx" });
    }
  } catch (err) {
    if (backupFile) throw new Error(`${(err as Error).message}\nbackup: ${backupFile}`, { cause: err });
    throw err;
  } finally {
    try {
      if (existsSync(candidate)) unlinkSync(candidate);
      if (existsSync(stagedBackup)) unlinkSync(stagedBackup);
      rmdirSync(scratch);
    } catch { /* a scratch cleanup failure must not mask the replacement outcome */ }
  }

  const gitTracked = cafeFileIsGitTracked(dir);
  const gitRepo = isGitWorktree(dir);
  const gitignoreFile = gitRepo && opts.gitignore ? addToGitignore(dir) : undefined;
  const next =
    id.role === "barista"
      ? [`cafe barista start --dir ${dir}`, `pi -e "$(cafe pi-extension-path)"`, `cafe daemon status`]
      : [`cafe skill install`, `cafe ask "your first question"`, `cafe daemon status`];
  const hubAdvice = initHubAdvice();
  if (hubAdvice) next.push(hubAdvice);
  if (gitTracked) {
    next.push(gitignoreFile
      ? `committed .cafe is still tracked; run \`git rm --cached ${CAFE_FILE_NAME}\` to stop branch merges rewriting this roster`
      : `this .cafe is tracked by git; merging branches can rewrite it. Run \`cafe init --gitignore\` to add it to .gitignore`);
  } else if (gitignoreFile) {
    next.push(`added ${CAFE_FILE_NAME} to ${gitignoreFile} as requested`);
  } else if (gitRepo && !cafeFileIsIgnored(dir)) {
    next.push(`this .cafe can hold a runtime roster; add it to .gitignore to avoid branch merges rewriting the team. Run \`cafe init --gitignore\` to add it now`);
  }
  return { file, identity: id, next, ...(backupFile ? { backupFile } : {}), ...(gitTracked ? { gitTracked } : {}), ...(gitignoreFile ? { gitignoreFile } : {}) };
}
