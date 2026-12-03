# v4-34 Terminal cancellation recovery

Round 60 design for #293, revised after independent review. A cancellation closes the request immediately. When the host can confirm that the same terminal session returned to idle, the cancellation receipt also tells the requester. A cancelled dialog that requires a person should not silently hold more work.

## Cancellation receipt

Keep the existing exact-Order authorization, journal, close and cascade operations together before any asynchronous wait. Keep `waiting` as the initial observation. For the exact OMP built-in `ask` only, use a short, shared 1.5-second observation window when the agent was busy on this daemon and connected at cancellation. Return `recovered` addresses if the same registered connection reports `idle` without a prompt. Exclude disconnection, removal, replacement sessions, and a dialog clearing while the session reports `busy`. The daemon clears active-order pointers during cancellation; those are not evidence of recovery. End promptly if the session disconnects. For a remote agent, a timed-out observation, or an older daemon, keep the existing honest waiting message. A later Order's reply remains the end-to-end acceptance of readiness.

Expose one optional `CancelResult.recovered` array to CLI, MCP and Web. `recovered` addresses supersede their initial waiting messages in the receipt. Web feedback belongs to the cancelled Order in the current conversation, has bilingual copy, and otherwise continues to show live waiting records. A receipt is a snapshot; it does not imply the member is still idle later. Preserve existing HTTP and RPC error behavior by awaiting the result at the existing boundaries. The Web uses the existing conversation status line.

## New work behind a cancelled manual prompt

The runtime already attempts to abort a seen Order, including an OMP run whose host reports idle while a dialog holds it. Keep that guard. Pi exposes cancellation signals for cooperating tools, but a third-party `custom` prompt's close callback is not exposed to Cafe. The extension's own Order binding plus its cancellation record are sufficient to know that an exact manual dialog should not hold another Order. On cancellation, immediately release currently queued work and decline it as operationally unavailable before it starts. Until that prompt closes, decline further arrivals before acknowledgement and without keeping a heartbeat. The daemon's ordinary unicast fallback can proceed where one exists. For unrelated dialogs or an active Order that is merely waiting for input, retain the existing bounded queue. After dismissal the member takes new work. Avoid forcing keystrokes or restarting a person's terminal.

## Acceptance

- In isolated real OMP, cancel while the built-in `ask` is open, leave the keyboard alone, and receive a reply to the next Order. A scripted test also separates tool end from runtime end, checks that an offline or replaced connection gives no positive receipt, and checks HTTP and RPC responses.
- In isolated Pi with a manual custom dialog, cancel the exact Order and verify immediate `unavailable`/`started: false` for a queued Order and a subsequent arrival. Cancelling a merely queued Order leaves the original dialog and its queue policy alone. Dismiss the prompt and receive a reply from the same member. Preserve behavior for unbound and unrelated dialogs.
- An acknowledgement that a run can take new work requires an observed idle session; fixtures reporting `busy` after clearing the prompt must not produce it. Do not delay cancellation for Pi or for a remote agent that this daemon cannot observe directly.

## Related work

[v4-35](v4-35-observer-evidence.md) owns #300/#289 and keeps the existing preview budget. [v4-33](v4-33-deferred-results.md) owns #304. Collect event evidence in isolated tooling before adding any runtime adapter or persistent state. No new production capture hook or broader late-result hint belongs in this change.
