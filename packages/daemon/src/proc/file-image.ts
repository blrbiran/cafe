import { randomUUID } from "node:crypto";
import { closeSync, constants, fchmodSync, fstatSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname } from "node:path";

/** Bytes and mode are restorable; device/inode identify the exact file that was observed. */
export interface FileImage { bytes: Buffer; mode: number; dev: number; ino: number }

export function readFileImage(path: string): FileImage | undefined {
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1) throw new Error(`${basename(path)} must be a regular, unshared file`);
    return { bytes: readFileSync(fd), mode: stat.mode & 0o777, dev: stat.dev, ino: stat.ino };
  } finally {
    closeSync(fd);
  }
}

export function assertFileImage(path: string, expected: FileImage | undefined): void {
  const current = readFileImage(path);
  if (!current && !expected) return;
  if (!current || !expected || current.dev !== expected.dev || current.ino !== expected.ino ||
      current.mode !== expected.mode || !current.bytes.equals(expected.bytes)) {
    throw new Error(`${basename(path)} changed during installation; its current contents were kept`);
  }
}

export function replaceFileImage(path: string, bytes: Buffer, mode: number, beforeReplace?: () => void): FileImage {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp-${randomUUID()}`;
  const fd = openSync(tmp, "wx", 0o600);
  try {
    let stat;
    try {
      writeFileSync(fd, bytes);
      fchmodSync(fd, mode);
      stat = fstatSync(fd);
    } finally {
      closeSync(fd);
    }
    beforeReplace?.();
    renameSync(tmp, path);
    return { bytes, mode, dev: stat.dev, ino: stat.ino };
  } finally {
    rmSync(tmp, { force: true });
  }
}
