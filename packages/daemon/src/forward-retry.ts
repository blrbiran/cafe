const FIRST_MS = 5_000;
const LAST_MS = 5 * 60_000;

/**
 * Cross-Home design rev.2 §6: facts forwarded to other Homes (a task stop, a withdrawal) retry on
 * their own until delivered, 5 s doubling to 5 min, so delivery never waits for someone to look.
 * `kick()` retries everything now (a link came up). One entry per fact; `run` resolves `true` when
 * nothing is left to send.
 */
export class ForwardRetry {
  private items = new Map<string, { run: () => Promise<boolean>; delay: number; timer?: ReturnType<typeof setTimeout>; running: boolean }>();
  private closed = false;

  private readonly onError: (id: string, error: Error) => void;

  constructor(onError: (id: string, error: Error) => void = () => {}) {
    this.onError = onError;
  }

  /** Start sending `id` now, unless it is already pending. */
  add(id: string, run: () => Promise<boolean>): void {
    if (this.closed || this.items.has(id)) return;
    this.items.set(id, { run, delay: FIRST_MS, running: false });
    void this.attempt(id);
  }

  has(id: string): boolean {
    return this.items.has(id);
  }

  kick(): void {
    for (const [id, item] of this.items) {
      item.delay = FIRST_MS;
      if (!item.running) void this.attempt(id);
    }
  }

  close(): void {
    this.closed = true;
    for (const item of this.items.values()) clearTimeout(item.timer);
    this.items.clear();
  }

  private async attempt(id: string): Promise<void> {
    const item = this.items.get(id);
    if (!item || item.running) return;
    clearTimeout(item.timer);
    item.running = true;
    let done = false;
    try {
      done = await item.run();
    } catch (error) {
      this.onError(id, error as Error);
    } finally {
      item.running = false;
    }
    if (this.closed || this.items.get(id) !== item) return;
    if (done) { this.items.delete(id); return; }
    item.timer = setTimeout(() => void this.attempt(id), item.delay);
    item.timer.unref?.();
    item.delay = Math.min(item.delay * 2, LAST_MS);
  }
}
