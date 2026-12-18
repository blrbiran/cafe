# One person across CLI, Web and devices — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The Web never offers an action its viewer will be refused, has a "Mine" page, and one person's CLI, browsers and phone act as one owner.

**Architecture:** Step 1 adds per-viewer facts to two existing reads (thread detail `viewer`, children list `answerable`) computed by the same predicates the actions use, and a Web Mine page over `/api/inbox`. Step 2 adds an `owner_links` state map, one `ownerMatches()` rule used by every owner comparison, operator-gated pair codes, `cafe web`, and the Web confirm-to-link flow.

**Tech Stack:** TypeScript, node:sqlite, React (packages/web), vitest (+ happy-dom for Web tests).

**Spec:** `docs/superpowers/specs/2026-12-19-cafe-one-person-design.md` (rev.2)

## Global Constraints

- Owner credentials travel only over loopback or HTTPS; never forwarded to the Root.
- No protocol, event, replication or schema-ladder change; `owner_links` is a STATE_MAPS entry created on write, read tolerant of absence.
- Pair codes: 26 base32 chars (128 bits), 5 minutes, one use, ≤16 live, mint needs operator credential + CLI owner key, loopback only.
- The Web never redeems a pair code without a click.
- zh and en for every new Web string; "需要你的答复/Waiting for your answer" only where true for the viewer, otherwise "等人答复/Waiting for a person's answer".

## Review Focus

- A follow-up from another client changes the current Order: `viewer.cancel` must flip on the refreshed detail (Task 1 test).
- A remote plain-HTTP page: the detail and children reads must still succeed without a key (Task 2 test: `call` not given a key there).
- An old Home with no `state_owner_links`: daemon starts, no links, first link creates the table (Task 5 test).
- A browser already linked to another person opening a fresh pair link: `409 conflict`, link unchanged (Task 6 test).
- A pair link opened by a page the person did not intend: no request before the click (Task 8 test).

---

### Task 1: daemon per-viewer facts

**Files:** Modify `packages/daemon/src/daemon.ts` (extract `stopRoot()` from `stopTask`; add `viewerOf()`, `answerableChildren()`), `packages/daemon/src/server.ts` (detail and children routes), `packages/protocol/src/views.ts` (`ThreadDetailView.viewer?`, children response `answerable?`). Test: `tests/thread-viewer.test.ts`.

**Interfaces — Produces:**
- `Daemon.viewerOf(meta: ThreadMeta, ownerKey: string): { cancel: boolean; stop: boolean }`
- `Daemon.answerableChildren(children: ThreadMeta[], ownerKey: string): string[]`
- `ThreadDetailView.viewer?: { cancel: boolean; stop: boolean }`; children object response gains `answerable?: string[]`.
- Server: key read only when `isLoopback(req) || TLS`.

- [ ] Test: owner key → `viewer {cancel:true, stop:false}` for an open Order; other key → both false; no key → no `viewer`; after the Order closes with linked work running `stop:true` for owner; children list with key lists the escalated child for its owner only; after a follow-up created with another key, owner's `cancel` false.
- [ ] Run, see FAIL. Implement. Run `npx vitest run tests/thread-viewer.test.ts` PASS; re-run `tests/task-stop.test.ts tests/inbox.test.ts`.
- [ ] Commit.

### Task 2: Web honest actions

**Files:** `packages/web/src/api.ts` (`thread(id, opts, withOwner)` and `children(..., withOwner)` pass the key only when `callerCredentialTransport(location.origin) !== "remote-plaintext"`), `packages/web/src/store.ts` (keep `detail.viewer` on open and on refresh of the open thread; children `answerable`), `packages/web/src/pages/Conversation.tsx` (gate Answer/Cancel/Stop; reason line), `packages/web/src/outcome.ts` + i18n (`needsHuman` only when the viewer's; `waitingPerson` otherwise). Test: `tests/web-viewer-actions.test.tsx`.

- [ ] Tests: no Cancel/Stop/Answer without viewer facts and the right reason line (other Home / not linked / someone else); with them, buttons shown; Clarification status text "Waiting for a person's answer" when not answerable.
- [ ] Implement; run Web tests touching Conversation (`tests/web-linked-tasks.test.tsx`, `tests/web-followup-outcome.test.ts`, new). Commit.

### Task 3: Web Mine page + network refusal

**Files:** `packages/web/src/route.ts` (`{page:"mine"}`, `#/mine`), `packages/web/src/pages/Mine.tsx` (new), `packages/web/src/App.tsx`, `packages/web/src/Shell.tsx` (nav item, count), `packages/web/src/store.ts` (`inbox` state, `refreshInbox()` debounced 1 s on relevant events/reconnect), `packages/web/src/api.ts` (`inbox(cursor?)`), `packages/web/src/pages/Feed.tsx` (one-line banner), feed badge uses inbox parents, `packages/web/src/pages/Network.tsx` (remember refusal), i18n. Tests: `tests/web-mine.test.tsx`, extend `tests/web-removed-hosts.test.tsx`.

- [ ] Tests: Mine lists questions then threads; `questionsOmitted`, load more, `partial`; nav count; Feed banner; remote-plaintext message; RemovedHosts asks once after a 403 across roster changes.
- [ ] Implement; run; commit (step 1 done).

### Task 4: (none — step boundary) run typecheck + web check, commit step 1.

### Task 5: owner links store + one owner rule

**Files:** `packages/daemon/src/store/daemon-state.ts` (`owner_links` in STATE_MAPS), `packages/daemon/src/store/owner-links.ts` (new `OwnerLinks`), `packages/daemon/src/store.ts` (instance, `orderOwnerDigest` unchanged), `packages/daemon/src/store/threads.ts` (`ownedBy(digests: string[], …)`), `packages/daemon/src/daemon.ts` (`ownerMatches`, sites 1–5 of spec 4.1, retry text). Test: `tests/owner-links.test.ts`.

**Produces:** `OwnerLinks.person(d): string`, `.digestsOf(p): string[]`, `.link(device, person): "linked"|"same"|"conflict"`, `.unlink(device): boolean`, `.unlinkAll(person): number`, `.linked(device): boolean`.

- [ ] Tests: per site, linked browser succeeds (cancel, stop, answer, inbox lists, linked Notice/replace), unlinked refused, unlink → refused again; old Home without the table starts and links later; answer actor equals parent actor.
- [ ] Implement, run, commit.

### Task 6: pair endpoints

**Files:** `packages/daemon/src/daemon.ts` (`mintPairCode`, `redeemPairCode`, `unlinkDevice`, `unlinkAllDevices`, `ownerStatus`), `packages/daemon/src/server.ts` (routes per spec 4.2). Test: `tests/owner-pair.test.ts`.

- [ ] Tests: mint needs operator+owner and loopback; redeem one use; expired; cap 16; conflict (different person; person linked away); unlink; unlink-all; GET status.
- [ ] Implement, run, commit.

### Task 7: `cafe web`

**Files:** `packages/cli/src/groups/core.ts` (or new `groups/web.ts`), `packages/cli/src/program.ts` help line, command tree snapshot test. Test: extend `tests/owner-pair.test.ts` (CLI via execFile with `--print`, `--link` refusal without https, `--unlink-all`).

- [ ] Implement, run, update snapshot, commit.

### Task 8: Web link flow + Settings

**Files:** `packages/web/src/auth.ts` (take `pair` with/without token), `packages/web/src/main.tsx`/`App.tsx` (confirm card), `packages/web/src/api.ts` (`pair`, `unpair`, `ownerStatus`), Settings section, i18n. Tests: `tests/web-auth.test.tsx` (parsing), `tests/web-pair.test.tsx` (no request before click; success; conflict message; Settings unlink).

- [ ] Implement, run, commit.

### Task 9: docs, full gates, review, merge

- [ ] README/README_zh (`cafe web`), network guides (`--link`, `--unlink-all`), GLOSSARY.
- [ ] typecheck, web check/build, full suite once, `routing:eval`, `test:release`.
- [ ] Independent whole-branch review; fix; merge to main; push; restart daemon and smoke (`cafe web --print`, `/api/owner`, old Home table on demand); handoff.
