import { randomUUID } from "node:crypto";
import { createWriteStream, existsSync, mkdirSync, readdirSync, renameSync, rmSync, rmdirSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { Readable } from "node:stream";
import type { ReadableStream } from "node:stream/web";
import type { Attachment, Order } from "@cafe/protocol";
import { RpcError } from "@cafe/protocol/peer";
import type { Store } from "./store.ts";
import type { StoredArtifact } from "./store/artifacts.ts";
import { receiveUpload } from "./api/artifact-upload.ts";
import { describeFetchError } from "./net-errors.ts";
import type { HostRequestInit } from "./net/host-fetch.ts";

/**
 * Round 88 (#319 v6 P1.2): attachments, one owner.
 *
 * Moved verbatim out of `daemon.ts` (`attachmentLimits` … `pullAttachment`, plus the staged/pull
 * queue and the orphan GC). The rules did not change; what changed is that the 9k-line class no
 * longer carries blob lifecycles. Everything here depends on the Store and on three injections
 * from the daemon: where to write logs, how to send another Host a request, and whether the
 * daemon is stopping (a network completion must not modify a successor's Home).
 */

export function attachmentMetadata({ id, name, mime, size, sha256, host }: StoredArtifact): Attachment {
  return { id, name, mime, size, sha256, host };
}

/**
 * How long an upload may wait for the Order it belongs to. Every client uploads just before it sends,
 * so after this the send was refused or abandoned (#516).
 */
export const STAGED_KEEP_MS = 3600_000;

/** How long one origin download may take before `pull` gives up. */
export const ATTACHMENT_PULL_TIMEOUT_MS = 30_000;

/**
 * #319: the extra time a target Host may spend downloading an Order's attachments before its
 * Barista can even see the Order. `pullAll` fetches each foreign blob in turn, each bounded by
 * `ATTACHMENT_PULL_TIMEOUT_MS`, so this is the bound of that wait. The owner adds it to the ack
 * lease of a target on another Host; without it, a pull slower than the ack lease failed the Order
 * with "no ack" before the Barista had received it.
 */
export function attachmentPullAllowanceMs(order: Pick<Order, "attachments">, targetHost: string): number {
  const foreign = (order.attachments ?? []).filter((a) => a.host && a.host !== targetHost).length;
  return foreign * ATTACHMENT_PULL_TIMEOUT_MS;
}

export interface AttachmentLimits {
  maxBytes: number;
  threadMaxBytes: number;
  maxCount: number;
}

export interface ArtifactDeps {
  store: Store;
  host: string;
  attachments: { maxMb: number; threadMaxMb: number; maxCount: number };
  /** One HTTP request to another Host; address, encryption and token are the daemon's business. */
  request(host: string, path: string, init: HostRequestInit): Promise<Response>;
  log(message: string): void;
  isStopping(): boolean;
}

export class Artifacts {
  /** Pulls that could not finish yet; `(threadId, artifactId)` is the key. Persisted in kv. */
  private pendingPulls = new Map<string, { a: Attachment; threadId: string; attempts?: number }>();
  private pullTimer?: ReturnType<typeof setInterval>;

  private readonly deps: ArtifactDeps;

  constructor(deps: ArtifactDeps) {
    this.deps = deps;
  }

  limits(): AttachmentLimits {
    const a = this.deps.attachments;
    return { maxBytes: a.maxMb * 1024 * 1024, threadMaxBytes: a.threadMaxMb * 1024 * 1024, maxCount: a.maxCount };
  }

  private checkCount(count: number): void {
    const { maxCount } = this.limits();
    if (count > maxCount) throw new RpcError("too_many_attachments", `at most ${maxCount} attachments per Order`);
  }

  private checkThreadBytes(total: number): void {
    if (total > this.limits().threadMaxBytes) throw new RpcError("attachment_too_large", "this Thread exceeds attachments.threadMaxMb");
  }

  /** Validate the manifest before a client uploads; commit still validates real stored bytes. */
  checkSizes(sizes: readonly number[], threadId?: string): void {
    this.checkCount(sizes.length);
    const { maxBytes } = this.limits();
    let total = threadId ? this.deps.store.artifacts.totalBytes(threadId) : 0;
    for (const size of sizes) {
      if (size > maxBytes) throw new RpcError("attachment_too_large", `file exceeds ${Math.floor(maxBytes / 1024 / 1024)}MB`);
      total += size;
      this.checkThreadBytes(total);
    }
  }

  /** Keep the download name filesystem-safe; only the display name keeps the original. */
  static safeName(name: string): string {
    const base = name.split(/[\\/]/).pop() ?? "file";
    const safe = base.replace(/[^A-Za-z0-9._-]/g, "_").replace(/^\.+/, "_").slice(0, 120);
    return safe || "file";
  }

  path(a: { id: string; name: string }, threadId?: string): string {
    return join(this.deps.store.home, "artifacts", threadId ?? "_staging", `${a.id}-${Artifacts.safeName(a.name)}`);
  }

  ensureDir(threadId?: string): string {
    const dir = join(this.deps.store.home, "artifacts", threadId ?? "_staging");
    mkdirSync(dir, { recursive: true });
    return dir;
  }

  /** A completed upload, before its Order exists. */
  registerStaged(input: { id: string; name: string; mime: string; size: number; sha256: string; uploader?: Attachment["uploader"] }): Attachment {
    const artifact: Attachment = { id: input.id, name: input.name, mime: input.mime, size: input.size, sha256: input.sha256, host: this.deps.host };
    this.deps.store.artifacts.put({ id: input.id, name: input.name, mime: input.mime, size: input.size, sha256: input.sha256, host: this.deps.host, createdAt: Date.now() });
    return input.uploader ? { ...artifact, uploader: input.uploader } : artifact;
  }

  /** Move staged blobs into the Thread's directory and return wire metadata. */
  commit(requested: Attachment[], threadId: string): Attachment[] {
    const staged = this.inspect(requested, threadId);
    this.move(staged, threadId);
    return staged.map(attachmentMetadata);
  }

  /** Validate without moving anything: a rejected Order must not leave half the blobs in the Thread. */
  inspect(requested: Attachment[], threadId: string): StoredArtifact[] {
    this.checkCount(requested.length);
    let total = this.deps.store.artifacts.totalBytes(threadId);
    return requested.map((req) => {
      const stored = this.deps.store.artifacts.get(req.id);
      if (!stored || stored.host !== this.deps.host) throw new RpcError("bad_request", `unknown attachment ${req.id}`);
      if (stored.threadId && stored.threadId !== threadId) throw new RpcError("bad_request", `attachment ${req.id} belongs to another thread`);
      // `total` already has the files of this Thread; an edited request brings its own back.
      if (!stored.threadId) total += stored.size;
      this.checkThreadBytes(total);
      if (!stored.threadId && !existsSync(this.path(stored))) throw new RpcError("attachment_unavailable", `attachment ${req.id} is missing on this host`);
      return stored;
    });
  }

  /** Move staged blobs into the Thread (the second half of `commit`, exposed for replacement preflight). */
  move(staged: StoredArtifact[], threadId: string): void {
    for (const stored of staged) {
      if (!stored.threadId) {
        const to = this.path(stored, threadId);
        mkdirSync(dirname(to), { recursive: true });
        renameSync(this.path(stored), to);
        this.deps.store.artifacts.put({ ...stored, threadId });
      }
    }
  }

  /** Local blob for an attachment, if this Host holds it. */
  read(id: string): { artifact: Attachment; path: string } | undefined {
    const stored = this.deps.store.artifacts.get(id);
    if (!stored) return undefined;
    const path = this.path(stored, stored.threadId);
    if (!existsSync(path)) return undefined;
    return { artifact: attachmentMetadata(stored), path };
  }

  /** Absolute paths the Barista can open (same Host only). */
  pathsFor(order: Order): Record<string, string> {
    const out: Record<string, string> = {};
    for (const a of order.attachments ?? []) {
      const found = this.read(a.id);
      if (found) out[a.id] = found.path;
    }
    return out;
  }

  /** Fetch missing blobs from their origin Host before the Barista is told about the Order. */
  async pullAll(order: Order): Promise<void> {
    for (const a of order.attachments ?? []) await this.pull(a, order.threadId);
  }

  /** Open the download of a blob another Host holds. Every failure is `attachment_unavailable`, with the reason. */
  async open(a: { id: string; host: string }): Promise<ReadableStream> {
    const unavailable = (why: string) => new RpcError("attachment_unavailable", `cannot download the attachment from ${a.host}: ${why}`);
    let res: Response;
    try {
      res = await this.deps.request(a.host, `/api/artifacts/${encodeURIComponent(a.id)}`, { signal: AbortSignal.timeout(ATTACHMENT_PULL_TIMEOUT_MS) });
    } catch (err) {
      throw unavailable(describeFetchError(err, a.host).error);
    }
    if (res.ok && res.body) return res.body as ReadableStream;
    await res.body?.cancel();
    throw unavailable(res.status === 404 ? "it no longer has the file" : `it answered HTTP ${res.status}`);
  }

  /** Pull one remote attachment into this Thread's directory (also used by the pull-later queue). */
  async pull(a: Attachment, threadId: string): Promise<void> {
    if (this.deps.isStopping()) throw new RpcError("not_ready", "daemon is stopping");
    if (!a.host || a.host === this.deps.host) return;
    const existing = this.deps.store.artifacts.get(a.id);
    if (existing?.threadId === threadId && existsSync(this.path(existing, threadId))) return;
    // Written beside the uploads first: a blob appears in its Thread complete or not at all. Named after
    // no attachment, so what a crash leaves behind counts as an orphan.
    const part = join(this.ensureDir(), `pull-${randomUUID()}.part`);
    const path = this.path(a, threadId);
    try {
      const got = await receiveUpload(Readable.fromWeb(await this.open({ id: a.id, host: a.host })), createWriteStream(part), a.size);
      // Network completion from a stopped daemon must not modify a successor's Home.
      if (this.deps.isStopping()) throw new RpcError("not_ready", "daemon is stopping");
      if (got.size !== a.size) throw new Error(`attachment ${a.id}: expected ${a.size} bytes, got ${got.size}`);
      if (got.sha256 !== a.sha256) throw new Error(`attachment ${a.id}: sha256 mismatch`);
      mkdirSync(dirname(path), { recursive: true });
      renameSync(part, path);
    } finally {
      rmSync(part, { force: true });
    }
    this.deps.store.artifacts.put({ id: a.id, threadId, host: a.host, name: a.name, mime: a.mime, size: a.size, sha256: a.sha256, createdAt: Date.now() });
  }

  // ---- pull-later queue (#186) ---------------------------------------------------------------

  /** Restore the queue saved by a previous process and start the retry timer. */
  start(): void {
    for (const p of this.deps.store.getKv<Array<{ a: Attachment; threadId: string }>>("pendingPulls") ?? []) {
      this.pendingPulls.set(`${p.threadId}:${p.a.id}`, p);
    }
    this.pullTimer = setInterval(() => void this.sweep(), 30_000);
    this.pullTimer.unref?.();
  }

  /** Persist the queue and stop the timer (called from `Daemon.stop()`). */
  stop(): void {
    if (this.pullTimer) clearInterval(this.pullTimer);
    this.pullTimer = undefined;
    this.deps.store.setKv("pendingPulls", [...this.pendingPulls.values()]);
  }

  /** Queue a pull whose origin was not reachable yet. */
  enqueue(a: Attachment, threadId: string): void {
    if (!a.host || a.host === this.deps.host) return;
    const key = `${threadId}:${a.id}`;
    if (this.pendingPulls.has(key)) return;
    this.pendingPulls.set(key, { a, threadId });
    this.deps.store.setKv("pendingPulls", [...this.pendingPulls.values()]);
  }

  async sweep(): Promise<void> {
    if (this.deps.isStopping()) return;
    // #186: a pull that never succeeds used to retry every 30 s forever, logging each time. Give up
    // after a bounded number of attempts and log once, so an offline origin cannot spam the log or
    // pin memory/serialized state forever.
    const MAX_ATTEMPTS = 240; // 240 × 30 s = 2 h
    for (const [key, p] of [...this.pendingPulls]) {
      if (this.deps.isStopping()) return;
      try {
        await this.pull(p.a, p.threadId);
        if (this.deps.isStopping()) return;
        this.pendingPulls.delete(key);
      } catch (err) {
        if (this.deps.isStopping()) return;
        const attempts = (p.attempts ?? 0) + 1;
        if (attempts >= MAX_ATTEMPTS) {
          this.pendingPulls.delete(key);
          this.deps.log(`giving up on attachment ${p.a.id} from ${p.a.host} after ${attempts} attempts: ${(err as Error).message}`);
          continue;
        }
        p.attempts = attempts;
        if (attempts === 1 || attempts % 20 === 0) this.deps.log(`attachment ${p.a.id} still waiting for ${p.a.host} (attempt ${attempts}): ${(err as Error).message}`);
      }
    }
    this.deps.store.setKv("pendingPulls", [...this.pendingPulls.values()]);
  }

  // ---- staged uploads and orphan blobs (#186) ------------------------------------------------

  /** Delete staged uploads that never became part of an Order. */
  cleanStaged(maxAgeMs = STAGED_KEEP_MS): number {
    const cutoff = Date.now() - maxAgeMs;
    let bytes = 0;
    for (const a of this.deps.store.artifacts.staged(cutoff)) {
      const path = this.path(a);
      if (existsSync(path)) {
        bytes += statSync(path).size;
        rmSync(path, { force: true });
      } else {
        // #186: the blob is already gone; drop the dead staged row instead of leaving a phantom
        // upload that `doctor` would report as "record but no file" forever.
        this.deps.store.artifacts.delete(a.id);
      }
    }
    this.deps.store.artifacts.deleteStaged(cutoff);
    return bytes;
  }

  /**
   * #186: artifact blobs no row points at (a deleted Thread, a restored backup, or a crash between
   * the write and the row). Read-only — it only reports, so a caller cannot lose a valid download by
   * accident. A blob whose name (`<id>-...`) matches a Thread's artifact row is never an orphan. An
   * upload no Order took is one once it is older than `STAGED_KEEP_MS`; until then it is `waiting` (#516).
   */
  orphans(): { dir: string; files: string[]; bytes: number; waiting: { files: number; bytes: number } } {
    const rows = new Map(this.deps.store.artifacts.all().map((a) => [a.id, a]));
    const cutoff = Date.now() - STAGED_KEEP_MS;
    const files: string[] = [];
    const waiting = { files: 0, bytes: 0 };
    let bytes = 0;
    const root = join(this.deps.store.home, "artifacts");
    let dirs: string[];
    try {
      dirs = readdirSync(root);
    } catch {
      return { dir: root, files, bytes, waiting };
    }
    for (const sub of dirs) {
      const dir = join(root, sub);
      let names: string[];
      try {
        names = readdirSync(dir);
      } catch {
        continue;
      }
      for (const name of names) {
        const row = rows.get(name.split("-")[0]!);
        if (row?.threadId) continue;
        const path = join(dir, name);
        try {
          const stat = statSync(path);
          if (!stat.isFile()) continue;
          // An upload still arriving has no row yet; its file is as young as its last bytes.
          const since = row?.createdAt ?? (sub === "_staging" ? stat.mtimeMs : 0);
          if (since >= cutoff) {
            waiting.files++;
            waiting.bytes += stat.size;
            continue;
          }
          files.push(path);
          bytes += stat.size;
        } catch {
          // vanished between listing and stat
        }
      }
    }
    return { dir: root, files, bytes, waiting };
  }

  /** #186: delete the orphan blobs `orphans()` reported. Explicit (a person/cron decides). */
  collectOrphans(): { removed: number; bytes: number } {
    const { files, bytes } = this.orphans();
    let removed = 0;
    const touched = new Set<string>();
    for (const path of files) {
      try {
        rmSync(path, { force: true });
        removed++;
        touched.add(dirname(path));
      } catch {
        // keep going; a locked file is retried next run
      }
    }
    this.cleanStaged(); // the rows of the uploads just removed
    // An emptied `artifacts/<threadId>/` directory is left over too (#186); `_staging` is recreated
    // on demand, so an empty one may go as well. Only directories this run emptied are touched.
    for (const dir of touched) {
      try {
        if (!readdirSync(dir).length) rmdirSync(dir);
      } catch {
        // not empty any more, or already gone
      }
    }
    return { removed, bytes };
  }

  /** Report blobs whose rows exist but whose files are gone (`doctor` uses this). */
  missingBlobs(): StoredArtifact[] {
    return this.deps.store.artifacts.reconcile((a) => this.path(a, a.threadId)).missingBlob;
  }
}
