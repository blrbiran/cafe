/** Byte classifier used only by the isolated K1b experiment, never by the daemon. */
import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";

const CAP = 64 * 1024;
const digest = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

type Anchor = { dev: string; ino: string; start: number; end: number; hash: string };
export type ByteWitness = { anchor?: Anchor; length: number; hash: string };

function readExactly(fd: number, start: number, length: number): Buffer {
  if (!Number.isSafeInteger(start) || start < 0 || !Number.isInteger(length) || length < 0 || length > CAP + 1) {
    throw new Error("invalid probe range");
  }
  const bytes = Buffer.alloc(length);
  for (let read = 0; read < length;) {
    const n = readSync(fd, bytes, read, length - read, start + read);
    if (!n) throw new Error("short journal read");
    read += n;
  }
  return bytes;
}

function openJournal(file: string): number | undefined {
  try { return openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

export function prepareWitness(file: string, line: Buffer): ByteWitness {
  if (!line.length || line.length > CAP || line.indexOf(10) !== line.length - 1) throw new Error("invalid witness frame");
  const w = { length: line.length, hash: digest(line) };
  const fd = openJournal(file);
  if (fd === undefined) return w;
  try {
    const st = fstatSync(fd, { bigint: true });
    const end = Number(st.size);
    if (!st.isFile() || !Number.isSafeInteger(end)) throw new Error("invalid journal identity");
    const start = Math.max(0, end - CAP - 1);
    const tail = readExactly(fd, start, end - start);
    if (end && tail.at(-1) !== 10) throw new Error("incomplete anchor");
    const previous = tail.length > 1 ? tail.lastIndexOf(10, tail.length - 2) : -1;
    if (previous < 0 && start !== 0 || tail.length - previous - 1 > CAP) throw new Error("oversize anchor");
    const bytes = tail.subarray(previous + 1);
    return { ...w, anchor: { dev: String(st.dev), ino: String(st.ino), start: end - bytes.length, end, hash: digest(bytes) } };
  } finally { closeSync(fd); }
}

export function checkWitness(file: string, witness: ByteWitness): "unwritten" | "complete" | "unknown" {
  try {
    if (!Number.isInteger(witness.length) || witness.length < 1 || witness.length > CAP) return "unknown";
    const fd = openJournal(file);
    if (fd === undefined) return witness.anchor ? "unknown" : "unwritten";
    try {
      const st = fstatSync(fd, { bigint: true });
      const observed = Number(st.size);
      if (!st.isFile() || !Number.isSafeInteger(observed)) return "unknown";
      const anchor = witness.anchor;
      const offset = anchor?.end ?? 0;
      if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(offset + witness.length)) return "unknown";
      if (observed !== offset && observed !== offset + witness.length) return "unknown";
      if (anchor) {
        if (String(st.dev) !== anchor.dev || String(st.ino) !== anchor.ino || offset - anchor.start > CAP) return "unknown";
        const bytes = readExactly(fd, anchor.start, offset - anchor.start);
        if (digest(bytes) !== anchor.hash || (offset > 0 && bytes.at(-1) !== 10)) return "unknown";
      }
      if (observed === offset) return anchor ? "unwritten" : "unknown";
      const frame = readExactly(fd, offset, witness.length);
      if (fstatSync(fd, { bigint: true }).size !== st.size || frame.indexOf(10) !== frame.length - 1 || digest(frame) !== witness.hash) return "unknown";
      return "complete";
    } finally { closeSync(fd); }
  } catch { return "unknown"; }
}
