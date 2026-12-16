# Roster Addressing Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Route a team's bare recipient names deterministically and give callers a truthful creation result.

**Architecture:** Verify a local sender's authoritative roster before querying live recipients. Use the existing exact assignment path for resolved instances, and centralize zero-target receipt presentation.

**Tech Stack:** TypeScript, existing daemon registry and routing, Vitest.

**Spec:** [Resolve team recipients from the roster](../specs/2026-12-16-cafe-roster-addressing-design.md), independently reviewed with the instance, person and Edge constraints incorporated.

## Global Constraints

Preserve implicit follow-ups, existing Order and assignment identifiers, TeamSpec and schema. Root publications and registered local identity do not grant any new authorization. An address has a maximum of eight actionable suggestions. Keep protocol changes additive if needed.

## Review Focus

Prove the offline namesake, stale exact slot, same-Host alias/canonical collision, Edge registration before Root echo, and parent person-name/duty collision. Check no Thread on fresh deterministic rejection, no displaced prior turn, and needsHuman versus recorded failure receipts on customer/Agent entry points.

### Task 1: Resolve recipients and surface failures

**Files:** `packages/daemon/src/{daemon,registry,teams/resolution}.ts`, `packages/{protocol,cli,pi-extension}/src`, matching routing/client tests, and bilingual team guides.

- [ ] Add same-Host two-team public RPC tests: both bare sends reach their own tester, an unavailable local tester rejects before persistence, external ambiguity has both executable addresses, and a qualified missing instance never becomes a duty. Add Edge slot and full-address alias negative controls where existing harnesses expose the path. Run the new focused tests on the predecessor and observe failures.
- [ ] Bind the sending peer to its keyed authoritative roster and resolve a canonical member or duty before global lookup. Use a roster member resolver over local candidates and check registry routability before delivery. Split exact numbered lookup from team/duty fallback, reserve local instance slots, and remove Host-guess tie-breaking. Pre-resolve a fresh explicit recipient before staging writes; preserve person conflict and existing nonambiguous nonlocal creation behavior. Reuse the decision and keep inherited channels.
- [ ] Pin the result of a previously persisted route failure through the Pi tool or CLI/MCP transports. Preserve actual pair fields, preserve needsHuman, and avoid claiming sent when no delivery occurred. Update team guide targeting guidance and keep explicit agent addresses usable for cross-team calls.
- [ ] Run routing/person/registration, CLI/MCP/extension targeted tests and project typecheck, then independently review and commit. Run the full suite once before merging the branch.
