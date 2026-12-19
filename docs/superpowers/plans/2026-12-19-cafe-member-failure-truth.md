# Plan: member failure truth (spec rev.2, 2026-12-19-cafe-member-failure-truth-design.md)

Each task: test first (red), implement (green), related tests, commit.

1. **Wording of `started` (protocol + Web).** `declineStartedNote` true/false text; `order.declined` schema comment; `engine.ts` doc; Web i18n zh/en `kDecline*`, `nobody*`, `stepDeclined*`. Tests: a protocol unit test for the note; existing Web outcome/i18n tests updated to the new words.
2. **Plugin: precise `false` and the session's words.** `claude-plugin/hooks/register.ts`: `acted` on the current Order, set by a main-loop `tool.call` observer; `/done` sends `started: acted`; on `refusal` with an empty answer, send the refusal explanation. Tests in `claude-plugin/tests/register.test.ts` (run with `npm run test:claude-plugin`).
3. **session-host reason.** `its session stopped with an error; it last showed: <240 chars>` / `(no message; see its terminal)`; fallback `started` ignores text. Test in the session-host suite.
4. **Plugin copy refresh.** `refreshClaudePlugin` in `packages/cli/src/claude-plugin.ts` (keep working argv, content version, per-file atomic replace, remove extras); `writeClaudePlugin` goes through it; `cafe daemon run` calls it after the daemon is up. Tests: new `tests/claude-plugin-refresh.test.ts`.
5. **Real run.** Restart the Root (refreshes this machine's copy); a Claude Code session in tmux started with an invalid `--model`, in a scratch Barista folder on an isolated CAFE_HOME; `cafe ask` it; check the reason and "nothing was done". Clean up the probe.
6. **Gates.** Full suite once (failures + `Unhandled` in the log), typecheck, web check/build, `test:release`, `test:claude-plugin`; merge to main, push, CI.
