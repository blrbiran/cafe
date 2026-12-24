import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** Why a member is not coming back by itself. */
export interface Leaving {
  /** Told to whoever asked an Order it did not finish. */
  reason: string;
  /** A person ended it: its next start is a new conversation. A member a terminal took over keeps its own. */
  forget: boolean;
}

const LEFT = ".json.left";

/**
 * What one background member keeps between its processes, in `<home>/agent-identities` (Round 192):
 * `<id>.json` (its Agent ID), `.queue` (Orders it received), `.work` (what it handed out), the
 * conversation directory `<id>/`, and `.left` while cafe ends what a stopped member left behind.
 */
export class MemberFiles {
  private readonly dir: string;

  constructor(home: string) {
    this.dir = join(home, "agent-identities");
  }

  /** Who the member is, never how it runs: its directory, runtime and access can change under it. */
  static id(who: readonly unknown[]): string {
    return createHash("sha256").update(JSON.stringify(who)).digest("hex");
  }

  state(id: string): string { return join(this.dir, `${id}.json`); }

  /** The conversation this member continues. What it runs on and may touch is part of which one that is. */
  conversation(id: string, kind: readonly unknown[]): string {
    const dir = join(this.dir, id, MemberFiles.id(kind).slice(0, 16));
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    return dir;
  }

  known(id: string): boolean { return existsSync(this.state(id)) || existsSync(join(this.dir, id)); }

  markLeft(id: string, why: Leaving): void {
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const earlier = this.left(id);
    const file = join(this.dir, id + LEFT);
    writeFileSync(`${file}.tmp`, JSON.stringify({ reason: why.reason, forget: why.forget || !!earlier?.forget }), { mode: 0o600 });
    renameSync(`${file}.tmp`, file);
  }

  left(id: string): Leaving | undefined {
    try {
      const v = JSON.parse(readFileSync(join(this.dir, id + LEFT), "utf8")) as Partial<Leaving>;
      return { reason: typeof v.reason === "string" ? v.reason : "the member was stopped", forget: v.forget !== false };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      return { reason: "the member was stopped", forget: true };
    }
  }

  allLeft(): string[] {
    try { return readdirSync(this.dir).flatMap((name) => /^([0-9a-f]{64})\.json\.left$/.exec(name)?.[1] ?? []); }
    catch { return []; }
  }

  /** The mark goes last: until then a restart of the daemon does this again. */
  clearLeft(id: string): void {
    const why = this.left(id);
    if (!why) return;
    rmSync(`${this.state(id)}.queue`, { force: true });
    if (why.forget) {
      rmSync(`${this.state(id)}.work`, { force: true });
      rmSync(join(this.dir, id), { recursive: true, force: true });
    }
    rmSync(join(this.dir, id + LEFT), { force: true });
  }
}
