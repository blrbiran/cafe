# Stop a queued daemon start

Round 175 · follow-up to #493. A disposable launchd job paused immediately before its `daemon run` command. `cafe daemon stop` for that Home correctly found no listener and wrote `daemon.stopped`. When the already queued job was released, it started serving and removed the marker. The existing native test only stops an already healthy daemon.

## Approaches

- Cancel only the manager's current queued job. Different per manager, requires reliable job observation before every stop, and misses another automatic starter or a previously spawned child. Not the primary guarantee.
- **A Home's persistent operator-stop marker is start admission.** Reuse the existing file and startup path; make the marker authoritative for unattended execution. An intentional start can clear it; merely launching a process cannot. No new service definitions or process-killing ambiguity.
- Persist a richer intent/epoch state machine. Not needed if ordering and rechecks on existing startup boundaries close the races; prefer that simpler rule.

## Behavior and ordering

`daemon stop` is a request to keep this Home stopped, even if idle or starting. It must not signal an unconfirmed or foreign process. The marker fences future startup; a verified running process is still shut down through the existing guarded receipt and writer-lease wait. For a startup in progress, either observe it safely stop or report a pending/unconfirmed result; never claim an unconfirmed daemon has exited. Do not auto-undo a new stop if another process is in flight.

`daemon run` is the existing foreground service-manager command. It must observe the marker before recording install state, opening the business database or serving, including after taking the writer lock, and not remove it. A marker introduced during startup is checked before reporting readiness/starting workers, and causes a clean stop. For unattended native launches, a denied start is a successful process exit so `Restart=on-failure` / `KeepAlive SuccessfulExit=false` don't create a retry loop. Startup failure without a stop remains a failure. A user can run `daemon start` or `daemon restart` to resume. Existing launchd and systemd definitions use `daemon run`; do not rewrite their definitions. Handle intentional service install without relying on `daemon run` to clear a stop. Never clear another writer's newer stop marker. Serialize authorizing start against stop under the existing Home lifecycle coordination; update/follow handover never revokes a person's stop. If a job runs an older installed binary, state the compatibility/verification boundary rather than pretending the marker is enforced by that binary.

## Independent review decisions

Record stop under the Home maintenance lock before sampling a possibly still-starting instance. A Home with no config, lease/PID or installed startup evidence remains uninitialized. Wait only when there is evidence of a startup transition; on a timeout say the stop is recorded but unconfirmed. If a known foreign instance answers, never contact its shutdown endpoint. Check marker at writer admission and at startup's asynchronous boundaries, including after publishing endpoint readiness; pair that check with the stop-side loop so the final check cannot leave an undetected ready process. An admitted process can already have opened local resources when stop arrives, but must shut them down before reporting stopped.

Explicit launch intent may clear the marker under the Home lock after local validation, as part of a start/restart or an install actually starting the job. Automatic retries/updates and unqualified foreground `daemon run` never clear it. Trial stopped by the marker is classified using the existing `stopped` phase, not a failed hold. This promise requires the binary actually selected by the job to implement the marker rule; mixed old/new service definitions or staged binaries need release verification.

## Implementation review

Service install establishes its Home before it dispatches a new job. Stop also checks owned job evidence for an otherwise uninitialized Home. A failed asynchronous trial startup is classified as stopped if the stop marker arrived during that operation. Explicit lifecycle commands still authorize a start under the Home lock; automatic protocol repair and update wait recovery cannot clear the marker. An isolated native launchd run and a child-process regression cover the queued invocation. Native matrix CI independently checks the job definition and that a refused invocation is not retried.

## Acceptance

Test a stopped isolated Home with no process then run the same command a native manager runs: no listener/worker/writer, no automatic restart loop and no marker deletion. Test a stop during the pause between process launch and readiness, explicit start and restart after stop, and a healthy shutdown. Keep separate writer-proof tests for foreign Homes. Confirm the same sequence in an isolated native job or CI, keeping the actual job unchanged. Uninstall and other service registration semantics outside the above are unchanged.
