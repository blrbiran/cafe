# Read-only runtime probe

> Replaced in Round 187 by `2026-12-24-cafe-read-only-enforced-in-worker-design.md`.

## Problem

Every production read-only Pi/OMP managed worker is refused. `Supervisor` is built
without a `probeScript` (`packages/daemon/src/index.ts`), so `probeReadonlyRuntime`
returns `supported: false` before it ever launches a runtime
(`supervisor.ts:239`). The only probe script (`scripts/readonly-runtime-probe.mjs`)
speaks a fictional protocol: it sends `{"id":N}` and expects a `tools` array that
neither runtime emits. The release build does not ship the script. An unknown
binary (`CAFE_PI_BIN`, `bin: "pi-custom"`) bypasses the probe entirely and starts
with the default write-capable tool set.

This design supersedes the "reject an actual fake write call" acceptance in the
2026-11-27 worker-permissions design. The Pi/OMP RPC dispatcher has no command
that invokes a tool directly, so that criterion cannot be exercised. The
model-facing contract is the active tool set plus the registered tool set.

## Intended behavior

- **One runtime description, one source of truth.** A version table defines each
  supported runtime (`pi 1.6.x`, `omp 19.0.x`), its read-only allowlist and its
  expected version spelling. `readonlyToolArgs`, the probe's expected set and the
  cache digest are all derived from that table. An unknown runtime or version is
  `unsupported_runtime`; it never falls back to the default tool set.
- **Probe mode in the extension.** A worker enters probe mode only with both
  `CAFE_PROBE=1` and `CAFE_PROBE_OUT=<path>`. As the first action of
  `session_start`, before identity loading or daemon startup, the extension writes
  one atomic `0600` JSON document:
  `{ "protocol": 1, "agent": "pi"|"omp", "tools": [...], "all": [...] }`.
  It starts no client, daemon, spawn, fetch or model turn. Missing or throwing
  `getActiveTools`/`getAllTools` fails the probe, never passes a partial list.
- **The probe receives the real worker argv.** `Supervisor` builds the runtime
  argv once and passes the exact post-binary arguments to the probe, including
  `spec.args`. The probe never appends its own tool flags, so it cannot pass
  while the real worker starts with different tools. A hash of the argv is part
  of the cache key. A read-only worker whose `spec.args` would change the tool
  surface (for example `--tools bash,write`) is probed with those arguments and
  therefore fails.
- **Every non-native read-only worker is probed.** A worker with a `bin` or
  `agent` that does not resolve to a supported Pi/OMP runtime is
  `unsupported_runtime`, not a default-tool launch. Native Codex/Claude workers
  keep their existing bridge-level read-only flag and are out of this gate.
- **Sanitized environment.** Both `--version` and the probe run with a minimal
  environment: no `CAFE_TOKEN`, `CAFE_DAEMON`, `CAFE_HOME`, `CAFE_TEAM_*`,
  `CAFE_AGENT_RESUME_FILE`, `NODE_OPTIONS` or inherited `NODE_*` injection;
  `HOME` and every `XDG_*` directory point into a fresh `0700` temp directory;
  `PI_OFFLINE=1`. MCP servers cannot be reached from an isolated home, and the
  probe additionally asserts that no `mcp__*` tool is registered.
- **Process-group discipline.** The script starts the runtime `detached`, uses an
  internal deadline shorter than the supervisor's `spawnSync` timeout, and kills
  the whole group (`-pid` SIGTERM then SIGKILL) on every path. A forked
  grandchild must not survive. Runtime stdout is capped; the probe file is read
  with a size cap and schema-checked.
- **Stable failure codes.** `ProbeResult` and `WorkerInfo` carry `code`:
  `not_found`, `extension_not_found`, `unsupported_runtime`,
  `probe_protocol_error`, `probe_timeout`, `tool_leak`, `probe_unavailable`.
  The supervisor logs the code and reason, and `/api/baristas`/`cafe team status`
  expose it next to `lastError`. A changed binary between probe and launch
  discards the result (`probe_protocol_error`).
- **Cache only when it is sound.** A cached success is reused only when the probe
  protocol, expected-set digest, argv hash, probe-script hash, binary hash and
  extension hash all match. A missing field or an unreadable cache file is a
  miss, never a failure. Source-tree `.ts` extensions are not cached because
  their transitive imports are not in the hash; release `.js` bundles are.
- **Production wiring and packaging.** `defaultProbeScript()` resolves the
  packaged `dist/readonly-runtime-probe.mjs` first and the repository
  `scripts/readonly-runtime-probe.mjs` for source runs; both missing returns
  `undefined` and keeps the existing fail-closed message. `runDaemon` passes it
  to `Supervisor`. `build-release.mjs` ships the script and `test-release.mjs`
  asserts it exists, imports only Node builtins and runs a scratch no-model
  smoke.
- **No weakening.** Write access, TUI permissions and the read-only allowlist are
  unchanged. Write-enabled workers still launch with the default tool set and are
  not probed. A failed probe still blocks the launch. No plaintext or certificate
  fallback is involved.

## Approaches

- **Chosen:** the extension reports its active and registered tools; the probe
  asserts them against the version table and the real worker argv. This is the
  exact contract the model sees and works for both runtimes without a model call
  or network.
- Rejected: a scripted model turn that asks for a write. It costs a model call,
  needs network, and still does not prove the dispatcher's tool admission.
- Rejected: parsing `--help` or a configured command list. It does not prove
  which tools are declared or registered.
- Rejected: caching on file hashes alone. Allowlist, argv and script changes must
  invalidate the cache.

## Review decisions

- The fake-write-call acceptance is retired; the handoff and ledger #221 retest
  text must say "active and registered tool sets equal the allowlist".
- OMP 19.0.1 previously exposed unexpected write tools with the old flags. The
  probe decides: it may report `tool_leak` and stay unsupported. Only a real pass
  enables OMP; the design does not assume it.
- Probe mode is opt-in by two variables and is stripped from every worker
  environment, so a daemon environment cannot silently turn a production worker
  into a probe.
- `compatibleRuntime` and the probe share one sanitized environment; the version
  check must not leak the daemon token to an unverified binary.
- A transient `probe_timeout` is not retried automatically in this checkpoint;
  the next `team start`/`team sync` retries. This is documented, not silent.
- `spawnSync` keeps the implementation simple; its event-loop pause is bounded
  by the probe deadline and recorded as a known cost.

## Acceptance

- Extension writer: fake `pi` API; probe mode writes an atomic `0600` file with
  the active and registered sets; cwd without `.cafe` still writes; missing or
  throwing introspection yields no success file; `CAFE_PROBE_OUT` alone does not
  enter probe mode.
- Probe script: compliant fixture runtime passes; a runtime exposing `bash` or
  `mcp__*` yields `tool_leak`; wrong version yields `unsupported_runtime`
  without starting; missing extension yields `extension_not_found`; never-writing
  and unresponsive fixtures yield `probe_timeout`; malformed/oversized/protocol
  mismatch yields `probe_protocol_error`; a forked grandchild is gone after
  success, failure and timeout; stdout flooding stays bounded.
- Supervisor: `runDaemon` passes the default script; packaged path wins over the
  source path; both missing keeps the fail-closed message. A failed probe sets
  `failed`, `lastError` and `probeCode`, logs once, and never spawns. A
  read-only worker with tool-changing `spec.args` fails. An unknown binary is
  refused. A write-enabled worker still starts.
- Cache: protocol/expected/argv/script/binary/extension changes all miss; a
  corrupted cache file is treated as empty; source `.ts` extensions are not
  cached.
- Packaging: `npm run test:release` fails when the probe script is absent and
  passes a scratch no-model smoke. Real Pi 1.6.0 and OMP 19.0.1 probes run
  locally without a model; a runtime that is absent or leaks tools is reported,
  not assumed.
- Isolated suite, core/Web typecheck and the existing worker permission tests
  stay green. Real model runs and second-Host acceptance remain separate.
