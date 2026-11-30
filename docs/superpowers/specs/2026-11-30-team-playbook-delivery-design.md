# Team playbook delivery

- Date: 2026-11-30
- Issue: #188
- Scope: presence-only reconnect churn and preservation of current role guidance

The registration playbook is a persistent orientation. Its roster names and duties are meaningful context, while `(offline)` is a snapshot that is stale as soon as a member reconnects. Rendering the same roster with different presence flags must produce identical text. Members can check live availability in `cafe team status`.

The initial proposal suppressed every full-card update and injected a one-shot reminder after compaction. Independent spec reviews found that suppressing structural updates would hide a front-door handover or a member's new duties. Pi and OMP also differ in how they queue messages during a running turn. An OMP prompt-preparation retry can discard a one-shot reminder before it reaches the model. The implementation retains the existing content-based dedupe policy and role-change delivery, with playbook text independent of presence. Compaction reminders and compact catch-up after substantive changes during a disconnect remain separate work.

Roster updates use the current self roster entry when present, including its observer flag and any removal of a duty. Observer instructions continue to distinguish normal routing from expressly addressed Orders. The existing roster authority and runtime restart checks still apply.

## Acceptance

- Presence changes around a member reconnect produce the same rendered playbook and one orientation callback total.
- An actual change to duties or the front door can refresh the role instructions.
- A roster refresh for an observer keeps observer guidance. Removing a duty clears it from the current context.
- The tester should repeat the same-session reconnect scenario in Pi/OMP. The self-online criterion is satisfied here by removing presence text for all members. Live availability remains in team status.
