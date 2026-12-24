import { createHash } from "node:crypto";
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it } from "vitest";
import { OperatorCredentials } from "../packages/daemon/src/api/operator-credentials.ts";
import { Store } from "../packages/daemon/src/store.ts";

// The local operator key (#216, #319). Round 172: the update-maintenance proofs it used to derive are gone.
const oldKey = "0123456789abcdef".repeat(4);
const nextKey = "123456789abcdef0".repeat(4);
const resetKey = "23456789abcdef01".repeat(4);
const hash = (text: string) => createHash("sha256").update(text).digest("hex");
const homes: string[] = [];
afterEach(() => { for (const home of homes.splice(0)) rmSync(home, { recursive: true }); });
function scratchHome() {
  const home = mkdtempSync(join(tmpdir(), "cafe-operator-"));
  homes.push(home);
  return home;
}

it("bootstraps a fresh Home with the existing verifier and repairs a loose key on reload", () => {
  const home = scratchHome();
  const file = join(home, "operator.key");
  let digest: string | undefined;
  const verifier = { read: () => digest, commit: (next: string): undefined => { digest = next; } };
  const identity = new OperatorCredentials(home, verifier, undefined, () => oldKey);
  expect(readFileSync(file, "utf8")).toBe(oldKey);
  expect(statSync(file).mode & 0o777).toBe(0o600);
  expect(digest).toBe(hash(oldKey));
  chmodSync(file, 0o644);
  const restarted = new OperatorCredentials(home, verifier, undefined, () => nextKey);
  expect(statSync(file).mode & 0o777).toBe(0o600);
  expect(restarted.digest).toBe(identity.digest);
  expect(restarted.verify(oldKey)).toBe(true);
});

function operatorFixture() {
  const home = scratchHome();
  const file = join(home, "operator.key");
  writeFileSync(file, oldKey, { mode: 0o600, flag: "wx" });
  let digest = hash(oldKey);
  let observeCommit = (_next: string) => {};
  const verifier = {
    read: () => digest,
    commit: (next: string): undefined => { observeCommit(next); digest = next; },
  };
  const keys = [nextKey, resetKey].values();
  const load = () => new OperatorCredentials(home, verifier, undefined, () => keys.next().value!);
  return { file, identity: load(), load, beforeCommit: (observe: typeof observeCommit) => { observeCommit = observe; } };
}

it("keeps the current key on a refused rotation and switches only after the verifier commit", () => {
  const { file, identity, beforeCommit } = operatorFixture();
  expect(() => identity.rotate({ currentKey: nextKey })).toThrow(/requires the current/);
  expect(identity.verify(oldKey)).toBe(true);
  beforeCommit((next) => {
    expect(readFileSync(file, "utf8")).toBe(nextKey);
    expect(next).toBe(hash(nextKey));
    expect(identity.verify(oldKey)).toBe(true);
  });
  identity.rotate({ currentKey: oldKey });
  expect(identity.digest).toBe(hash(nextKey));
  expect(identity.verify(oldKey)).toBe(false);
  expect(identity.verify(nextKey)).toBe(true);
});

it("refuses after a failed verifier commit until explicit operator repair", () => {
  const { file, identity, load, beforeCommit } = operatorFixture();
  beforeCommit(() => { throw new Error("synthetic verifier commit failure"); });
  expect(() => identity.rotate({ currentKey: oldKey })).toThrow("synthetic verifier commit failure");
  expect(readFileSync(file, "utf8")).toBe(nextKey);
  expect(identity.digest).toBe(hash(oldKey));
  expect(() => identity.rotate({ currentKey: oldKey })).toThrow(expect.objectContaining({ code: "operator_key_invalid", message: expect.stringMatching(/does not match[\s\S]*next: .*rotate --reset --yes/) }));
  // The daemon still starts, and neither key counts more than before.
  const reloaded = load();
  expect(reloaded.verify(nextKey)).toBe(false);
  expect(reloaded.verify(oldKey)).toBe(true);
  beforeCommit(() => {});
  identity.rotate({ reset: true });
  expect(readFileSync(file, "utf8")).toBe(resetKey);
  expect(identity.verify(resetKey)).toBe(true);
  expect(load().verify(resetKey)).toBe(true);
});

it("never runs the verifier write after SQLite rolls back the outer transaction in the begin hook", () => {
  const home = scratchHome();
  const file = join(home, "operator.key");
  const store = new Store(home, { migrate: true });
  const reader = new DatabaseSync(join(home, "cafe.db"));
  try {
    const verifierKey = "operator-key-digest";
    const readSavedVerifier = () => reader.prepare("SELECT value FROM kv WHERE key = ?").get(verifierKey)?.value;
    let verifierWrites = 0;
    const keys = [oldKey, nextKey, resetKey].values();
    const identity = new OperatorCredentials(home, {
      read: () => store.getKv<string>(verifierKey),
      commit: (digest) => {
        store.durably(() => {
          verifierWrites++;
          store.setKv(verifierKey, digest);
        });
      },
    }, undefined, () => keys.next().value!);
    expect(readSavedVerifier()).toBe(JSON.stringify(hash(oldKey)));
    reader.exec(`CREATE TRIGGER test_begin_auto_rollback BEFORE INSERT ON kv
      WHEN NEW.key = 'test-begin-auto-rollback' BEGIN
        SELECT RAISE(ROLLBACK, 'forced begin hook rollback');
      END`);
    store.onBegin = () => store.setKv("test-begin-auto-rollback", true);
    expect(() => identity.rotate({ currentKey: oldKey })).toThrow("forced begin hook rollback");
    expect(readSavedVerifier()).toBe(JSON.stringify(hash(oldKey)));
    expect(verifierWrites).toBe(1);
    expect(store.inTransaction).toBe(false);
    expect(readFileSync(file, "utf8")).toBe(nextKey);
    expect(identity.verify(oldKey)).toBe(true);
    expect(identity.verify(nextKey)).toBe(false);
    store.onBegin = () => {
      store.setKv("test-begin-savepoint", true);
      throw new Error("forced begin hook savepoint failure");
    };
    identity.rotate({ reset: true });
    expect(store.getKv("test-begin-savepoint")).toBeUndefined();
    expect(readSavedVerifier()).toBe(JSON.stringify(hash(resetKey)));
    expect(identity.verify(oldKey)).toBe(false);
    expect(identity.verify(resetKey)).toBe(true);
  } finally {
    reader.close();
    store.close();
  }
});
