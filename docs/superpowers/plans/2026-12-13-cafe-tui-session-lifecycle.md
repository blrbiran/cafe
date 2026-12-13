# Cafe TUI session lifecycle implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Leave no scheduled client reconnect or environment mutation behind when a terminal session is closed or a user asks for a launch hint.

**Architecture:** Keep socket and backoff ownership in `CafeClient`. Keep the shell hint in the extension command; it describes a separate launch, not a way to select the current process's identity.

**Tech Stack:** TypeScript, Node WebSocket, Vitest.

**Spec:** `docs/superpowers/specs/2026-12-13-cafe-tui-session-identity-design.md`, Round 122 first slice.

## Global constraints

- No new registration mode, saved binding, or resume-proof semantics in this slice.
- Preserve explicit `CAFE_TEAM_MEMBER` / `CAFE_TEAM_DIR` startup and managed workers.

## Review focus

- A scheduled reconnect must not open a new socket after `close()`, even if a new `connect()` has reset the client for a different socket.
- Close before an awaited initialization or registration response must not accept that response, write proof, or announce registration.
- A terminal that shuts down while waiting for registration does not publish or keep a client.
- The hint works for both the matching and different member directory without leaking selection into the running process.

### Task 1: Cancel closed client attempts

- [ ] Add a reconnect regression in `tests/client-reconnect.test.ts`: after the socket closes and a retry is scheduled, close the client; assert no second connection after the backoff. Keep the existing reconnect and proof tests unchanged.
- [ ] Observe the regression against current `CafeClient`, then give `packages/protocol/src/client.ts` one owned reconnect timer. Clear it in `close()`, refuse `open()` after close, and verify socket ownership after the awaited hello and registration before writing client state. Use a generation shared by `open()` and the transition retry loop; a newer explicit `connect()` must not re-enable the old loop.
- [ ] Run `node scripts/test.mjs tests/client-reconnect.test.ts`.

### Task 2: Render a hint without changing selection

- [ ] Extend `tests/pi-extension.test.ts` to assert that the existing `/cafe-team` hint leaves both environment variables unset. Observe the regression, then remove both environment writes in `packages/pi-extension/src/cafe.ts` without changing hint generation.
- [ ] Hold the registration RPC behind a promise in the extension test; fire shutdown, release the request, and assert the old identity is never registered. Keep a single in-flight startup owned by `session_start`; abort its health probe and close its provisional client on `session_shutdown`. Do not publish its result after invalidation.
- [ ] Run `node scripts/test.mjs tests/pi-extension.test.ts tests/pi-team-roster-discovery.test.ts`. Record the separate installed-runtime gate before any future automatic binding.
