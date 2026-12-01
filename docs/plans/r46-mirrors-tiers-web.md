# Round 46 plan — v4-20 mirrors, v4-21 message tiers, Web (#119/#126/#154)

Specs: `docs/specs/v4-20-orphan-mirrors.md`, `docs/specs/v4-21-message-tiers.md` (both reviewed twice
by an independent agent; their "Design" sections are the contract). Prototype for the Web part:
`docs/prototypes/web-feed-filter-mirror-2026-12-01.html` (+ the approved
`web-channel-hide-2026-12-01.html`). One commit per step; tests with each step.

## A. v4-20 daemon + CLI

1. Protocol: `ThreadMeta.mirror` (derived), `ThreadMeta.orderHost` (stored).
2. Daemon: `timing.mirrorStaleMs` (24 h); `updateMeta` sets `orderHost`; `hostSeen` kv (throttled
   1/min/Host) on connect/disconnect/online-in-Root-list/any received event; child keeps the Root's
   daemon list online flags (`learnPeers`); `ownerState()`; `withMirror()` used by
   `projectTaskMetas` and the live UI push; `?status=` filter after projection;
   `abandonCopy()` / `abandonCopies()`; `recover()` skipped count excludes set-aside copies;
   `deleteThread` accepts a set-aside copy with prune's cleanup; prune/delete drop marks;
   doctor `mirrors`; `forgetHost` reports open copies.
3. Server: loopback-only `POST /api/threads/:id/abandon-copy`, `POST /api/mirrors/abandon`.
4. CLI: `cafe thread <id> --abandon-copy`, `cafe threads --owned-by <host> --abandon-copies [--yes]`,
   list/thread lines for waiting/set-aside, `host forget` hint.
5. Tests: `tests/orphan-mirrors.test.ts` (Root + child scenarios in the spec's list).

## B. v4-21 extension

1. `clipForContext(text, budget, pointer)`; tiers at send time; `details.fullText`; renderer shows it.
2. `asked` path: finals = answer (4 000/reply, 8 000/message), interim-only = note (200),
   other parts 1 200; collected total 8 000; wait:true result 4 000/reply, 12 000 total.
3. Delegation wake: final-only `lastReply`, no second injection, decline reason carried.
4. `cafe_result` tool (+ `toolFeatures: result`, read-only allowlist for pi/omp).
5. Playbook + orderPrompt interim rule.
6. Tests in `tests/pi-extension.test.ts`, `tests/runtime-probe.test.ts`, `tests/playbook-boundaries.test.ts`.

## C. Web

1. Feed: segments 全部/进行中/需要关注 + search + 筛选 popover (status, participant) + removable
   chips; channel chips removed (rail selector; phone: `#channel ▾` sheet).
2. Channel manager panel/sheet (#119) — done in `ui/ChannelManager.tsx`.
3. "等待离线机器" group; Thread page owner banner + set-aside confirm.
4. Composer: team = one recipient (front door); members behind "直接找团队成员".
5. Shell in-progress count uses `bucketOf`.
6. Real-browser check 1440/390 on a scratch daemon; screenshots under `output/playwright/r46-*`.

## D. #189 criteria 4/5 (small)

`TeamRosterUpdate.by {host, dir}`; `POST /api/baristas { members: [...] }` (keep `team` as a
deprecated alias); tests.

## E. Close-out

Full gate (typecheck, both test groups, routing:eval, web check/build, test:claude-plugin,
test:release), independent branch review, merge to main, daemon restart + doctor, handoff, push.
