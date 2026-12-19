# Plan: the person controls this Home's work (#431) — one person spec rev.3 §4.6

Spec: `docs/superpowers/specs/2026-12-19-cafe-one-person-design.md` §4.6 (rev.3, reviewed).

1. Test first (`tests/home-person.test.ts`): the Home CLI key and a linked browser cancel/stop an MCP
   Order, cancel an agent Order and answer a question on MCP work (inbox lists it); reverse cases
   (MCP key, unlinked browser, device linked to another key, no/loose/recreated key file); replace
   unchanged; `by` names the person. Red before step 2.
2. `packages/daemon/src/home-person.ts` (`HomePerson`: lstat + read, cached by ino/size/mtime).
   Daemon: `controls()` and `isHomePerson()`; cancel (owner branch with `!peer`, advice), `stopTask`,
   `viewerOf`; `clarificationOwner` and `answerClarification`; `by`/`requestedBy` labels;
   `mintPairCode` only for the Home person; `ownerStatus.linked` only for the Home person; the Home's
   code replaces a stale link. Reverse-check the answer branch.
3. Web: `viewerReason` → `https | elsewhere | link | undefined`; drop `other` and the `from.id`
   guess; zh/en `link` text promises what linking gives.
4. Extra viewer coverage left from Round 158: remote plain HTTP ignores the key on detail and refuses
   it on cancel (`tests/thread-viewer.test.ts`); task root on another Host → `stop:false, stopHost`
   (`tests/cross-home-stop.test.ts`).
5. Docs: GLOSSARY owner entry, network guide (zh/en). Then the full suite (+ Unhandled scan),
   typecheck, Web check/build, `routing:eval`, `test:release`; merge, restart the local daemon and
   verify on the real Home.
