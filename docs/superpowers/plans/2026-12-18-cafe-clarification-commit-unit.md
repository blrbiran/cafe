# Clarification Commit Unit Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans. Steps use checkbox syntax.

**Goal:** A known-ID clarification catch-up cannot leave a new partial publication on a failed commit.

**Architecture:** Use bounded exact event queries, draft the terminal Thread projection with the existing reducer, then append the missing events and store the projection together. Publish only after the outer commit.

**Tech Stack:** TypeScript, SQLite, Vitest, existing three-Host TLS fixture.

**Spec:** [Clarification publication commit unit](../specs/2026-12-18-cafe-clarification-commit-unit-design.md), independently reviewed.

## Global constraints

Do not wrap two `recordEvent` calls, add a protocol/schema change, change regular ingestion or treat import as a destination receipt. Support the held-exact-creation case; reject incompatible or ambiguous history without writes. Repeat the exact identity, authority and tombstone checks after settling the previous group. Keep notifications and staged replay after commit.

## Review focus

Pin failed COMMIT, retry of the same wire IDs, same-ID conflicts across Threads, held creation with position removed, close-only damaged history, and old Root replies. Protect orphaned history with no Thread row and a TLS reply whose claimed host identity differs from the parent delivery. Only the tracked scratch fixture is modified.

### Task 1: Ship the known-ID atomic repair

- [x] Add destination SQLite faults to `tests/clarification-direct.test.ts`; assert that neither event, Thread row, cache nor live event survives rejection, then reuse the same pair after removing the trigger. The first live event observes the committed terminal Store row and both IDs.
- [x] Run `node_modules/.bin/vitest run tests/clarification-direct.test.ts -t 'missed-publication-(insert|commit)'`: a close insert abort left the creation, and a deferred COMMIT abort returned before the failure. The ordinary receive group is not the required atomic acceptance unit.
- [x] In `store.ts`, expose up to two parsed exact publication candidates or undefined for ambiguity/damage. In `daemon.ts` write the exact pair (or missing close) in one prepared transaction. Reuse domain Thread fold and attachment metadata rules. Install the final projection, notify, and replay causal work after commit; ordinary event writes keep the same transaction shape.
- [x] Independent reviewers identified a legal `notice`-kind publication and a post-COMMIT subscriber throwing a non-Error. Both reproduced before the fixes. Patched without weakening the exact first-turn predicate; added wrong TLS source/origin controls. Final focused suite across clarification, Store, commit journal and deletion: 59/59. Project and Web types pass.
