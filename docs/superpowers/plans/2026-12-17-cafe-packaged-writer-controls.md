# Packaged writer controls Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Demonstrate the difference between a known terminated cooperating predecessor and a pre-lease packaged writer. Do not infer any other Home is offline.

**Architecture:** Build two local Git snapshots into scratch npm tarballs, with the project lockfile offline. Own the processes and Homes directly, on distinct loopback ports, with no native manager. Use real `openMaintenance` and `acquireWriterLease` for the evidence. No production integration in this slice.

**Tech Stack:** Cafe tarballs, npm offline cache, Node HTTP/SQLite, scratch subprocesses.

**Spec:** [Verified Home writer handoff](../specs/2026-12-17-cafe-writer-handoff-design.md), independently reviewed.

## Global Constraints

No real service registration, existing Home, backups, external requests, paid models, publishing or global npm change. Preserve installed user services and act only on the exact child PIDs created by the fixture. Record blocked arms without using fake manager success.

## Review Focus

An empty configured loopback port does not exclude an in-transit writer. A refused initial connection, authenticated stop receipt, observed PID exit and OS lease are separate facts. A leased offline test is scoped to the known cooperating binary and does not replace the legacy or native manager tests.

### Task 1: Pack and verify the two controls

- [ ] In fresh temp directories build and pack the current candidate and the exact pre-lease predecessor (parent of `754911b`). Verify actual executable hash and `schema-version` on each. Run the repository package smoke check in the candidate checkout without the optional model package.
- [ ] Start the current packaged binary in a disposable Home. Match Health with the fixture child PID/Home. Confirm a competing acquire of the Home writer lease fails. Establish v2 instance, obtain exact stop acceptance and await the actual child exit. Hold the lease, assert configured loopback refuses and no old PID marker, start a competing copy of the same package and assert writer refusal before application writes. Release the lease and confirm the known process can restart on that Home.
- [ ] Start the pre-lease package separately. Confirm its genuine process Health and a v2 authentication refusal without stopping it. Show the current lease is obtainable despite the live old writer. Separately retain existing late marker-cleanup evidence; neither an unrelated successful smoke test nor a lease acquire authorizes upgrade here.
- [ ] Record exact observed scope, which controls ran, and pending native gates. No claim of full handoff or production support from these controls.
