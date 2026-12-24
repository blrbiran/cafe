# Round 193 计划：修改排队中的需求，跨机器检查

规格：`docs/superpowers/specs/2026-12-25-cafe-edit-queued-request-design.md`

1. daemon：历史 SQL、附件与截止时间沿用、标题折叠、`replaceQueuedOnly`、`viewer.replace`、`replacedBy`。测试 `edit-queued-order`、`history-index`、`store-order-close`、`followup-recovery`。
2. pi/omp：撤回说明、空历史的提示。测试 `pi-extension-queue`、`pi-extension-session`。
3. CLI：`--replace` 说明、列出沿用的文件、`cafe wait` 指向新的 Order。测试 `cli-replace`。
4. Web：等待时可以打字、修改排队中的需求、修改前的内容。测试 `web-edit-queued`，再用真浏览器走一遍。
5. `scripts/check-machines.ts` 取代 `sim-hosts.sh`；本机和 Linux 虚拟机各跑通一遍。
6. 真实 pi 与 omp 各一轮；独立代码评审；全量检查；文档；合并。
