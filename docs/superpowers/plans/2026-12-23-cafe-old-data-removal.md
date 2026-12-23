# 实施计划：删除旧数据代码

设计见 [`2026-12-23-cafe-old-data-removal-design.md`](../specs/2026-12-23-cafe-old-data-removal-design.md)。每一步单独提交，提交前跑相关测试。

**开工条件：** `npm view @blrbiran/cafe version` 显示 0.2.0，且 0.2.0 的 release 运行里 `verify` 和 `announce` 通过。不满足就停下。

1. **固定样本。** 用 tag `v0.2.0` 的代码建一个新 Home；用 npm 上的 0.1.5 建一个 Home，再用 0.2.0 打开一次。把两者的结构和 `kv` 键写进 `tests/fixtures/schema-0.2.0.json`。两份不同的地方逐条说明原因，写进设计文档。
2. **收尾项核对。** 逐个确认 `rebuildWithoutRowid`、`finishFollowupProjection`、`dropRegistryCache` 在 0.2.0 启动时同步完成。结论写进设计第 3 节。
3. **`createSchema()`。** 先写测试：新库的结构和必需的行与样本一致；daemon 和非 daemon 建出的相同。再写实现，版本改为 15。
4. **打开旧库。** 先写测试：低于 14、14 但缺标记、状态文件损坏、非 daemon 遇到 14、旧格式团队状态、升级前备份。再写 `finishBridge()` 和只读的版本检查。
5. **删除。** 按设计第 3 节删代码和只测它们的测试；用 `importJournal` 造数据的测试改用正常写入。用 `rg` 确认没有残留引用。
6. **命令行。** `cafe connector remove` 先检查数据库再停连接器；两个新错误码写进 `docs/handoff/rules/core.md`。
7. **发布检查。** `scripts/test-release.mjs` 加一项：0.1.5 的 Home 被拒绝，内容不变，0.2.0 仍能打开。
8. **验证。** 类型检查、全量测试、`node scripts/gate-pages.mjs --base v0.2.0`、`npm run test:stress -- --force --base v0.2.0`、`npm run test:release -- --upgrade-from published`。再用隔离的两台 daemon 走一遍：0.2.0 建网、升级、问答、附件、搜索、回退并恢复。
9. **独立评审**，然后更新 `rules/core.md`、`rules/lifecycle.md`、`code-map.md` 和发布说明。发布说明写明：从 0.1.x 升级要先经过 0.2.0。
