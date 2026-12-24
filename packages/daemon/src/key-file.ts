import { closeSync, constants, fchmodSync, fstatSync, openSync, readFileSync } from "node:fs";

/** What makes a key file unusable. The message names the path, never the content. */
export class KeyFileError extends Error {
  readonly reason: "missing" | "invalid";
  constructor(reason: "missing" | "invalid", message: string) {
    super(message);
    this.reason = reason;
  }
}

export const KEY_HEX = /^[0-9a-f]{64}$/;

/**
 * The one way to read a local key (`operator.key`, `order-owner.key`): 64 hex characters in a regular
 * file. Permissions that let other users in are tightened to 0600, on the descriptor that is read, and
 * the key still counts: refusing it would lock the person out of their own work (#548).
 */
export function readKeyFile(path: string, log?: (message: string) => void): string {
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") throw new KeyFileError("missing", `${path} does not exist`);
    throw new KeyFileError("invalid", code === "ELOOP" ? `${path} is a symbolic link, not a key file` : `${path} cannot be read (${code ?? "unknown error"})`);
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) throw new KeyFileError("invalid", `${path} is not a regular file`);
    if ((stat.mode & 0o077) !== 0) {
      try { fchmodSync(fd, 0o600); } catch (error) {
        throw new KeyFileError("invalid", `${path} is open to other users and its permissions cannot be changed (${(error as NodeJS.ErrnoException).code ?? "unknown error"})`);
      }
      log?.(`tightened ${path} permissions to 0600`);
    }
    const key = readFileSync(fd, "utf8");
    if (!KEY_HEX.test(key)) throw new KeyFileError("invalid", `${path} does not hold a cafe key (64 hex characters)`);
    return key;
  } finally {
    closeSync(fd);
  }
}
