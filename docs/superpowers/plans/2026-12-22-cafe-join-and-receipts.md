# Cafe Join and Receipts Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A verified, recoverable Home activation and truthfully scoped network and report receipts.

**Architecture:** Enrollment stages a verified credential generation and activates it before startup under the Home writer lease. Config initialization and presentation use the saved and effective credential at their respective seams. Reporting returns a committed event receipt without a replication round trip.

**Tech Stack:** TypeScript, Node, SQLite, Vitest, existing CLI and daemon.

**Spec:** `docs/superpowers/specs/2026-12-22-cafe-join-and-receipts-design.md`, independent review resolutions included.

## Global Constraints

- No new trust model, plaintext enrollment, weakened source gate, automatic publication of retired history, or bulk history rewrite. Keep protocol 10/schema v14 if possible.
- No edit to the external ledger, paid model requirement, release publication, or use of an existing Home as an integration fixture. Leave explicitly blocked field gates separate.
- Targeted testing during development; full suite once before merge; page/stress gates for Store/replication changes; independent branch review before integration.
- Stage only each task's paths. Preserve the two pre-existing deployment-document changes until the integration/handoff stage.

## Review Focus

- Real first join on a previously TLS-enabled Home, including same slug and renamed slug; old history stays local and opens after restart, never appears under shared-token scope.
- Process failure between any credential write and activation, concurrent enrollment, renewed leaf followed by exact invite replay, and a hot/active old Home: old input remains runnable until commit; recovery after commit rolls forward once.
- Concurrent missing-token init and an explicit missing child token: one persistent valid credential, no uncredentialed entry, no network rotation or wrong-Home write.
- Pending token or TLS settings do not turn a printed invite/link into a dud; plaintext discovery is diagnosed independently of missing/old capability.
- A committed report under temporary TLS or a retired origin stays local; a legitimately queued event is not credited as delivered before evidence; duplicate returns its original event ID.

## Task 1: Verified enrollment and local history (#519)

**Files:** `packages/cli/src/groups/core.ts`, `packages/daemon/src/{index.ts,config.ts,tls/store.ts,store/hosts.ts,daemon.ts}` and focused private enrollment module if needed; existing history access adapters (`server.ts`, sender/query modules); `tests/tls-cli.test.ts`, new localized tests if warranted.

**Interface:** Keep the public `connect` CLI. `connect --invite --json` existing IDs and restart/start advice remain; report prepared rather than online before health confirms the identity. The internal staged generation carries the exact verified CA, leaf/key, Host/Root IDs, prior local binding evidence and selected Home only. One trusted launch activates; running it twice is idempotent. An incomplete pending record never becomes configuration. Avoid a general host row replace by slug.

- [ ] **Red.** Extend the TLS CLI integration with a reusable used Home (start and fully stop a TLS standalone daemon with `host=desk`; store an exact closed local conversation and attachment; use real invite `--name desk` or different valid slug). Assert successful boot/link, exact old event ID/payload intact via local access, no old history via the network scope, no old event publication as the new Host. Add an active-work case and deterministic credential/activation fault cases; the old Home must still serve safely up to its activation boundary.
- [ ] **Red command.** `./node_modules/.bin/vitest run tests/tls-cli.test.ts --maxWorkers=1 -t 'used Home|join activation'`; current same-name case must fail with unique `host` conflict, not fixture setup.
- [ ] **Green.** Implement prepare/activate/adopt from spec and independent review. Keep checks and selector cold. Use atomic image publication; track only current and pending credential material, with no unbounded historical scan or retention. Resume on the same receipt/key, never revert a renewed leaf. If prior local identity or work/scope cannot be proved, fail without changing effective state; a recovery path must never authorize replacement solely by slug. Do not merge unfinished activation without independent reproduction of privacy, history and activation invariants.
- [ ] **Green command.** Run TLS CLI, host enrollment and relevant authority/history tests with bounded workers. Add tests for verified legacy and ambiguous (refused) recovery; prove both before claiming #519 closed.

## Task 2: Stable persisted credential and usable join/link (#518/#512/#526)

**Files:** `packages/daemon/src/{config.ts,index.ts,server.ts,api/http.ts,tls/bootstrap.ts}`, `packages/cli/src/groups/{names.ts,core.ts,web.ts,config.ts}`, pending helper modules only where rules have multiple callers; `tests/config-{inspection,contract,keys}.test.ts`, `tests/{tls-cli,hub-by-invite,owner-pair,settings-token-join}.test.ts`.

**Interfaces:** A config read is pure and gives a stable absent value; initialization under the config lock guarantees a usable token or structured failure before serving. Preserve saved-file inspection as read-only. CLI `host invite` receives its command entirely from the actual serving Root (existing operator and loopback guards preserved). Extend existing pair grant with the encrypted URL only on explicit remote-link minting, under the same owner/operator authorization. Use daemon-generated real addresses/credentials and safe CLI presentation. Plaintext invites `tls_required`; explicit remote plaintext response distinct from legacy capability/network errors.

- [ ] **Red.** Existing config file without token: read twice without mutating, start and compare daemon effective credential, config inspection and one restart, then join using printed command or browser link. Invalid `token ""` (also whitespace only) fails and leaves the exact bytes unchanged; valid saved token edit reports saved, not applied, while active share commands still work. No promotion or invitation row on plaintext refusal. Known foreign Home, pending config and absent/malformed credential never yield a runnable-looking placeholder. Reproduce direct HTTP no-credential denial.
- [ ] **Red command.** Run config, owner pair, and TLS invite tests using the named new scenarios (`--maxWorkers=1`). Assert expected red reasons.
- [ ] **Green.** Separate credential generation from reading/inspection; use single lock and merge only missing initialized values. Existing value is never regenerated by inspection; missing already-enrolled network token fails safely with next step. Preserve caller credential versus active runtime token; no absent equality at auth gates. Reuse shared Root issuance helper for CLI/Web invite with the existing authorization distinction. Inspect setup before minting, serialize shell arguments safely, and report actual capability rather than guessing version from TLS absence.
- [ ] **Green command.** Run affected config, TLS CLI, settings-token and browser pairing tests; typecheck; inspect diff for secrets (only disposable fixture strings).

## Task 3: Report receipts (#498)

**Files:** `packages/daemon/src/daemon.ts`, `packages/protocol/src/{client,index}.ts`, `packages/cli/src/groups/orders.ts`, `packages/pi-extension/src/cafe.ts`, relevant help/docs; `tests/{report-dedupe,team-sessions,order-result-pending,cli,pi-extension-delegation}.test.ts`.

**Interface:** `ReportReceipt = { threadId: string; orderId: string; eventId: string; reported: boolean; sync: "local" | "pending" }`; `reported` means newly written (existing HTTP semantics), `sync` never means replicated. Both report paths use this receipt. Compatibility fallback for a current-protocol old peer returning `{}` must not fabricate missing proof or turn an old `report_pending` exception into a false exact receipt. No additional per-report sync call.

- [ ] **Red.** Actual standalone Agent and operator/owner receipt (new and duplicate) returns appropriate event ID/flag, with exactly one durable corresponding event. Child offline returns success `sync: "pending"` only where existing sender can send it; reconnect still delivers once. Temporary TLS and older non-matching event origin must not claim pending; text and structured output agree.
- [ ] **Red command.** `./node_modules/.bin/vitest run tests/report-dedupe.test.ts tests/team-sessions.test.ts tests/order-result-pending.test.ts -t 'report|Report' --maxWorkers=1`; verify current standalone failure or missing receipt.
- [ ] **Green.** Reuse route/RPC commit gating and existing duplicate event lookup. Use one projection of the committed event and actual replication eligibility (`expectsRoot()` alone insufficient); update both Pi report paths and CLI. Retain exact authorization and conflict code.
- [ ] **Green command.** Run targeted report, CLI and Pi tests, inspect and commit.

## Task 4: Protect values entering routing and enrollment (#500/#499/#501/#513/#515)

**Files:** `packages/protocol/src/names.ts` (reuse), `packages/daemon/src/{config.ts,net/addresses.ts,tls/trust.ts,tls/certs.ts,server.ts,daemon.ts}`, `packages/cli/src/groups/{core.ts,daemon.ts}`, focused tests in `tests/{config-contract,config-inspection,address,identity,tls-cli,tls-multi-address,tls-trust}.test.ts`.

- [ ] **Red.** `host "bad name"` and a bad route alias, `advertise "bad address"`, `caFingerprint "not a fingerprint"`, malformed Root Host ID and `renew-cert --san "bad name"` do not mutate config or credentials. Test direct edit APIs, recovery from bad configuration with repair hint, valid names/address/SANs including IPv6, and that a CA pin edit never says hot success without application.
- [ ] **Green.** Use single domain-specific parsers, not one loose string rule across all fields. Validate outside side effects; existing repair paths remain field-specific, read-only inspection safe; keep legitimate first-time custom CA destinations. Do not add a silent TLS fallback, replace routing grammar, or rebuild all config adapters.
- [ ] Run targeted tests and both project types where affected; independent review and commits by stage.

## Execution status

- Task 1 is **partial**, not ready to complete: root-cause probe on two isolated TLS Homes saw the new Host ID and restart-required result, then `UNIQUE(host)` on boot. The red/green slice prevents installing a conflicting same-name leaf over a standalone one and preserves the previous Home's config, CA, leaf/key and restart. A prepared redemption can exist, but the active credential was not selected. Existing Homes already damaged by the old path are not automatically recovered. Safe activation, old-history access and crash recovery are still required by the reviewed spec. The test for successful migration in Task 1 above remains unchecked.
- Task 2: four credential/input reds, four invitation reds and one link red observed; all corresponding target checks passed after implementation. Existing CLI pairing and real child TLS enrollment/re-enrollment passed. Reads do not generate a token. Web and CLI invitations are minted using the active Root, not a future config value.
- Task 3: root, standalone, and child-disconnect regressions red then green (80 related cases). Exact event and Order, retry, and local-vs-pending receipts are covered; no new report polling or RPC.
- Task 4: syntax and CA path diagnostics red then green (92 related cases plus 34 custom CA/bootstrap/address checks). This round protects controlled ingress; it does not migrate historical identity or rewrite stored certificates in healthy Homes.
- Independent implementation review: verified and fixed IPv6 SAN matching and unused reissue, malformed credential handling, persisted advertise normalization, actual Root SAN ingress and invitation-name consistency, a non-runnable plaintext Web state, and alias/display-name separation. Added real authenticated TLS disconnected/reconnected report replay and temporary TLS `sync: local`. Updated older fixtures to use valid pins and Host IDs. First full run observed 3,156 passes, 3 skips and 6 failures, including two intermittent passes on isolated retry. Four stable assertion/initialization failures resolved in targeted reruns. Latest post-fix checks: 150 related cases, 100 related cases, reports/TLS 45, join/Web 27, daemon and Web type checks; these suites overlap. No second whole-suite claim.
- Final independent follow-up: added a closed-Home writer lease and keyed read-only SQLite guard, so a same-slug collision still refuses when its old leaf is missing; rejecting malformed new invitation names occurs before issuance. Final TLS CLI/enrollment 19/19; final `npm run test:release` passed with the isolated packed daemon/Web, model-free question and installed readonly Pi/OMP registration.
- Integration follow-up: the maintainer requested a local-only merge of the verified deliverables, with #519 still partial. Moved the old Host identity lookup's path and SQLite connection lifecycle into the CLI without weakening the Store boundary guard. Targeted regressions and typecheck passed, then the full suite passed (3,172 passes, 3 skips, 0 failures). Fast-forward local `main`, preserve the development branch, and leave the remote, real daemon, external ledger, and pending field checks alone.

## Task 5: Verify and integrate

- [ ] Read and independently review the full combined diff. Fix verified findings with red/green probes. Run full suite once via `npm test`, `npm run typecheck`, web check/build as needed, rules-only routing, relevant storage stress/page checks, and packed isolated two-Home acceptance. Rerun failing files only for transient failures, document actual output.
- [ ] Preserve Round 178 with its uncommitted deployment evidence in `docs/handoff/history.md`; update `docs/handoff/handoff.md` §5 and keep the previous plan's deployment check. Include plain-text ledger recommendations and both pending field inputs. Show staged diff before commit. No hard-coded eventual HEAD in handoff.
- [ ] Fast-forward local `main`, push `origin main` only after agreed completed scope and local gates. Read CI when available. Recheck actual service only when safe under the standing deployment instructions; never substitute CI readiness for a deployed runtime. No npm publish. Give the user Chinese summary and a numbered handoff executive summary of at most 10 lines.
