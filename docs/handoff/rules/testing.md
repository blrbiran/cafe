# Tests, release checks and docs

Part of the [handoff](../handoff.md). Read this before changing this area.

## Decisions you must not silently undo

- **The test suite isolates itself and runs in two groups (round 44, #265).** `vitest.config.ts` (not only `scripts/test.mjs`) sets a scratch `CAFE_HOME`, `CAFE_DAEMON=127.0.0.1:1` and drops `CAFE_TOKEN`; the "in-process" project runs at 50% of cores, then the "process" project (files that spawn the CLI/pi/TLS tools, listed in `PROCESS_TESTS`) at 4 workers. A new test that spawns a process goes in that list. Real pi/omp cases (`readonly-runtime`) run only with `CAFE_TEST_REAL_RUNTIMES=1` (test:release). Fix a flaky test by removing its race, never by shortening a production default.
- **A real-runtime release check never passes by not running (round 45, #273).** `test:release` fails unless all three real cases ran (`readonly-runtime`, `self-reload-runtime`) (opt-out `CAFE_RELEASE_SKIP_RUNTIMES=1`, printed). The real-pi case takes node_modules out of PATH instead of skipping launcher scripts.
- **Tests assert by cause, not by wall-clock upper bounds (round 50, #265).** Prove "closed by the reply/grace/cap" with a reason, a state or a gated target; a lower bound (`>=`) is fine. A test file that spawns a process goes in `PROCESS_TESTS`. No load-based worker cap (owner, r50).
- **A real runtime in a test gets a cold-start budget (round 54, #295).** The test home is always a cold profile (omp 19.4 once took ~12 s). Local CLI health check budget is 2 s (`LOCAL_HEALTH_TIMEOUT_MS`).
- **Docs on `main` describe `main` (Round 166).** README, the network guide and `docs/index.html` install `@blrbiran/cafe` without a version; the packed README links to its own `v<version>` tag (`build-release.mjs`). A round that changes what people see ends with a release, so docs never describe two versions. Release notes live in `docs/releases/v<version>.md` (for `gh release create --notes-file`).

- **The page is checked against a real daemon (Round 199).** `npm run check:web` (`scripts/check-web.ts`) starts a daemon in a scratch Home and walks the built page in headless Chromium. Component tests fake the daemon, so a fault between the two shows only here. Add a step for a journey that crosses both, not for what a component test can see; each step opens a fresh page.
- **A flaky record says where (Round 199).** `tests/.flaky.jsonl` has `at` (file and line of the failure). Read it before guessing.

## Traps already found

- **Round 166.** Every scratch `cafe` command needs its own `CAFE_HOME` (and a port off 4777/4778): one command without it reached the real Root and left a failed Thread there (deleted with `cafe delete`). Running `omp` once creates `~/.omp/natives`, so `~/.omp` existing proves nothing about omp use; `~/.omp/agent` does. Walk through releases with the packed tarball in a scratch prefix (`npm run release:pack`, `npm i -g --prefix`), not the linked checkout: the tarball is what people install.
- **Round 164.** `rm` is aliased to `rm -i` in this shell like `cp` (a heredoc-fed command blocks on the prompt): use `/bin/rm -f`. System `python3` is 3.9: a script whose single line is very long with Chinese text fails with "Non-UTF-8 code starting with '\\xef'" (tokenizer bug); run it as `python3 -c "exec(open(F, encoding='utf-8').read())"`. In a native check, a server inside the same Node process cannot answer while the CLI runs under `spawnSync`: start blockers as child processes.
- **Agent-host markers in tests (Round 160).** The CLI reads `CODEX_THREAD_ID` / `CLAUDECODE` (`caller.ts`). A test run from inside Codex or Claude Code would otherwise get agent defaults (origin agent, 100 s wait). `vitest.config.ts` deletes both, so caller tests must set them explicitly.
- **A helper inserted above a function steals its doc comment (Round 160, twice).** `doc-comment-hygiene` fails on two stacked `/** */` blocks. Put a new helper after the existing function's comment+body, or merge the comments.
- **`spawnSync` against an in-process test daemon starves it (Round 160).** The daemon shares the test's event loop, so the CLI times out ("not reachable"). Use async `spawn` when the daemon comes from `startDaemon()`.
- **Unhandled errors fail the suite outside the "real failures" list (Round 158).** `npm test` can print `real failures: 2` and still have Vitest "unhandled errors" (for example a store function reading `location` in a Node-environment test). The exit code and CI fail on them. Before merging, grep the full log for `Unhandled` too, not only the summary.
- **Test helpers**: `startDaemon` sets `advertise: 127.0.0.1` unless the config overrides it (`advertise: undefined`); Node's `fetch` silently drops a hand-set `Host` header — use `node:http` for Host tests. Made-up IPs in tests come from 192.0.2.0/24 (a real VPN address broke a tester's run).
- **`npx tsc` is rewritten by the user's rtk hook** to an old global tsc. Use `npm run typecheck` or `node_modules/.bin/tsc`.
- `rm` and `cp` are aliased to interactive and hang or silently skip; use `/bin/rm -f`, `/bin/cp -f` for files you created.
- **Node 22's built-in WebSocket fires only `error` (no `close`) when a connection attempt fails**, and leaves no handle: a reconnect loop driven by `close` stops after one failure and a process with nothing else alive exits with code 0 (`cafe serve` did). `CafeClient` now handles `error` and `close` once each. The daemon uses the `ws` package, which always emits `close`.
- The shell's PATH contains per-terminal shims (`~/.cmuxterm/cmux-cli-shims/<id>/pi`); never bake those into a service file (`servicePath()` filters them).
- `scripts/test-release.mjs` waits for the daemon to exit before deleting its temp dir; deleting earlier fails with ENOTEMPTY (headless workers still write logs).
- User rules: never delete or overwrite user data without asking, show the diff/stat before committing, never force-push. Use a scratch `CAFE_HOME`.
- pnpm is not installed (npm workspaces). Never run two `npm install` at once (ENOTEMPTY).
- zsh does not word-split `$VAR` commands: wrap smoke tests in `bash -c` with `cafe(){ node packages/cli/bin/cafe.js "$@"; }`.
- `node:sqlite` prints an ExperimentalWarning; `bin/cafe.js` filters it.
- `erasableSyntaxOnly` is on: no TS parameter properties or enums.
- Test daemons must not advertise on the real LAN: keep `CAFE_DISCOVERY=0` in vitest config.
- In test Barista handlers, catch rejections (`h.ack().catch(()=>{})`, wrap async handlers): closing a client rejects pending requests and vitest reports an unhandled error even when all tests pass.
- `.gitignore` contains `.cafe`; the repo-root `.cafe` is tracked anyway.
- Test a real Codex for free: `codex -c model_provider=… -c model_providers.mock_provider.base_url=http://127.0.0.1:<port>/v1 … app-server` with an isolated `CODEX_HOME` and the mock from ccloop `reference/oh-my-openagent/.agents/skills/codex-qa/scripts/lib/mock-model.mjs`; shasum `~/.codex/config.toml` before and after.
- Every Bridge prompt contains the `CAFE_DECLINE:` instruction: test fakes must look at the question line, not the whole prompt.
- Test Baristas that take longer than ~200 ms need `keepAlive(h, 50)` (FAST timing in `tests/helpers.ts` marks them lost).
- macOS has no `timeout` command.
- **Two `claude` binaries**: `/opt/homebrew/bin/claude` is an old 2.0.19 (no `plugin test`); the nvm one (`~/.nvm/versions/node/v22.23.4/bin/claude`, 2.1.328) is the real one. Use its absolute path in scripts when a command says `unknown command`.
- Tests that share JSON state files with a fake process must write atomically (temp file + rename), or the fake reads half a file and dies.
- `tests/helpers.untilClosed` now waits 12 s (was 5 s): a full parallel run can start fake Codex/Claude slowly. Five consecutive `npm test` runs were green after the change.
- `npm run routing:eval` is free without flags. `--model` calls the real model per case per repeat and costs money; never put it in `npm test`.
- npm publish to a scoped package returns **E404** when unauthenticated (not E401); `npm whoami` first. A successful publish may return 202 "being processed" and take a few minutes to appear in `npm view`.
- Artifacts are unavailable when the session authenticates with `ANTHROPIC_AUTH_TOKEN`: every Artifact call is refused. UI prototypes need a claude.ai login; otherwise write a local HTML file.
- Tests that spawn a CLI with `spawnSync` while the daemon lives in the vitest process deadlock: the parent's event loop is blocked, so the daemon cannot answer. Use async `spawn` (see `tests/doctor.test.ts`).
- `config.yml` is YAML (not JSON): tests must use `yaml.parse`, not `JSON.parse`.
- Commander falls back to top-level help with exit 0 for an unknown command; `main.ts` checks the first positional itself before parsing.
- `CafeClient.recentEvents()` keeps the last 500 events (it is not filtered by thread). `untilClosed` seeds from the latest `order.created` so follow-ups do not resolve on the previous turn's `order.closed`.
- Reference repos: `sourceget find pi codex oh-my-pi`; oh-my-pi at `/Users/biran/code/skills/agent/oh-my-pi`; Orca web at `/Users/biran/code/skills/orca/Orca/web`; ccloop at `/Users/biran/code/skills/orca/ccloop`; `sourceget find openclaw hermes-agent` for #28. Research them with subagents.
- **`CAFE_HEARTBEAT_INTERVAL_MS` is the test hook for #6**: `keepAlive()` reads it; `vitest.config.ts` sets 200 ms so a Bridge survives the FAST 600 ms lease. Production keeps 30 s. Do not set it outside tests.
- `tests/supervisor.test.ts` flaked once during a full parallel run on 2026-11-21 (passed in isolation and on rerun). Watch it if it recurs; not confirmed as a product regression.
- **playwright-cli `goto` to the same URL with a new hash does not reload** the page: after a rebuild, `reload` before taking screenshots.
- **A git worktree must get its own `node_modules` (Round 170).** Never symlink it to the main checkout's: `rm` is aliased to `rm -i`, so a scripted `rm` of the link silently does nothing, and `npm ci` in the worktree then empties the main checkout's `node_modules` through the link. Run `npm ci` in a fresh worktree directly.
- **`release/` in `.gitignore` hid `packages/daemon/src/release/` (Round 172).** New files there were silently left out of two commits; the pattern is now `/release/` (the build output only). After adding files under a new directory, check `git status --short` for `??` before committing.
- **`rm` in this shell prompts (`rm -i` alias) and hangs a non-interactive command (Round 172).** Use `git rm` for tracked files, `rm -f`, or Python's `os.remove`.
- **A check script must listen for a child's `exit` before anything can let it exit (Round 172).** `await new Promise((r) => child.once("exit", r))` registered after the child already exited leaves nothing pending: node exits 0 without running `finally`, leaving scratch daemons behind. Create the promise at spawn time.
- **Scripted edits: assert each replacement is unique (Round 171).** Python `str.replace` replaces every occurrence; an `old` block that also appeared in `extension uninstall` was silently edited too. Check `s.count(old) == 1` before replacing.
- **A wait must name the event it waits for (Round 182).** `findByRole("status")` after a second action returns the first action's line; wait for the second request. A time limit in a test must not be shorter than the product's own limit for the same step.
- **`gh run watch` stops when a GitHub connection drops**; poll `gh run view <id> --json status` in a loop that ignores errors.
- **Release rarely, and only when the owner raises it (Round 186).** A round ends at merge, push and green CI. Do not bump the version, tag or propose a release; add user-visible changes to `docs/releases/next.md`.
- **Publishing is a workflow, not a command (Round 183).** `release.yml` publishes a `v*` tag after CI and `gate:release`, once a maintainer approves the `npm` environment; it refuses when that environment has no reviewer. Run it by hand for a rehearsal. The Pi and OMP versions CI uses are in `.github/actions/agent-runtimes` only.
- **Pre-check the ledger before asking for a retest (Round 183).** Running each open issue's own reproduction plus two or three neighbouring inputs against `main` found over a dozen gaps that the fixes' own tests had missed.
- **A test port that is closed first and bound later comes from `tests/harness/ports.ts` (Round 187).** `listen(0)` and close hands the port back to the OS, which gives it to a test running beside it (`port … is already in use`). `freePort()` stays below the OS's own range.
- **Only one Web build per checkout at a time (Round 199).** `test:release` and `check-machines.ts` both build it; side by side, one stops at Vite's "another build process" lock. Run them one after the other.
