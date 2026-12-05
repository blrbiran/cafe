# Exact High-Fanout Oracle Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Establish persisted selection and status oracles for the full/current-truncated/exact views, and reject an incompatible exact tie-breaker.

**Architecture:** Temporary Store and self-asserting script. Compare actual legacy Store selectors with a named alternate exact SQL selector without installing its proposed index. This first task does not build the incremental candidate or make a performance claim.

**Tech Stack:** Node, SQLite, TypeScript, protocol task-state reducers.

**Spec:** [Full high-fanout proof](../specs/2026-12-05-task-fanout-full-proof-design.md), independently reviewed.

## Global Constraints

- Temporary home, no production schema or selection change. Compare selected member IDs in addition to statuses.
- Keep existing exact tie behavior as the measured control for this SQLite build. No assumption that rowid order is a protocol.

## Review Focus

- A sparse parent must not disappear behind a high-fanout neighbor.
- `9,999 → 10,000 → 10,001` uses the right per-entry cap for each view.
- Same-degree but different Agent/clarification or earlier turn must not produce the same status by accident.
- Exact ties must include a control where the changed membership changes visible task status.
- Verify the scratch DB population; reject an unexercised tie fixture.

---

### Task 1: Persisted oracle and incompatible tie negative control

**Files:** Create `scripts/perf-task-fanout-exact.ts`.

- [ ] Seed actual SQLite Store with 10,002 tied children and one sparse parent. Only the first inserted child is Agent work; validate old exact membership, reversed-key alternate membership and differing `awaiting_report`/`done`. Then delete above the cap and compare entire selected sets at the threshold. Verify current Thread uses a different 10,000 window and remains partial when exactly full.
- [ ] Add small direct status controls for previous-vs-current turn, Agent-vs-human and terminal parent allowed/disallowed clarification-open transitions. Use literal outcomes, fail if seed is incomplete. Test scope mixed current/exact separately, not by running a proposed reducer twice.
- [ ] Run `node scripts/perf-task-fanout-exact.ts`. Expect self-check and nonzero evidence changed selection. Run existing `node scripts/perf-task-fanout.ts --check-only` sequentially; neither emits a performance claim.

### Future task: complete incremental proof

Test-only narrow-fact representation, complete range, exact scope, bounded scope transitions, max closure removal, atomic state/rebuild and same-durability benchmark remain separate. No candidate promoted if this oracle finds a difference.
