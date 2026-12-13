# Native managed collection rollback drill Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Reproduce compatible automatic fallback and refusal after a collection commit using real packages under native launchd.

**Architecture:** Build two scratch-only release archives. A fixture harness calls the real updater with a unique label and routes update health probes through a loopback fault endpoint. The candidate commits a real collection event before the fenced probe returns the same failure as the control probe.

**Tech Stack:** macOS launchd, Node 22.19+, SQLite, npm release archives.

**Spec:** [native managed collection rollback drill](../specs/2026-12-14-cafe-managed-collection-drill-design.md)

## Global Constraints

- Private scratch source copies and service files. Use a literal `127.0.0.1` bind in both fixture entry points and check listener addresses.
- Use schema ceilings 12 and 13, the same wire protocol, different release versions, no saved workers, external router, connectors or peers.
- Keep the default Cafe job, configuration, and production feature advertisement intact.

## Review Focus

- Foreign/default service or wrong PID. Require a new fixture label, expected plist and account paths, direct Health and native PID agreement.
- A candidate that fails before it can serve. Require direct healthy snapshot and the exact proxy failure, even in the control.
- A missed collection commit. Require an advertised policy, two accepted replies, and durable schema 13 before the fault response.
- A mismatched or changed backup. Require exact original Order evidence after opening a copy in the old release.
- A rejected clone opened or modified by the old binary. Require the exact schema error and compare event rows before and after both old launches.

### Task 1: Prepare the two fixture packages and run the native matrix

- [x] Build the predecessor from a trusted schema-12 revision and candidate from the reviewed tree in private workspace directories. Set distinct fixture versions and loopback bind. Advertise collection only in the candidate. Check protocol and schema via packaged CLI, then record archive SHA-256.
- [x] Implement `scripts/check-managed-collection.ts <predecessor.tgz> <predecessor-sha256> <candidate.tgz> <candidate-sha256>`. Create fresh Homes and start each managed job via the native service API under its own label. Record state before and after. Gate fixture snapshots by active package version and assert the injected error caused the update to fail.
- [x] Run the control and fenced cases, then use Cafe's online backup to clone the fenced database. Require a foreground and native predecessor refusal on separate clones, unchanged exact event rows, and a native predecessor boot and exact result from an updater backup copy. Require explicit rollback refusal on the fenced Home.
- [x] Verify cleanup of fixture jobs and listeners and typecheck. Record the native result and fixture boundaries in the round handoff.
