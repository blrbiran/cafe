import { createHash } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";

/** The CLI's owner key file under a Cafe Home (`orderOwnerKey()` in the CLI creates it). */
export const ORDER_OWNER_KEY_FILE = "order-owner.key";

/**
 * Spec 2026-12-19 one person rev.3 §4.6: who the person at this Home is — the digest of the CLI's
 * owner key, read the way the CLI reads it (a regular mode-0600 file of 64 hex characters). A missing
 * or loose file means no person yet. The digest is kept until the file changes, so one `lstat` per
 * check and a recreated key counts without a restart.
 */
export class HomePerson {
  private readonly file: string;
  private cached?: { stamp: string; digest: string | undefined };

  constructor(home: string) {
    this.file = join(home, ORDER_OWNER_KEY_FILE);
  }

  digest(): string | undefined {
    let stamp: string;
    try {
      const stat = lstatSync(this.file);
      if (!stat.isFile() || (stat.mode & 0o077) !== 0) return undefined;
      stamp = `${stat.ino}:${stat.size}:${stat.mtimeMs}`;
    } catch {
      return undefined;
    }
    if (this.cached?.stamp !== stamp) {
      let digest: string | undefined;
      try {
        const key = readFileSync(this.file, "utf8");
        digest = /^[0-9a-f]{64}$/.test(key) ? createHash("sha256").update(key).digest("hex") : undefined;
      } catch {
        digest = undefined;
      }
      this.cached = { stamp, digest };
    }
    return this.cached.digest;
  }
}
