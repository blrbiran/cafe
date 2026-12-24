import { existsSync } from "node:fs";
import { join } from "node:path";
import type { AgentIdentity, AgentRecord } from "@cafe/protocol";
import type { CafeClient } from "@cafe/protocol/client";
import { cafeHomeOf } from "@cafe/protocol/home";
import { mayPass, reloads } from "@cafe/protocol/self-reload";

/** This process is the new code of a session that replaced itself. */
export const replacedItself = (): boolean => reloads.count() > 0;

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
  /** This is the new code and it has not been connected yet: the update may still be in progress. */
  private arriving = replacedItself();
  private client: CafeClient | undefined;
  private readonly holder: { idle(): boolean; stop(): unknown; log(message: string): void };
  private readonly exec: (file: string, args: string[]) => void;

  constructor(holder: SelfReplacement["holder"], exec: SelfReplacement["exec"] = (file, args) => process.execve!(file, args, process.env)) {
    this.holder = holder;
    this.exec = exec;
  }

  canReplace(): boolean {
    // The daemon stops and starts the workers it supervises around an update.
    return process.env.CAFE_HEADLESS !== "1" && reloads.delay() !== undefined && !!launcher();
  }

  /** Watch this holder's client. */
  watch(client: CafeClient): void {
    this.client = client;
    client.onConnect(() => {
      this.arriving = false;
      reloads.reset();
    });
  }

  /**
   * Connect. Without a record the holder is not on the network yet: this process is being replaced, or
   * it is the new code and the client keeps dialling. `onConnect` says when it is.
   */
  async connect(client: CafeClient, identity: AgentIdentity): Promise<AgentRecord | undefined> {
    try {
      return await client.connect(identity);
    } catch (error) {
      if (this.pending) return undefined;
      if (!this.arriving || !mayPass(error)) throw error;
      this.holder.log(`${(error as Error).message}; trying again`);
      return undefined;
    }
  }

  replace(): void {
    if (this.pending) return;
    this.pending = true;
    this.holder.log("this machine now runs a newer cafe; loading it");
    setTimeout(() => void this.whenIdle(), reloads.delay());
  }

  private async whenIdle(): Promise<void> {
    while (!this.holder.idle()) await new Promise((r) => setTimeout(r, 200));
    // A failed execve aborts the process and cannot be caught: look before stopping anything.
    const bin = launcher();
    if (!bin || !existsSync(process.execPath)) {
      this.holder.log("the new cafe cannot be loaded (its files are gone); restart this session");
      this.pending = false;
      this.client?.redial();
      return;
    }
    await this.holder.stop();
    reloads.add();
    this.exec(process.execPath, [process.execPath, ...process.execArgv, bin, ...process.argv.slice(2)]);
  }
}
