import { statfsSync, statSync } from "node:fs";
import { join } from "node:path";

/**
 * #319 v18 §3.A (Round 104): the operational numbers a long-running Daemon needs and had none of —
 * how long a COMMIT takes, how old the oldest staged event is, how much memory the process holds and
 * how much disk the home has left.
 *
 * This module is a pure accumulator: it reads no Store, no network and no config, and the caller
 * feeds it. Every method is cheap enough for the hot path (a few arithmetic operations), except the
 * disk sample, which is cached for `DISK_SAMPLE_MS` because `statfs` is a syscall and `/api/health`
 * may be polled by a watchdog.
 *
 * Latency is bucketed, not stored: a histogram of fixed upper bounds answers p50/p95/p99 without
 * keeping samples (and without the unbounded memory a real sample list would need). A percentile is
 * the upper bound of the bucket it falls in — an ops number, not a benchmark.
 */

/** Upper bounds in milliseconds; the last bucket is anything above the last bound. */
export const LATENCY_BOUNDS_MS = [0.25, 0.5, 1, 2, 4, 8, 16, 32, 64, 128, 256] as const;

export interface LatencySnapshot {
  count: number;
  p50: number;
  p95: number;
  p99: number;
  max: number;
  /** Mean of the observed values, rounded to 3 decimals (0 with no samples). */
  mean: number;
}

export class LatencyHistogram {
  private readonly bounds: readonly number[];
  /** `counts[i]` counts values ≤ bounds[i]; the last element counts the rest. */
  private readonly counts: number[];
  private total = 0;
  private sum = 0;
  private max = 0;

  constructor(bounds: readonly number[] = LATENCY_BOUNDS_MS) {
    this.bounds = bounds;
    this.counts = new Array(bounds.length + 1).fill(0);
  }

  observe(ms: number): void {
    if (!Number.isFinite(ms) || ms < 0) return;
    let i = 0;
    while (i < this.bounds.length && ms > this.bounds[i]!) i++;
    this.counts[i]!++;
    this.total++;
    this.sum += ms;
    if (ms > this.max) this.max = ms;
  }

  get count(): number {
    return this.total;
  }

  /** The bucket upper bound at the given quantile, never above the observed maximum (#379). */
  percentile(q: number): number {
    if (!this.total) return 0;
    const target = Math.ceil(this.total * q);
    let seen = 0;
    for (let i = 0; i < this.counts.length; i++) {
      seen += this.counts[i]!;
      // A finite histogram's quantile is an estimate from the bucket; reporting the bucket edge above
      // the real maximum made `p99 > max` (0.25 vs 0.027 ms). Clamping keeps `p50 ≤ p95 ≤ p99 ≤ max`.
      if (seen >= target) return Math.min(i === this.bounds.length ? this.max : this.bounds[i]!, this.max);
    }
    return this.max;
  }

  snapshot(): LatencySnapshot {
    return {
      count: this.total,
      p50: round(this.percentile(0.5)),
      p95: round(this.percentile(0.95)),
      p99: round(this.percentile(0.99)),
      max: round(this.max),
      mean: this.total ? round(this.sum / this.total) : 0,
    };
  }
}

function round(v: number): number {
  return Math.round(v * 1000) / 1000;
}

/** `/api` routes kept apart before the rest share one row: a bounded map, never one key per URL. */
const HTTP_KEYS_MAX = 64;
export const DISK_SAMPLE_MS = 5_000;

export interface DiskSample {
  /** When this sample was taken (ms since epoch). */
  at: number;
  /** Free bytes on the filesystem holding the home. */
  freeBytes: number;
  totalBytes: number;
  /** `cafe.db` bytes (0 when the file is missing). */
  dbBytes: number;
  /** `cafe.db-wal` bytes (0 when there is none). */
  walBytes: number;
}

function sizeOf(path: string): number {
  try {
    return statSync(path).size;
  } catch {
    return 0;
  }
}

function sampleDisk(home: string): DiskSample {
  let freeBytes = 0;
  let totalBytes = 0;
  try {
    const fs = statfsSync(home);
    freeBytes = Number(fs.bavail) * Number(fs.bsize);
    totalBytes = Number(fs.blocks) * Number(fs.bsize);
  } catch { /* a platform without statfs reports zero rather than failing health */ }
  return { at: Date.now(), freeBytes, totalBytes, dbBytes: sizeOf(join(home, "cafe.db")), walBytes: sizeOf(join(home, "cafe.db-wal")) };
}

export class OpsMetrics {
  /** COMMIT wall time (the fsync point), fed by the Store. */
  readonly commit = new LatencyHistogram();
  private readonly http = new Map<string, { histogram: LatencyHistogram; errors: number }>();
  private readonly home: string;
  private disk?: DiskSample;

  constructor(home: string) {
    this.home = home;
  }

  observeCommit(ms: number): void {
    this.commit.observe(ms);
  }

  /** One `/api` request: its duration and whether it ended in an error status. */
  observeHttp(key: string, ms: number, failed: boolean): void {
    let bucket = this.http.get(key);
    if (!bucket) {
      // Bound the map: past the cap every further route shares one row ("other") instead of growing
      // without limit (a pathological path could otherwise make the daemon's own metrics unbounded).
      if (this.http.size >= HTTP_KEYS_MAX - 1) key = "other";
      bucket = this.http.get(key);
      if (!bucket) {
        bucket = { histogram: new LatencyHistogram(), errors: 0 };
        this.http.set(key, bucket);
      }
    }
    bucket.histogram.observe(ms);
    if (failed) bucket.errors++;
  }

  /** Memory the process holds. `heapUsed` is what V8 thinks; `rss` is what the OS gave us. */
  memory(): { rssBytes: number; heapUsedBytes: number; heapTotalBytes: number; externalBytes: number } {
    const m = process.memoryUsage();
    return { rssBytes: m.rss, heapUsedBytes: m.heapUsed, heapTotalBytes: m.heapTotal, externalBytes: m.external };
  }

  /** The cached disk sample (re-read at most every `DISK_SAMPLE_MS`). */
  diskSample(now = Date.now()): DiskSample {
    if (!this.disk || now - this.disk.at >= DISK_SAMPLE_MS) this.disk = sampleDisk(this.home);
    return this.disk;
  }

  /** The whole picture, for `/api/metrics` and `/api/health`. */
  snapshot(): {
    commit: LatencySnapshot;
    memory: ReturnType<OpsMetrics["memory"]>;
    disk: DiskSample;
    http: Record<string, LatencySnapshot & { errors: number }>;
  } {
    const http: Record<string, LatencySnapshot & { errors: number }> = {};
    for (const [key, bucket] of this.http) http[key] = { ...bucket.histogram.snapshot(), errors: bucket.errors };
    return { commit: this.commit.snapshot(), memory: this.memory(), disk: this.diskSample(), http };
  }
}
