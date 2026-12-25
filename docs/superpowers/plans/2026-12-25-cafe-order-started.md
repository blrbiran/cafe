# Round 194 计划

规格：[`2026-12-25-cafe-order-started-design.md`](../specs/2026-12-25-cafe-order-started-design.md)。每步先写失败的测试，完成后提交。

1. protocol + daemon：事件、`order/begin`、折叠、时限、`activeOrders`、校验和列、续期、替换检查；协议 13。
2. 客户端：`OrderHandle.begin`、`OrderQueue.next`、`serve`、Bridge、Claude 会话、pi/omp；脚本成员。
3. 显示：CLI、Web（中英文）、统计、轮数。
4. 验证：全套测试、Web 构建和真浏览器、双机、独立代码评审、付费模型。
5. 文档：rules、guides、release notes、handoff；合并、推送、CI、重启本机 daemon。
