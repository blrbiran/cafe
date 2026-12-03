# OMP deferred-result runtime evidence

Round 60, OMP 19.4.1 binary, Cafe round 59 source. The harness used a scratch Root, scratch profile, a loopback SSE provider with scripted responses, and native OMP RPC and Bash. It made no paid calls or changes to personal settings.

| Observation point | Runtime output |
|---|---|
| Native `bash({ async: true })` returns | `tool_execution_end.result.details.async` includes `state: "running"`, `type: "bash"`, and `jobId` (`bg_1`, `bg_2` in the sample). `toolCallId` is a different identifier. |
| B finishes during Cafe Order C | The original Bash card publishes `tool_execution_update.partialResult.details.async` with `state: "completed"` and `jobId: "bg_2"`. |
| Before the next provider call | The `context` hook already sees the native custom `async-result`, with `details.jobs[]` entries carrying the individual `jobId`, type, status and metadata. `before_provider_request` can see a completion before the asynchronous `message_end` hook. |
| Reverse and batched completion | B completed before A. In a separate run a single `async-result` contained both jobs. Its rendered text was combined, so a job ID alone does not tell the adapter which substring belongs to that job. |
| Session identity | `ctx.sessionManager.getSessionId()` was available on both ends. `session_switch` changed the session ID; a new job in that process got `bg_3`. Fresh processes reused `bg_1`/`bg_2`. A switch with live jobs was not tested. |

A/B were started from two RPC prompts, and C was a real Cafe Order. In the unfiltered trace the provider saw B's output while processing C. The deterministic response reflected it and Cafe recorded that response on C. In another run returning a filtered message array from `context` kept the native completion out of C's provider prompts, while `message_start`/`message_end` still saw the host notifications. `context` also sees prior transcript entries again. A future adapter must separate filtering for the active run from processing or redelivering each completion once. Blanket suppression would hide other OMP work and is not the intended implementation.

In a separate control, A was a real Cafe Order and B arrived after A started a background job. A emitted `agent_end { willContinue: true, awaitingAsyncWork: true }` with `ctx.isIdle() === true`. Cafe correctly waits for a final run boundary today and held B without injecting it. The future defer operation must resolve this paused-run lifecycle explicitly before claiming a worker slot can be released. The probe does not establish that two prior Cafe Orders can defer and finish out of order, that a partial UI update contains durable output, or that an outstanding job survives restart. Task/Eval, failures, and TUI delivery need independent evidence before support is advertised.

**Pi:** Pi 1.7.0 ran in an isolated profile, but its installed distribution did not provide `builtin:background-tasks`, and the exact third-party extension and version from `LONG-DONE` were unavailable locally. Obtain that dependency and repeat the probe with its actual tool result, actual completion hook, and the next Order in flight. Keep Pi correlation and the `LONG-DONE` acceptance open.

**Round 61 follow-up:** [The OMP defer protocol proposal](v4-36-omp-defer-protocol.md) records the real-Order release spike, terminal Bash card evidence and the mixed-batch isolation blocker. The spike used an interim reply as a stand-in for the owner ACK, not a durable defer operation.

**Next specification:** Start with OMP native async Bash, qualify job IDs by the owning runtime session, and specify how to obtain an individual job's result and keep it out of unrelated Orders, including mixed-job notification batches. Design durable declaration, release, completion and cancellation using the acknowledgement rules in [v4-33](v4-33-deferred-results.md). An Order that cannot register a verified correlation remains under the current wait-or-explain rule.
