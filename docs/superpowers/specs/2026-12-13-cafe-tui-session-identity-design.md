# Team terminal session identity (#341)

An explicitly registered Pi or OMP team TUI should resume its member without repeating launch environment. Unbound sessions should be able to choose their member in the existing terminal. The daemon's roster authentication, member uniqueness and supervisor handover remain authoritative.

## Identity and lifetime

- Use the runtime's persisted session ID and real session file path. Require both and an actual persisted session before using automatic resume. Use a compact private binding under the existing Cafe Home identity directory, scoped to runtime kind, session ID and canonical session file. Session transcripts and working directories by themselves cannot authorize selecting a member. Do not put any credential or proof in a runtime transcript. A new session, fork, imported copy, missing file or inconsistent runtime API uses the current explicit path.
- After successful, explicit TUI registration, persist the canonical roster root, team/channel/member and canonical member working directory for that session. On resume validate against current roster and exact member directory, then use the same identity assembly, existing per-member registration proof and daemon checks used by an explicit launch. A stale binding yields a prompt for selection, never a guessed member. The daemon may refuse a duplicate live member or stale roster. Explicit launch environment remains a supported bootstrap; internal session choice avoids leaking `CAFE_TEAM_MEMBER` to whichever other session opens next.
- `/cafe-team <member>` on an unregistered persistent TUI can select a member whose directory is this session's canonical cwd, register through the same startup function, and save only after daemon success. If the member is for another directory or the session cannot persist a binding, keep the existing launch hint. An already registered session keeps its member until a new session is selected. Headless, ordinary Customer and ordinary Barista startup stay unchanged.
- Probe the exact installed runtimes outside both the production Home and project runtime settings. Compare the startup and real existing-session ID/file, then inspect a fork or relocated copy. The feature design may be implemented only for reliable identity APIs. Source declarations alone do not establish that these exact releases preserve identity. Cover legacy unbound, actual explicit start and resume, wrong cwd, duplicate live TUI, fork or copy, and registration proof continuity.

## Independent review gates

Consume explicit launch environment only for the initial TUI session, including across extension reload, and never mutate process environment from `/cafe-team`. Session switch or exit invalidates pending connections and reconnect timers before any later session selects identity. A new Pi session can expose a prospective filename before it writes any messages; defer saving the binding until the same session actually persists a file. A replacement in place with an identical session ID is outside path-and-ID discrimination and needs an additional verified file-instance check before claiming support.

Automatic resume must verify the daemon's immutable Host identity before registration. Scope proof reuse to the canonical roster/member/current Host and preserve matching legacy proofs; a failed, duplicate or foreign-Host automatic attempt must not clear a proof, rotate it, register a fresh ID or retry until another member disconnects. Current `CafeClient` behavior allows several of those fallbacks, so the launch hint remains the safe path until these changes and exact runtime lifecycle evidence are available.

## Installed runtime observations

On Darwin, Pi 1.7.0 and OMP 19.4.1 both returned an ID and prospective file at startup. A custom entry alone did not flush the file; a completed loopback turn did, and reopening via the actual CLI in RPC and PTY/TUI preserved the ID and path. Pi labelled the CLI reopen `startup` and OMP supplied no reason, so the event reason is not the identity. Both forks made new IDs and paths but copied the custom entry. `--no-session` had no file. The run used unrelated scratch profiles and no paid model. It did not register a Cafe roster member or demonstrate proof continuity, concurrency refusal, or safe runtime switching; these remain implementation gates.

## Alternatives

Directory-to-member inference is ambiguous for a shared directory. Using transcript custom entries as the sole binding lets a copied or imported transcript claim another member. Store only the minimal lookup in Cafe's private state and keep the existing proof and queue as the registration authority; there is no new protocol, model context or roster knob.
