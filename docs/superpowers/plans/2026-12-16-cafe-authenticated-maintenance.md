# Authenticated maintenance Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Let `update apply` recover automatic online maintenance without trusting an unauthenticated listener or transmitting the reusable operator key.

**Architecture:** Separate the Node-only message proofs from the existing monotonic attempt state, then connect the new authenticated transport and affirmative offline branch to apply. Keep recovery witnesses, managed service tests, and collection rollout distinct.

**Tech Stack:** Node `crypto` and `http`, TypeScript, Vitest, scratch daemon subprocesses and packages.

**Spec:** [Authenticate the maintenance exchange](../specs/2026-12-16-cafe-authenticated-maintenance-design.md), independently reviewed before this plan.

## Global Constraints

No plaintext key or persisted verifier in request/response/logs. Direct configured loopback, no proxy, redirects or legacy fallback. Do not infer quiescence from a failed Health request. Do not enable collection, change live schema, or run native service jobs without authorization.

## Review Focus

Forged first listener and an answering but wrong incarnation; v1 and stripped-auth responses; stale and cross-action proof replay; failure between rotating the credential file and verifier; same-PID replacement between witness and prepare; lost stop reply after actual exit; real legacy contention during pointer publication.

### Task 1: Prove the maintenance messages and key lifecycle

**Files:** Node-only shared auth module near `packages/daemon/src/api/update-maintenance.ts`, daemon's operator load/rotation boundary, focused protocol test.

- [ ] Define one canonical v2 envelope with direction, method/operation, fresh nonce, typed witness including version, exact attempt/offer/grant, and complete payload. Signed success binds the accepted request digest. Source the two scoped HMAC keys from the validated operator key image, never the persisted verifier.
- [ ] Start with tests that reject tampered fields, cross-action/instance, old credential and wrong-request proof; demonstrate the two directions are distinct. Add atomic-generation and partial rotation refusal. Use the current verifier only for its existing purposes.

### Task 2: Route an authenticated daemon operation before any changes

**Files:** daemon maintenance API and its loopback/subprocess tests.

- [ ] Add read-only v2 challenge, fixed short offer expiry, atomic consume and same-session idempotency. Sign each accepted response with its request binding, invalidate state on rotation, and consume/sign stop in the same synchronous transition. Do not publish a capability or use a v1 fallback yet.
- [ ] Verify false listener response, no credential disclosure, unused stale offer, body arrives after expiry, revoked request while drain awaited, same-PID new instance, lost receipt, and actual disposable PID completion.

### Task 3: Integrate apply without changing rollback semantics

**Files:** `packages/cli/src/update.ts`, the CLI maintenance transport, `tests/update.test.ts`, the native-fixture transport and bilingual operation guides.

- [ ] Bind first authority to the signed `/instance`; use Health as a witness only after binding, not to supply unverified generation to recovery. Send authenticated direct v2 messages with explicit time/size bounds. No pointer/backup on missing or invalid stop success.
- [ ] Apply the verified writer-lease plus legacy-marker offline contract only where package/job/endpoint evidence is affirmative. Refuse other cases before effects. Verify legacy process contention, ambiguous manager observation, late listener, old online no mutations, and known positively offline apply.
- [ ] Keep the candidate-only snapshot and legacy guarded rollback-fault routing from the local fixture draft; predecessor v2 goes straight to the configured endpoint. Rebuild a cooperating older ceiling-12 fixture and a candidate ceiling-13 fixture, separately retain the historical uncooperative package as a rejection arm. Run package tests and report native/collection only after their distinct authorized gate.
