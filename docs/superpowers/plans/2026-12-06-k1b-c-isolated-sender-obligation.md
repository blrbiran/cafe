# Isolated K1b C Sender Reservation Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Prove that the exact sender obligation outlives interruption and becomes eligible only when its assignment frame is proven complete.

**Architecture:** Keep the existing creation witness and add a specifically validated assignment entry to the same byte verifier. The test child stores one obligation with source, target Host/Agent and data generation in an isolated SQLite file before appending. A new process inspects the original row and byte evidence.

**Tech Stack:** TypeScript, Node SQLite, test-only child process IPC, Vitest.

**Spec:** [C assignment delivery obligation](../specs/2026-12-06-k1b-c-assignment-delivery-obligation-design.md).

## Global Constraints

- No daemon call sites, live transports, compatibility routes or production schema changes. The proof has one scope, one existing journal and one remote TLS-style assignment identity.
- Shared byte verification stays private to `journal-witness.ts`. Creation and assignment preparation validate their own envelope shapes. Inspections after unrelated later writes stay conservative.

## Review Focus

- A complete assignment is proven by bound bytes, never by the mere presence of a reservation.
- Recover original Host, Agent, assignment and event identity. A different target cannot claim the row.
- A parseable frame missing LF and same-name replacement file cannot become eligible.
- A second obligation at capacity gets refused before its first journal byte and the first remains available.

## Task 1. Prove the exact assignment reservation in scratch storage

- [x] Add `sender obligation` cases in `tests/k1b-strict-witness.test.ts`, whose file is already in the process test group. Require the `reserved`, `partial`, `complete`, and file replacement outcomes. Assert wrong target and saturation. Use the existing checked IPC barrier helper for `SIGKILL` and fresh-process inspection.
- [x] Run `npm test -- tests/k1b-strict-witness.test.ts -t 'sender obligation.*complete'`. Observed the expected fixture exit before the barrier while the command was missing.
- [x] Add `prepareAssignmentWitness(file, env)` for an ordinary TLS assignment of exact typed reference and share the file-verification logic with creation. Add `tests/fixtures/k1b-assignment-obligation-child.ts` with one bounded sender reservation. Use the same strict append for the synthetic frame, then close the loop by reading the persisted tuple in a new process.
- [x] Verify with the focused B/C/D suite, typecheck and independent review. The new controls failed for body-bearing references and altered row targets. Strict reference validation and derivation from the witnessed frame fixed both. Root/recipient work remains open.
