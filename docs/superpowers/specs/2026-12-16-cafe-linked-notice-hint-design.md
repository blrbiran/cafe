# Help a Customer send a separate Notice

A Notice cannot enter a Thread while its current Order is open. Preserve that invariant; avoid adding a second queue or changing settlement. When a human CLI/HTTP Customer owning this exact current Order asks to send a Notice in its Thread, discovery of the already supported separate linked Notice should be immediate and safe.

## Choices

- Queue it in the busy Thread or automatically send another Thread instead: changes semantics and can queue or misroute an unexpected side effect. Do not choose.
- Only describe the exact currently open Order: safe but unnecessarily leaves some Customers stuck until it closes.
- Add a command suggestion to the existing rejection when the same human authorization and a verified single recipient make it executable. Keep the regular fallback for every other case. Selected.

On this existing reject path, for a local exact tracked unicast Order with one sent and acknowledged recipient, use the same `!peer && principal?.kind === "human" && ownsHumanOrder(order, ownerKey)` predicate used by linked creation, applied to the blocked exact Order. The local Registry target's canonical full Address must round-trip through the parser and resolve via the current explicit recipient check to that Agent alone. This slice only suggests local recipients; remote routes keep the existing diagnostic. Require exact delivery evidence for that Order, Agent and Host. At the maximum depth or with an explicit new destination, broadcast, replacement, attachments or conflicting parent, keep the fallback. A text-only command must not accidentally discard an attachment. The existing admission gate still decides whether the retry is allowed.

Give a shell-safe command with `--notice`, both original parent IDs, the original channel, the canonical address and a placeholder, without echoing the rejected Notice text. Make clear it requires the same Home and Customer credential; a different client repeats the linked request with its existing credential. When any check fails, return the regular exact diagnostic without revealing a suggested target. The rejection creates no Notice and does not alter the original Order.

Verify using an isolated real daemon: valid owner and an acknowledged available target get an executable hint carrying both original IDs and a full Address; executing it creates a separate linked Notice, while the original remains open. An incorrect key, a non-human caller, an explicitly different target, a stale/unavailable recipient or a non-unicast Order does not get the hint. Do not promise when a busy Barista will see it. No new protocol, table, queue or setting.
