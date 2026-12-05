import { createHash } from "node:crypto";
import { constants, type BigIntStats } from "node:fs";
import { link, lstat, open, type FileHandle } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { OrderAssignmentReference, type ThreadEnvelope } from "@cafe/protocol";

const CHUNK_BYTES = 64 * 1024;
const MAX_FRAME_BYTES = 128 * 1024 * 1024;
const LF = 0x0a;
const OPEN_FLAGS = constants.O_NOFOLLOW | constants.O_NONBLOCK;

interface CreationIds {
  eventId: string;
  threadId: string;
  orderId: string;
}

interface CreationWitness extends CreationIds {
  version: 1;
  dev: string;
  ino: string;
  baseLength: number;
  anchorStart: number;
  anchorHash: string;
  frameLength: number;
  frameHash: string;
  stagedName?: string;
}

type State = "unwritten" | "complete" | "unknown";

const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const isHash = (value: unknown) => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const isStatId = (value: unknown) => typeof value === "string" && /^\d{1,32}$/.test(value);
const isStage = (value: unknown) => typeof value === "string" && /^\.cafe-witness-[a-zA-Z0-9_-]{1,128}$/.test(value);
const isId = (value: unknown) => typeof value === "string" && value.length > 0 && value.length <= 256;

function prefix({ eventId, threadId, orderId }: CreationIds): Buffer {
  return Buffer.from(`${JSON.stringify({ eventId, threadId, orderId }).slice(0, -1)},`);
}

function validWitness(value: unknown): value is CreationWitness {
  if (!value || typeof value !== "object") return false;
  const w = value as CreationWitness;
  return w.version === 1 && isId(w.eventId) && isId(w.threadId) && isId(w.orderId) &&
    isStatId(w.dev) && isStatId(w.ino) && isHash(w.anchorHash) && isHash(w.frameHash) &&
    Number.isSafeInteger(w.baseLength) && Number.isSafeInteger(w.anchorStart) &&
    w.anchorStart >= 0 && w.anchorStart <= w.baseLength && w.baseLength - w.anchorStart <= MAX_FRAME_BYTES &&
    (w.baseLength === 0 ? w.anchorStart === 0 : w.baseLength - w.anchorStart >= 2) &&
    Number.isSafeInteger(w.frameLength) && w.frameLength >= 2 && w.frameLength <= MAX_FRAME_BYTES &&
    Number.isSafeInteger(w.baseLength + w.frameLength) &&
    (w.stagedName === undefined || (isStage(w.stagedName) && w.baseLength === 0));
}

function sameFile(stat: BigIntStats, w: Pick<CreationWitness, "dev" | "ino">): boolean {
  return stat.isFile() && String(stat.dev) === w.dev && String(stat.ino) === w.ino;
}

async function atPath(file: string): Promise<BigIntStats | undefined> {
  try { return await lstat(file, { bigint: true }); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

async function stillBound(file: string, fileHandle: FileHandle, old: BigIntStats): Promise<boolean> {
  const current = await fileHandle.stat({ bigint: true });
  const named = await atPath(file);
  return !!named && named.isFile() && named.dev === old.dev && named.ino === old.ino &&
    current.size === old.size && named.size === old.size && current.mtimeNs === old.mtimeNs && named.mtimeNs === old.mtimeNs &&
    current.ctimeNs === old.ctimeNs && named.ctimeNs === old.ctimeNs;
}

class JournalReads {
  readBytes = 0;
  private buffer?: Buffer;

  get peakReadBufferBytes(): number { return this.buffer?.length ?? 0; }

  async read(fd: FileHandle, offset: number, length: number): Promise<Buffer> {
    const buffer = this.buffer ??= Buffer.allocUnsafe(CHUNK_BYTES);
    const { bytesRead } = await fd.read(buffer, 0, length, offset);
    this.readBytes += bytesRead;
    if (bytesRead !== length) throw new Error("short journal read");
    return buffer.subarray(0, length);
  }

  async precedingStart(fd: FileHandle, end: number): Promise<number> {
    if (end === 0) return 0;
    if ((await this.read(fd, end - 1, 1))[0] !== LF) throw new Error("journal tail lacks LF");
    const limit = Math.max(0, end - MAX_FRAME_BYTES - 1);
    let cursor = end - 1;
    while (cursor > limit) {
      const start = Math.max(limit, cursor - CHUNK_BYTES);
      const block = await this.read(fd, start, cursor - start);
      const boundary = block.lastIndexOf(LF);
      if (boundary >= 0) return start + boundary + 1;
      cursor = start;
    }
    if (limit !== 0 || end > MAX_FRAME_BYTES) throw new Error("adjacent journal frame exceeds budget");
    return 0;
  }

  async frameHash(fd: FileHandle, start: number, end: number, expectedPrefix?: Buffer): Promise<string> {
    const digest = createHash("sha256");
    if (start === end && !expectedPrefix) return digest.digest("hex");
    if (end - start < 2) throw new Error("empty journal frame");
    for (let offset = start; offset < end;) {
      const block = await this.read(fd, offset, Math.min(CHUNK_BYTES, end - offset));
      if (offset === start && expectedPrefix && !block.subarray(0, expectedPrefix.length).equals(expectedPrefix)) {
        throw new Error("unexpected journal frame identity");
      }
      offset += block.length;
      if (block.indexOf(LF) !== (offset === end ? block.length - 1 : -1)) throw new Error("invalid journal frame boundary");
      digest.update(block);
    }
    return digest.digest("hex");
  }

  result(state: State) {
    return { state, readBytes: this.readBytes, peakReadBufferBytes: this.peakReadBufferBytes };
  }
}

/** Internal Store file boundary. Callers must hold the Home lease and the Thread scope across awaits.
 * The caller supplies a validated and size-bounded envelope. The fixed read buffer does not bound
 * the caller's input or the one-time JSON serialization needed to prepare the new frame.
 */
export async function prepareCreationWitness(file: string, env: ThreadEnvelope, stagedName?: string) {
  if (env.event.type !== "order.created" || env.event.order.threadId !== env.threadId || env.event.order.orderId !== env.orderId) {
    return undefined;
  }
  return prepareFrameWitness(file, env, stagedName);
}

/** Ordinary TLS assignment on an existing journal; caller still verifies authority and holds the scope. */
export async function prepareAssignmentWitness(file: string, env: ThreadEnvelope) {
  if (env.event.type !== "order.assigned" || !isId(env.eventHostId)) return undefined;
  const assignment = OrderAssignmentReference.strict().safeParse(env.event.assignment);
  if (!assignment.success || assignment.data.relayMode !== "strict") return undefined;
  return prepareFrameWitness(file, env);
}

async function prepareFrameWitness(file: string, env: ThreadEnvelope, stagedName?: string) {
  const { eventId, threadId, orderId, ...rest } = env;
  if (!isId(eventId) || !isId(threadId) || !isId(orderId) ||
      (stagedName !== undefined && (!isStage(stagedName) || stagedName === basename(file)))) return undefined;

  const path = stagedName ? join(dirname(file), stagedName) : file;
  let fd: FileHandle | undefined;
  try {
    if (stagedName && await atPath(file)) return undefined;
    fd = await open(path, OPEN_FLAGS | constants.O_RDONLY);
    const stat = await fd.stat({ bigint: true });
    const baseLength = Number(stat.size);
    if (!stat.isFile() || !Number.isSafeInteger(baseLength) || (stagedName && baseLength !== 0)) return undefined;
    const frame = Buffer.from(`${JSON.stringify({ eventId, threadId, orderId, ...rest })}\n`);
    if (frame.length > MAX_FRAME_BYTES || !Number.isSafeInteger(baseLength + frame.length)) return undefined;
    const reads = new JournalReads();
    const anchorStart = await reads.precedingStart(fd, baseLength);
    const anchorHash = await reads.frameHash(fd, anchorStart, baseLength);
    if (!await stillBound(path, fd, stat) || (stagedName && await atPath(file))) return undefined;
    const witness: CreationWitness = { version: 1, eventId, threadId, orderId, dev: String(stat.dev), ino: String(stat.ino),
      baseLength, anchorStart, anchorHash, frameLength: frame.length, frameHash: sha256(frame), ...(stagedName ? { stagedName } : {}) };
    return { witness, frame, readBytes: reads.readBytes, peakReadBufferBytes: reads.peakReadBufferBytes };
  } catch {
    return undefined;
  } finally {
    await fd?.close();
  }
}

async function inspectOpen(fd: FileHandle, stat: BigIntStats, w: CreationWitness, reads: JournalReads): Promise<State> {
  if (!sameFile(stat, w)) return "unknown";
  const base = BigInt(w.baseLength);
  if (stat.size !== base && stat.size !== base + BigInt(w.frameLength)) return "unknown";
  if (w.anchorStart > 0 && (await reads.read(fd, w.anchorStart - 1, 1))[0] !== LF) return "unknown";
  if (await reads.frameHash(fd, w.anchorStart, w.baseLength) !== w.anchorHash) return "unknown";
  if (stat.size === base) return "unwritten";
  return await reads.frameHash(fd, w.baseLength, w.baseLength + w.frameLength, prefix(w)) === w.frameHash ? "complete" : "unknown";
}

async function inspectOrAppend(file: string, evidence: unknown, frame?: Buffer) {
  const reads = new JournalReads();
  if (!validWitness(evidence) || evidence.stagedName === basename(file)) return reads.result("unknown");
  const w = evidence;
  let fd: FileHandle | undefined;
  let writeAttempted = false;
  try {
    const unpublished = !!w.stagedName && !await atPath(file);
    const path = unpublished ? join(dirname(file), w.stagedName!) : file;
    fd = await open(path, OPEN_FLAGS | (frame ? constants.O_RDWR | constants.O_APPEND : constants.O_RDONLY));
    const stat = await fd.stat({ bigint: true });
    const state = await inspectOpen(fd, stat, w, reads);
    if (state === "unknown" || (unpublished && state !== "unwritten") || !await stillBound(path, fd, stat) ||
        (unpublished && await atPath(file))) return reads.result("unknown");
    if (!frame || state === "complete") return reads.result(state);
    const ids = prefix(w);
    if (frame.length !== w.frameLength || !frame.subarray(0, ids.length).equals(ids) ||
        frame.indexOf(LF) !== frame.length - 1 || sha256(frame) !== w.frameHash) return reads.result("unknown");
    if (unpublished) {
      await link(path, file);
      const linked = await atPath(file);
      if (!linked || !sameFile(linked, w) || linked.size !== 0n) return reads.result("unknown");
    }
    writeAttempted = true;
    await fd.writeFile(frame);
    const after = await fd.stat({ bigint: true });
    const observed = await inspectOpen(fd, after, w, reads);
    return reads.result(await stillBound(file, fd, after) ? observed : "unknown");
  } catch {
    if (writeAttempted && fd) {
      try {
        const after = await fd.stat({ bigint: true });
        const observed = await inspectOpen(fd, after, w, reads);
        if (await stillBound(file, fd, after)) return reads.result(observed);
      } catch { /* The byte extent could not be established. */ }
    }
    return reads.result("unknown");
  } finally {
    await fd?.close();
  }
}

export function inspectJournalWitness(file: string, evidence: unknown) {
  return inspectOrAppend(file, evidence);
}

export function appendWitnessedFrame(file: string, evidence: unknown, frame: Buffer) {
  return inspectOrAppend(file, evidence, frame);
}
