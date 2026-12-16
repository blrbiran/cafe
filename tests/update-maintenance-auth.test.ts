import { createHash, createHmac } from "node:crypto";
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it } from "vitest";
import {
  MaintenanceProofs, OperatorCredentials, parseMaintenanceInstanceRequest,
  type MaintenanceInstanceRequest, type MaintenanceMutation, type MaintenanceSuccess,
} from "../packages/daemon/src/api/update-maintenance-auth.ts";
import { Store } from "../packages/daemon/src/store.ts";

const oldKey = "0123456789abcdef".repeat(4);
const nextKey = "123456789abcdef0".repeat(4);
const resetKey = "23456789abcdef01".repeat(4);
const hash = (text: string) => createHash("sha256").update(text).digest("hex");
const witness = { homeId: "abcdef0123456789", pid: 42, incarnation: "a".repeat(64), version: "1.2.3" };
const offer = "b".repeat(64);
const grant = "c".repeat(64);
const receipt = "d".repeat(64);
const nonce = "e".repeat(64);
const binding = { attemptId: "attempt_1", offer, grant };
const probe = { version: 2, direction: "request", method: "GET", operation: "instance", nonce, witness: null, payload: {} } as const satisfies MaintenanceInstanceRequest;
const instance = { version: 2, direction: "response", method: "GET", operation: "instance", nonce, witness, payload: { offer } } as const satisfies MaintenanceSuccess;
const prepare = {
  version: 2, direction: "request", method: "POST", operation: "prepare", nonce, witness,
  payload: { attemptId: binding.attemptId, offer, timeoutMs: 100 },
} as const satisfies MaintenanceMutation;
const stop = {
  version: 2, direction: "request", method: "POST", operation: "stop", nonce, witness,
  payload: { ...binding, receipt },
} as const satisfies MaintenanceMutation;
const stopped = { ...stop, direction: "response", payload: { ...stop.payload, ok: true } } as const satisfies MaintenanceSuccess;

it("signs an instance witness and offer for the exact probe and expected Home", () => {
  const client = new MaintenanceProofs(oldKey);
  const server = new MaintenanceProofs(oldKey);
  expect(parseMaintenanceInstanceRequest(probe)).toEqual(probe);
  expect(parseMaintenanceInstanceRequest({ ...probe, witness })).toBeUndefined();
  expect(parseMaintenanceInstanceRequest({ ...probe, payload: { extra: true } })).toBeUndefined();
  expect(parseMaintenanceInstanceRequest({ ...probe, nonce: "short" })).toBeUndefined();
  const proof = server.signResponse(probe, instance);
  expect(client.verifyResponse(probe, proof, witness.homeId)).toMatchObject(instance);
  expect(client.verifyResponse({ ...probe, nonce: "0".repeat(64) }, proof, witness.homeId)).toBeUndefined();
  expect(client.verifyResponse(probe, proof, "0".repeat(16))).toBeUndefined();
  for (const changed of [
    { ...instance, witness: { ...witness, version: "1.2.4" } },
    { ...instance, payload: { offer: "0".repeat(64) } },
  ]) {
    expect(client.verifyResponse(probe, { ...proof, envelope: { ...proof.envelope, ...changed } }, witness.homeId)).toBeUndefined();
  }
});

it("uses canonical field order and independent request and response HMAC domains", () => {
  const proofs = new MaintenanceProofs(oldKey);
  const proof = proofs.signRequest(prepare);
  const reordered = {
    payload: { timeoutMs: 100, offer, attemptId: "attempt_1" }, witness: { ...witness },
    nonce, operation: "prepare", method: "POST", direction: "request", version: 2,
  } as const;
  expect(proofs.signRequest(reordered).proof).toBe(proof.proof);
  const bytes = `{"direction":"request","method":"POST","nonce":"${nonce}","operation":"prepare","payload":{"attemptId":"attempt_1","offer":"${offer}","timeoutMs":100},"version":2,"witness":{"homeId":"${witness.homeId}","incarnation":"${witness.incarnation}","pid":42,"version":"1.2.3"}}`;
  const requestKey = createHmac("sha256", Buffer.from(oldKey, "hex")).update("cafe/maintenance/v2/request").digest();
  const responseKey = createHmac("sha256", Buffer.from(oldKey, "hex")).update("cafe/maintenance/v2/response").digest();
  expect(proof.proof).toBe(createHmac("sha256", requestKey).update(bytes).digest("hex"));
  const wrongDomain = createHmac("sha256", responseKey).update(bytes).digest("hex");
  expect(proofs.verifyRequest({ ...proof, proof: wrongDomain }, "prepare", witness)).toBeUndefined();
  const signed = proofs.signResponse(probe, instance);
  const probeBytes = `{"direction":"request","method":"GET","nonce":"${nonce}","operation":"instance","payload":{},"version":2,"witness":null}`;
  expect(signed.envelope.requestDigest).toBe(hash(probeBytes));
  const responseBytes = `{"direction":"response","method":"GET","nonce":"${nonce}","operation":"instance","payload":{"offer":"${offer}"},"requestDigest":"${signed.envelope.requestDigest}","version":2,"witness":{"homeId":"${witness.homeId}","incarnation":"${witness.incarnation}","pid":42,"version":"1.2.3"}}`;
  expect(signed.proof).toBe(createHmac("sha256", responseKey).update(responseBytes).digest("hex"));
});

it("rejects mutations of every authenticated request field and strict shape violations", () => {
  const proofs = new MaintenanceProofs(oldKey);
  const signed = proofs.signRequest(stop);
  expect(proofs.verifyRequest(signed, "stop", witness)).toEqual(stop);
  const variants = [
    { version: 1 }, { direction: "response" }, { method: "GET" }, { operation: "drain" },
    { nonce: "0".repeat(64) }, { unexpected: "field" },
    ...["attemptId", "offer", "grant", "receipt"].map((field) => ({ payload: { ...stop.payload, [field]: "1".repeat(64) } })),
    { payload: { ...stop.payload, extra: 1 } },
  ];
  for (const patch of variants) {
    expect(proofs.verifyRequest({ ...signed, envelope: { ...stop, ...patch } }, "stop", witness)).toBeUndefined();
  }
  for (const different of [
    { ...witness, pid: witness.pid + 1 }, { ...witness, homeId: "0".repeat(16) },
    { ...witness, incarnation: "0".repeat(64) }, { ...witness, version: "1.2.4" },
  ]) {
    expect(proofs.verifyRequest(signed, "stop", different)).toBeUndefined();
    expect(proofs.verifyRequest({ ...signed, envelope: { ...stop, witness: different } }, "stop", different)).toBeUndefined();
  }
  expect(proofs.verifyRequest(signed, "drain", witness)).toBeUndefined();
  expect(proofs.verifyRequest({ ...signed, proof: signed.proof.toUpperCase() }, "stop", witness)).toBeUndefined();
  expect(proofs.verifyRequest({ ...signed, proof: signed.proof.slice(2) }, "stop", witness)).toBeUndefined();
  expect(proofs.verifyRequest({ ...signed, extra: true }, "stop", witness)).toBeUndefined();
  const prepared = proofs.signRequest(prepare);
  expect(proofs.verifyRequest({ ...prepared, envelope: { ...prepare, payload: { ...prepare.payload, timeoutMs: 101 } } }, "prepare", witness)).toBeUndefined();
  expect(() => proofs.signRequest({ ...prepare, payload: { ...prepare.payload, timeoutMs: 0.5 } })).toThrow();
});

it("refuses a valid response MAC over otherwise matching fields with the wrong request digest", () => {
  const proofs = new MaintenanceProofs(oldKey);
  const responseKey = createHmac("sha256", Buffer.from(oldKey, "hex")).update("cafe/maintenance/v2/response").digest();
  const digestFor = (probeNonce: string) => hash(`{"direction":"request","method":"GET","nonce":"${probeNonce}","operation":"instance","payload":{},"version":2,"witness":null}`);
  const signFixture = (requestDigest: string) => ({
    envelope: { ...instance, requestDigest },
    proof: createHmac("sha256", responseKey).update(`{"direction":"response","method":"GET","nonce":"${nonce}","operation":"instance","payload":{"offer":"${offer}"},"requestDigest":"${requestDigest}","version":2,"witness":{"homeId":"${witness.homeId}","incarnation":"${witness.incarnation}","pid":42,"version":"1.2.3"}}`).digest("hex"),
  });
  const accepted = signFixture(digestFor(nonce));
  expect(proofs.verifyResponse(probe, accepted, witness.homeId)).toEqual(accepted.envelope);
  expect(proofs.verifyResponse(probe, signFixture(digestFor("0".repeat(64))), witness.homeId)).toBeUndefined();
});

it("binds a signed success to its typed payload", () => {
  const proofs = new MaintenanceProofs(oldKey);
  const success = {
    ...prepare, direction: "response",
    payload: { ...prepare.payload, grant, beginWithinMs: 2000, expiresInMs: 5100 },
  } as const satisfies MaintenanceSuccess;
  const signed = proofs.signResponse(prepare, success);
  expect(proofs.verifyResponse(prepare, signed, witness.homeId)).toMatchObject(success);
  expect(() => proofs.signResponse(prepare, { ...success, payload: { ...success.payload, offer: "0".repeat(64) } })).toThrow();

  const drain = { ...stop, operation: "drain", payload: binding } as const satisfies MaintenanceMutation;
  const drained = { ...drain, direction: "response", payload: { ...binding, receipt, waitedMs: 80, openThreads: 2, retryable: ["thread-1", "thread-2"] } } as const satisfies MaintenanceSuccess;
  const drainProof = proofs.signResponse(drain, drained);
  expect(proofs.verifyResponse(drain, drainProof, witness.homeId)).toMatchObject(drained);
  for (const payload of [
    { ...drained.payload, waitedMs: 81 }, { ...drained.payload, openThreads: 1 },
    { ...drained.payload, retryable: ["thread-2", "thread-1"] }, { ...drained.payload, retryable: ["thread-1", false] },
    { ...drained.payload, receipt: "0".repeat(64) },
  ]) {
    expect(proofs.verifyResponse(drain, { ...drainProof, envelope: { ...drainProof.envelope, payload } }, witness.homeId)).toBeUndefined();
  }

  const stopProof = proofs.signResponse(stop, stopped);
  expect(proofs.verifyResponse(stop, stopProof, witness.homeId)).toMatchObject(stopped);
  const wrongStop = { ...stop, payload: { ...stop.payload, receipt: "0".repeat(64) } };
  expect(proofs.verifyResponse(wrongStop, stopProof, witness.homeId)).toBeUndefined();
  expect(proofs.verifyResponse(stop, { ...stopProof, envelope: { ...stopProof.envelope, payload: { ...stopped.payload, ok: false } } }, witness.homeId)).toBeUndefined();
});

it("refuses a different credential or a persisted verifier in either direction", () => {
  const old = new MaintenanceProofs(oldKey);
  const current = new MaintenanceProofs(nextKey);
  const verifier = new MaintenanceProofs(hash(nextKey));
  const signed = current.signRequest(stop);
  const reply = current.signResponse(stop, stopped);
  for (const foreign of [old, verifier]) {
    expect(current.verifyRequest(foreign.signRequest(stop), "stop", witness)).toBeUndefined();
    expect(foreign.verifyRequest(signed, "stop", witness)).toBeUndefined();
    expect(foreign.verifyResponse(stop, reply, witness.homeId)).toBeUndefined();
  }
  expect(() => new MaintenanceProofs(`${oldKey}\n`)).toThrow();
});

const homes: string[] = [];
afterEach(() => { for (const home of homes.splice(0)) rmSync(home, { recursive: true }); });

function scratchHome() {
  const home = mkdtempSync(join(tmpdir(), "cafe-maintenance-auth-"));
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
  expect(restarted.maintenance?.verifyRequest(new MaintenanceProofs(oldKey).signRequest(stop), "stop", witness)).toEqual(stop);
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

it("keeps the current generation on refused authorization and installs a whole new generation after commit", () => {
  const { file, identity, beforeCommit } = operatorFixture();
  const initial = identity.maintenance!;
  const signed = new MaintenanceProofs(oldKey).signRequest(stop);
  expect(initial.verifyRequest(signed, "stop", witness)).toEqual(stop);
  expect(() => identity.rotate({ currentKey: nextKey })).toThrow(/requires the current/);
  expect(identity.maintenance).toBe(initial);
  beforeCommit((next) => {
    expect(readFileSync(file, "utf8")).toBe(nextKey);
    expect(next).toBe(hash(nextKey));
    expect(identity.digest).toBe(hash(oldKey));
    expect(identity.maintenance).toBeUndefined();
  });
  identity.rotate({ currentKey: oldKey });
  expect(identity.digest).toBe(hash(nextKey));
  expect(identity.maintenance).not.toBe(initial);
  expect(identity.maintenance?.verifyRequest(signed, "stop", witness)).toBeUndefined();
  expect(identity.maintenance?.verifyRequest(new MaintenanceProofs(nextKey).signRequest(stop), "stop", witness)).toEqual(stop);
});

it("refuses maintenance after a failed verifier commit until explicit operator repair", () => {
  const { file, identity, load, beforeCommit } = operatorFixture();
  beforeCommit(() => { throw new Error("synthetic verifier commit failure"); });
  expect(() => identity.rotate({ currentKey: oldKey })).toThrow("synthetic verifier commit failure");
  expect(readFileSync(file, "utf8")).toBe(nextKey);
  expect(identity.digest).toBe(hash(oldKey));
  expect(identity.maintenance).toBeUndefined();
  expect(() => identity.rotate({ currentKey: oldKey })).toThrow(/does not match/);
  expect(() => load()).toThrow(/does not match/);
  beforeCommit(() => {});
  identity.rotate({ reset: true });
  expect(readFileSync(file, "utf8")).toBe(resetKey);
  expect(identity.digest).toBe(hash(resetKey));
  const request = new MaintenanceProofs(resetKey).signRequest(stop);
  expect(identity.maintenance?.verifyRequest(request, "stop", witness)).toEqual(stop);
  expect(load().maintenance?.verifyRequest(request, "stop", witness)).toEqual(stop);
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
    const oldRequest = new MaintenanceProofs(oldKey).signRequest(stop);
    expect(identity.maintenance?.verifyRequest(oldRequest, "stop", witness)).toEqual(stop);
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
    expect(identity.maintenance).toBeUndefined();

    store.onBegin = () => {
      store.setKv("test-begin-savepoint", true);
      throw new Error("forced begin hook savepoint failure");
    };
    identity.rotate({ reset: true });
    expect(store.getKv("test-begin-savepoint")).toBeUndefined();
    expect(readSavedVerifier()).toBe(JSON.stringify(hash(resetKey)));
    expect(identity.verify(oldKey)).toBe(false);
    expect(identity.verify(nextKey)).toBe(false);
    expect(identity.verify(resetKey)).toBe(true);
    expect(identity.maintenance?.verifyRequest(new MaintenanceProofs(resetKey).signRequest(stop), "stop", witness)).toEqual(stop);
    expect(identity.maintenance?.verifyRequest(oldRequest, "stop", witness)).toBeUndefined();
  } finally {
    reader.close();
    store.close();
  }
});
