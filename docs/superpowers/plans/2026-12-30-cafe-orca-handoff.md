# Cafe–Orca Handoff Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Prove a single explicitly authorized handoff across real local Cafe and Orca, including receipt loss and restart of the adapter.

**Architecture:** An isolated driver admits one exact Order and runs a durable Barista against an owned Orca panel instance. The adapter persists the exact transfer envelope and report intent; Cafe and Orca each keep their own authoritative state.

**Tech Stack:** TypeScript, CafeClient, Linux/macOS local UDS, Orca control CLI/server, Node fs, Vitest.

**Spec:** `docs/superpowers/specs/2026-12-30-cafe-orca-handoff-design.md`

## Global Constraints

Single Host and registered scratch Git repo, no production integrations or person credential in the adapter. Keep Cafe-only and Orca-only paths. No authoritative-state mirror or general-purpose command executor. Use controlled runtime providers unless a necessary model call has been explicitly authorized.

## Review Focus

Cancel before durable defer; changing Agent ID; dropped committed response; changed panel instance at the same path; completed review vs pending delivery.

### Task 1: Evidence-driven isolated adapter

**Files:** A small opt-in prototype under `scripts/prototypes/` and its isolated verification fixture; reference the existing Orca panel/ccloop/requirement fixture rather than modifying Orca if the existing control surface suffices.

**Interfaces:** Prototype driver binds a project and one exact Cafe Order, and adapter stores `{threadId, orderId, agentId, instance, groupId, request, deferredText, report?}`. Orca command GET and POST retain exact route, revision, ID and payload. A report is sent only on validated terminal evidence, with exact persisted text.

- [ ] Build two controlled checks: a cancellation/unauthorized input cannot cause an Orca create; a dropped committed receipt and restarted adapter produce one work group and one report. Run them first without a handoff implementation and observe missing behavior.
- [ ] Implement the allowlisted intake and persistent binding, Cafe defer-before-send, Orca exact receipt lookup and replay, and version-bound answer. Leave draft acceptance/start/stop with Orca. Report only recorded evidence; on ambiguous identity or delivery leave a pending/unknown observation, not a fabricated result.
- [ ] Run integrated real Cafe and Orca control/driver with isolated Git work, test credentials and controlled model; assert fixed group, one mutation, answer and accepted actual commit, and original Cafe result. Inject lost open and report receipts and restart the adapter. Separately report any unfinished prerequisites without calling the prototype shipped.
- [ ] Show diff, review and commit only the artifacts with checkable scope. Follow-up deployable packaging and cross-Host control remain out of scope.
