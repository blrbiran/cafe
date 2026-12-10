# Wire Contract Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Share the names used by production callers and handlers for seven RPC methods, plus the three assignment-retry codes.

**Architecture:** Extend existing `Methods`, share narrow `RpcCodes` in `peer.ts`, and use the existing `Feature` type at owned checks. Keep externally received strings extensible.

**Tech Stack:** TypeScript and Vitest.

**Spec:** [Cross-package wire contracts](../specs/2026-12-11-cafe-v20-c2-wire-contract-design.md).

## Global Constraints

Protocol 7, schema 12 and wire values unchanged. Keep caller checks, cancel aliases and TLS readiness ordering.

## Review Focus

Older wire callers still use the same literals. Timeout keeps its liveness behavior. Closed links remain retryable without marking stored replication input as poison.

### Task 1: Register and reuse existing wire values

- [x] Pin the protocol 7 literals in `tests/versions.test.ts` and confirm the new registry entries are presently absent.
- [x] Extend `Methods` in `packages/protocol/src/index.ts`. Use the values in `client.ts` and `daemon.ts` without moving handlers or sends.
- [x] Add `RpcCodes` to `peer.ts` with `assignmentPending`, `timeout`, and `closed`. Reuse them in the producers, assignment retry, client liveness and replication handling. Keep `RpcError.code` as `string`.
- [x] Use `Feature` in the private client negotiation and CLI `requireFeature`; retain public `supports(string)`.
- [x] Verify typecheck, exact result and cancel, assignment receipt recovery, TLS enrollment and record classification tests. Request independent review before merge.
