# Plan: one agent per `.cafe`; a final reply is the result (#469, #348)

Spec: `docs/superpowers/specs/2026-12-20-cafe-one-agent-per-cafe-design.md` (rev.2). Branch `round-168`.
Each task starts with a test that fails on the old code.

1. Tests first: `tests/one-agent-per-cafe.test.ts` (one worker per `.cafe`, stop from the tree, a
   subdirectory with its own `.cafe` stays separate, resume where it last ran in both directions, an option
   starts where asked read-only, a vanished / re-owned remembered dir is refused); two `#348` tests in
   `tests/pi-extension-delegation.test.ts`.
2. Supervisor: `Worker.cafe` recorded at start; `workerKey()`; `agentKey(dir)`; `start()` refuses a live
   worker with the same key (names a joined Codex session); `stop()` by key or exact dir; `stoppedAgents()`
   and `codexSession()` compare the recorded key.
3. `resumeOptions()` returns `dir: last.dir` in the no-option case; server refuses a gone / re-owned dir and
   starts in `runDir`.
4. CLI: `resumeCommand()` + `cafeOf()` in `start-next.ts`, used by `startAgentNext()` and `barista list`;
   `barista stop` reports zero; `barista start` waits for and reports the dir the daemon returned;
   `--dir` help text.
5. Web: SettingsDrawer always sends `agent`.
6. pi: drop the report after a person-asked final; unconfirmed-final message no longer asks for a report;
   update the existing final-result test.
7. Guides (`agents.md`, `agents_zh.md`).
8. Gates: related tests → typecheck → full regression → independent branch review → `gate:release` →
   packed-tarball walkthrough (paid Codex runs allowed) → merge, push, CI, daemon restart, handoff.
