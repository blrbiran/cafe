# Plan: one place decides what a new Order is

Spec: [`order-intake`](../specs/2026-12-26-cafe-order-intake-design.md). Round 199.

1. Record today's behaviour twice; the two files must be identical. Done before any edit.
2. `domain/order-intake.ts` with `resolveIntake` and `filedIn`; allow its three imports in `architecture-boundaries.test.ts`.
3. `createOrderInner`: build `caller` and `facts`, call it, compose the Order from the result. Compare the record: no difference.
4. Split the commit into `commitCreation` and `commitReplacement`; the shared rest stays in the outline. Compare again, then the related tests.
5. `tests/order-intake.test.ts`: the table and the fault pairs. Break one rule at a time to see it fail.
6. Independent code review; then the full gate.
7. `docs/handoff/rules/orders.md` and `code-map.md` name the module; the handoff.
