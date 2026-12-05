# Caller Retry Key Scope Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Remove the bare credential namespace from the existing in-process create retry cache.

**Architecture:** Keep credential and Host authority verification in `resolveCallerPrincipal`. Key the Map with a JSON tuple of local Host ID, verified kind, verified principal ID and caller request key. Fingerprint remains a value in the original Map entry.

**Tech Stack:** TypeScript, Vitest, existing HTTP caller principal and SQLite provisioning paths.

**Spec:** [Independently reviewed D prerequisite](../specs/2026-12-05-k1b-prerequisite-proof-design.md#d-提交后无原响应的重试契约), specifically「人和 Connector 的摘要可能相同，不能复用裸摘要命名空间」. No new runtime specification or wire change is needed for this exact namespace correction.

## Global Constraints

No change to TTL, capacity, authorization, credential data on disk, old result error handling or protocol. No claim of durability.

## Review Focus

The same 64-hex fixture and key must be isolated between independently validated human and connector, while same-kind authorized retry must still return its original Order. Revocation remains an authenticated lookup and prevents result access.

### Task 1: Remove the duplicate bare digest namespace

**Files:** `tests/caller-identity.test.ts`, `packages/daemon/src/daemon.ts`.

- [ ] Write a real HTTP test using the same credential digest in two namespaces. Assert two different Order IDs, each same-kind request retains its ID, changed input conflicts within one scope, and a revoked connector key returns 401.
- [ ] Run `npm test -- tests/caller-identity.test.ts` and verify that the old key conflates the independent IDs.
- [ ] Replace the Map key with `JSON.stringify([this.hostId, principal.kind, principal.principalId, key])`, remove `CallerPrincipal.scopeKey` and its constructions. No change to principal provisioning or lookup.
- [ ] Rerun `npm test -- tests/caller-identity.test.ts tests/connector.test.ts`, typecheck and request independent code review before committing.
