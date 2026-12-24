import { createHash } from "node:crypto";
import { lstatSync } from "node:fs";
import { join } from "node:path";
import { readKeyFile } from "./key-file.ts";

/** The CLI's owner key file under a Cafe Home (`orderOwnerKey()` in the CLI creates it). */
export const ORDER_OWNER_KEY_FILE = "order-owner.key";

/**
 * Spec 2026-12-19 one person rev.3 §4.6: who the person at this Home is — the digest of the CLI's
 * owner key. No readable key means no person yet. The digest is kept until the file changes, so one
 * `lstat` per check and a recreated key counts without a restart.
 */
export class HomePerson {
  private readonly file: string;
  private readonly log?: (message: string) => void;
  private cached?: { stamp: string; digest: string | undefined };

  constructor(home: string, log?: (message: string) => void) {
    this.file = join(home, ORDER_OWNER_KEY_FILE);
    this.log = log;
  }

  digest(): string | undefined {
    let stamp: string;
    try {
      const stat = lstatSync(this.file);
      stamp = `${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.mode}`;
    } catch {
      return undefined;
    }
    if (this.cached?.stamp !== stamp) {
      let digest: string | undefined;
      try {
        digest = createHash("sha256").update(readKeyFile(this.file, this.log)).digest("hex");
      } catch (error) {
        this.log?.(`the owner key is ignored: ${(error as Error).message}`);
      }
      this.cached = { stamp, digest };
    }
    return this.cached.digest;
  }
}
