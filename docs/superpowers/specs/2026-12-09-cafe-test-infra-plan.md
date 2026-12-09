# cafe test infrastructure: tiered runs, deterministic gates, low resource use (Round 101, #319)

Status: agreed with the user in Round 101. It lands after v16 stage 1 merges, because items T2–T5 touch
`tests/helpers.ts`, `tests/harness/*` and `scripts/test.mjs`, and stage 1 changes those same files.

## 0. Why

In Round 100–101 most of the wall time and CPU went to running tests again, not to running new tests:

- The full suite (336 files, about 190 s) ran 3 times in one round. Only the run before the merge to
  `main` was needed. The other runs only confirmed that a failure was intermittent, or re-checked after
  doc-only or test-only changes.
- The write-page gate (`perf-p99 --pages`, 480 Orders) varies about ±2.6% for the same code.
  - Group commit merges more or fewer events into one COMMIT depending on load.
  - So every comparison took around ten interleaved live runs, tens of minutes and a lot of CPU.
  - A person still had to judge whether a difference was noise or a regression.
- Cross-Host tests run on a 300 ms ack lease (`FAST.ackTimeoutMs`). Most of them are not testing lease
  expiry, but they fail whenever the shared machine is busy (load 20–100 from other sessions). Each such
  failure cost a rerun, a baseline comparison and an investigation.
- Heavy jobs overlapped: a multi-Host stress run and a page measurement ran at the same time. Both
  results were distorted, and both had to be redone.
- The multi-Host stress rule "run only when load < 40" makes someone wait and watch the load.

Priorities, as always: performance > least tech debt > better algorithm > maintainability > less code.
Two more aims come from the user: overall optimum, and no human intervention. Resource use on the shared
machine counts as a cost.

## 1. Tiers: what runs when

| Tier | When | What | Who |
| --- | --- | --- | --- |
| 1 | During development, after each change | `npm run test:changed`: only the test files related to the diff, found through the import graph (`vitest related` on `git diff --name-only <base>`) | every agent, and me |
| 2 | Once per round, before merging into `main` | the full suite, once | only the integrator; subagents never run the full suite |
| 3 | When the diff touches replication or storage (`packages/daemon/src/{replication,store,peer,…}`, `packages/protocol/src/peer.ts`) | the multi-Host stress run (T5) and the deterministic page gate (T1), chosen by the script from the diff paths | the integrator |
| 4 | Before a release | everything: full suite, stress, page gate, `routing:eval`, `authority-drill`, `test:release` | the integrator |

A doc-only or spec-only change needs no test run. A test-only change runs Tier 1 for the files it changes.

## 2. Items

### T1. Deterministic page measurement (in progress in Round 101)

- `perf-p99` gets a deterministic mode:
  - the Order script, ids and clock are fixed;
  - the harness decides when a group commits, so load does not.
- One run in a single process gives pages per event and pages per COMMIT, the same for the same code
  every time (within ±0.2%), plus the existing per-statement and per-index breakdown. The workload is
  the smallest one that still gives a stable per-event number.
- A compare command runs build A and build B once each and reports the difference, with a
  `--max-increase=<pct>` exit code. Gates use only this mode.
- Live runs stay, for latency only.

### T2. Generous timing by default; short timers only where a test checks them

- Defaults over knobs: `FAST.ackTimeoutMs` and the other lease and deadline defaults in
  `tests/helpers.ts` become generous (seconds, not 300 ms).
- A test that checks expiry (ack timeout, lease loss, heartbeat miss, deadline) sets its short value
  explicitly in its own timing.
- Audit:
  - find the tests that rely on the short default without saying so (they will fail or hang once the
    default grows);
  - give them explicit short values;
  - remove the per-file overrides added as patches, such as the reply-attachment test's
    `ackTimeoutMs: 8000`.
- `CAFE_TEST_TIME_SCALE` stays as a whole-run multiplier for unusually slow boxes, but no flake should
  need it.

### T3. Heavy jobs run one at a time

- The full suite, the stress run and the page gate take one advisory lock file under the user's temp
  directory, holding the PID and start time. A second heavy job waits; it does not run in parallel.
- A stale lock whose PID is gone is taken over.
- Light Tier-1 runs do not take the lock.

### T4. Worker count follows the machine

- `scripts/test.mjs` sets vitest `maxWorkers` from the core count and the current 1-minute load average:
  - fewer workers when the shared machine is busy;
  - at least 2, and never more than the configured ceiling.
- The chosen number is printed, so a result can be read with its conditions.

### T5. Intermittent failures are handled by the runner, not by people

- After a Tier-2 or Tier-4 run, `scripts/test.mjs` reruns only the failing files, alone, up to 2 times.
  - A file that then passes is reported as intermittent and appended to `tests/.flaky.jsonl`: test name,
    date, load, error first line.
  - A file that fails again is a real failure.
- The whole suite is never rerun to confirm a flake.
- When a test appears in the flaky record repeatedly, that is the signal to fix it. Round 101's two
  attachment issues were found this way: one product race and one test-timing issue.

### T6. Multi-Host stress is a script that compares against the base

- `scripts/stress-hosts.mjs`:
  - runs the replication and multi-Host test set on the branch and on the merge base, interleaved, one
    process each, under the T3 lock;
  - reports only the failures the branch has and the base does not.
- No load threshold: a busy machine affects both sides equally, so the comparison still holds.
- It replaces the hand-written "7 files × 4 parallel × 3 rounds" loop, and is much lighter.

## 3. Order and acceptance

1. T1 (independent of stage 1; in progress).
2. After stage 1 merges: T2, then T4 + T5 (both in `scripts/test.mjs`), then T3, then T6.
3. Acceptance:
   - Tier 2 runs the full suite exactly once per round;
   - the page gate decides in one deterministic run per side;
   - a busy machine (load ≥ 40) causes no extra failures in the cross-Host tests after T2;
   - the handoff records the tiers as the standing rule for later rounds.
