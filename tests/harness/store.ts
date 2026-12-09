import { Store, type StoreOptions } from "../../packages/daemon/src/store.ts";

/**
 * #319 v16 §3.1 (rev.3 MINOR 4): a Store opened the way the daemon opens its own — the leased schema
 * steps, the event log armed and this run's epoch open — for tests that insert events directly
 * (`appendEvent`, `importJournal`). A test Store holds no writer lease, so it must not share a home
 * with a running daemon; one that only reads next to a daemon uses `new Store(home)`.
 */
export function openStore(home: string, opts: StoreOptions = {}): Store {
  const store = new Store(home, { migrate: true, ...opts });
  store.armLog();
  store.ensureLogOpen();
  return store;
}
