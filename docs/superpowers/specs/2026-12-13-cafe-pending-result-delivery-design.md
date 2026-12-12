# Pending result delivery (#304)

Follow-up to Round 120 and the r135 dogfood. Scope is the existing explicit, same-Host, protected, single-recipient deferral. Order settlement, delivery credentials, protocol and schema stay as they are.

## Read surface

The exact Order result derives pending from its first accepted final and absence of a report. Only the latest turn's pending state is projected into Thread metadata. For CLI detail show an exact `cafe wait <thread> --order <order>` pointer and avoid a bare `done` for the selected pending result. `cafe thread --order` preserves the API's `resultPending` flag in JSON. Historical paging keeps event history and labels any pending footer as the current Order's status. Preserve archived and raw close events. The Web has a pending label and can still show running linked work. Connector late delivery remains separate.

## Explicit replies and reports

Check a complete, exact pair of report IDs before dispatching to the active Order. A report may include the legacy `finalResult: true` indicator, but cannot mix attachment, deferral or interim destination parameters. Keep the incomplete legacy delegated selector behavior where already supported. A confirmed closed Order rejects interim text with `order_closed`; other closed lifecycle signals keep their existing behavior. A disconnected replica cannot assert a close it has not learned. Failed or inactive assignment responses may not acknowledge a discarded interim as saved.

## One result for an explicit deferral

The first authorized report to the owning Host fulfills the deferral. Both a protected recipient and a properly authorized human or local operator can submit that report. Operator attribution remains operator attribution. Validate the existing loopback operator credential when presented, before looking for a duplicate. Reuse the exact journal indexes and the two existing report entry points with one common first-result rule. Check and append synchronously through the current serialized writer and its commit gate. An identical retry is acknowledged without adding a row, even after a restart or follow-up. Different text returns `report_conflict`, with a follow-up as the correction path. If a previous version already recorded multiple reports, identical retries of any committed text remain valid and no row is erased. Ordinary and delegated reports on non-deferred Orders retain their current rules.

An explicitly deferred parent follows the same first-report rule. Running linked work remains visible independently from the result; submitting a report is the commitment of the result for that exact Order, even if another Order still runs. The playbook describes sending the completed aggregate result once. Delegated work by itself does not trigger this write rule. Do not infer deferral from wording, create a new form of late reply, or accept a new defer after a normal close.

## Acceptance

Verify pending and resolved CLI detail, JSON and exact reads before and after a follow-up. Read back the journal after receiving a positive report acknowledgment. Test both orders of arrival between owner and recipient, identical retries, differing text, ordinary reports, and a report while a second Order is active. Confirm a closed interim leaves no event, and TLS reference hydration and persisted exact lookup survive restart. No additional journal schema or reporting table is required.
