# Router prepare/commit Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A router setting is applied and reported by the same Home that saves it, without undoing newer settings.

**Architecture:** Separate candidate preparation and the current intent from the YAML/domain commit. Keep router request decoding, offline eligibility and UI adapters outside the router builder.

**Tech Stack:** Node/TypeScript, YAML, existing SQLite sidecar coordination, Vitest.

**Spec:** `docs/superpowers/specs/2026-12-22-cafe-router-prepare-commit-design.md`

## Global Constraints

No transport, replicated order event, or business schema change. Keep file config and short locks; no waits in the configuration lock. Keep the legacy Web `{model}` request and avoid sending new CLI shapes to legacy endpoints. Keep serving current workloads while a hot candidate prepares.

## Review Focus

- Mixed releases cannot mistake a newly shaped request for rules mode.
- Two different Hosts cannot both be part of one write/apply operation.
- Late superseded results and shutdown cannot commit; same-value user choices keep their order.
- Timeout/concurrency changes must really reach the active router; independent saved settings stay saved, not silently applied.
- Failed manual application retains a pending change, not a false success; startup Orders do not wait on an obsolete model.

---

### Task 1: Prepare and publish router intent

Files: `packages/daemon/src/config.ts`, `packages/daemon/src/daemon.ts`, `packages/daemon/src/index.ts`, `tests/config-contract.test.ts`, `tests/router-control.test.ts`, `tests/router-loading.test.ts`.

Produces: `RouterConfig`, `RouterEdit`, `parseRouterEdit(key, value)`, `commitRouterEdit(home, edit, expected)`, `daemon.setRouterSetting(edit)`, `daemon.applySavedRouter()`, `daemon.stopRouterChanges()`.

- [ ] Add RED assertions: during pending `setRouterModel("fake/slow")` the saved model remains `undefined`; newer identical input succeeds once, older receipt is `ok:false, code:"router_superseded"`. Unrelated `retention.days=17` survives. Concurrent external change of the same field is not overwritten. `reload` with failed saved model leaves the applied model unchanged and pending. Same-model changed timeout/concurrency is sampled by the actual router builder; startup Orders are no longer tied to a superseded preparation.
- [ ] Run the affected Vitest files; read expected assertion failures.
- [ ] Implement candidate-only loads with bounded per-model in-flight preparation; make edits compare and patch only their owned field, and publish only the current operation. Route startup and apply through the same candidate guard. Stop admissions before cleanup yields. Replace the old ABA rollback test with operation-level same-value and conflict assertions; remove unused config `restore` after CLI switches.
- [ ] Re-run tests and typecheck; verify all changes staged before committing.

### Task 2: One credible CLI/Web target and receipt

Files: `packages/daemon/src/server.ts`, `packages/cli/src/context.ts`, `packages/cli/src/groups/config.ts`, `packages/cli/src/local-management.ts`, `packages/web/src/api.ts` if needed, API and ownership tests and operation guides.

Consumes task 1 router operation and result. Produces `POST /api/router/settings` accepting `{key,value}` with optional all-or-none implicit instance proof, plus backward-compatible Web `POST /api/router` and `POST /api/reload`.

- [ ] Add RED end-to-end: explicit A → B edits B only; absent target leaves both files unchanged; old target without `/api/router/settings` does not receive legacy writes; mismatching implicit instance guard rejects; offline `router.model` saves with no applied claim. Router-only apply skips Root; an application rejection returns nonzero and stays pending. Assert successful same-model limits, not just `applied:true`.
- [ ] Run relevant tests and verify the intended failures.
- [ ] Implement the endpoint and shared validation, safe offline save under writer lease, target read-side views and explicit outcomes. Keep unrelated `root` effect independent, no protocol version change. Update route allowlists/fixtures and zh/en guides. Remove obsolete snapshot rollback logic.
- [ ] Rerun targeted suites, typecheck, independent review, then run `npm run gate:release`, packed walk-through, local merge and authorized push/CI. Leave deployment until the release gates and CI, and update handoff with the evidence and external blockers.
