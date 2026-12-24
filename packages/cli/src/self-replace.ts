import { existsSync } from "node:fs";
import { join } from "node:path";
import type { AgentIdentity, AgentRecord } from "@cafe/protocol";
import type { CafeClient } from "@cafe/protocol/client";
import { cafeHomeOf } from "@cafe/protocol/home";

/** Attempts of this session, across `execve`; a successful connection removes it. */
export const RELOADS_ENV = "CAFE_RELOADS";
/** During an update the launcher picks the new release only once its health check passed. */
const DELAYS_MS = [0, 10_000, 60_000, 5 * 60_000];
const attempts = () => Number(process.env[RELOADS_ENV]) || 0;

/** This process is the new code of a session that replaced itself. */
export const replacedItself = (): boolean => attempts() > 0;

/** The launcher to run: the one that started this process, or the Home's current release when that one is gone. */
export function launcher(own = process.argv[1], home = cafeHomeOf()): string | undefined {
  return [own, join(home, "current", "bin", "cafe.js")].find((file) => !!file && existsSync(file));
}

/**
 * Round 187: a long-lived CLI process whose daemon moved to a newer protocol runs the new code in its
 * place (`process.execve`: same PID, pipes and terminal). Pass it to `CafeClient` as `outdated`.
 *
 * The holder starts no new Order while `pending`, and says when it is `idle`.
 */
export class SelfReplacement {
  /** The daemon refused this code; it is replaced as soon as the holder is idle. */
  pending = false;
  private readonly holder: { idle(): boolean; stop(): unknown; log(message: string): void };
  private readonly exec: (file: string, args: string[]) => void;

  constructor(holder: SelfReplacement["holder"], exec: SelfReplacement["exec"] = (file, args) => process.execve!(file, args, process.env)) {
    this.holder = holder;
    this.exec = exec;
  }

  canReplace(): boolean {
    // The daemon stops and starts the workers it supervises around an update.
    return process.env.CAFE_HEADLESS !== "1" && attempts() < DELAYS_MS.length && !!launcher();
  }

  /** Connect, or resolve without a record when the refusal means this process is being replaced. */
  async connect(client: CafeClient, identity: AgentIdentity): Promise<AgentRecord | undefined> {
    try {
      return await client.connect(identity);
    } catch (error) {
      if (this.pending) return undefined;
      throw error;
    }
  }

  /** The options a client of this holder needs. */
  watch(client: CafeClient): void {
    // A connection worked: the next mismatch starts counting again.
    client.onConnect(() => { delete process.env[RELOADS_ENV]; });
  }

  replace(): void {
    if (this.pending) return;
    this.pending = true;
    this.holder.log("this machine now runs a newer cafe; loading it");
    setTimeout(() => void this.whenIdle(), DELAYS_MS[attempts()]);
  }

  private async whenIdle(): Promise<void> {
    while (!this.holder.idle()) await new Promise((r) => setTimeout(r, 200));
    // A failed execve aborts the process and cannot be caught: look before stopping anything.
    const bin = launcher();
    if (!bin || !existsSync(process.execPath)) {
      this.holder.log("the new cafe cannot be loaded (its files are gone); restart this session");
      return;
    }
    await this.holder.stop();
    process.env[RELOADS_ENV] = String(attempts() + 1);
    this.exec(process.execPath, [process.execPath, ...process.execArgv, bin, ...process.argv.slice(2)]);
  }
}
