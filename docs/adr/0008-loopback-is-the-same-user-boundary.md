# 本机 loopback 即同一系统用户边界

Round 93（2026-12-08，用户拍板）。背景：worker 凭据 spec（[2026-12-08-worker-credential-design](../superpowers/specs/2026-12-08-worker-credential-design.md)）的独立安全评审指出，从 worker 环境去掉 `CAFE_TOKEN` 只是卫生，不是隔离；随后核对代码发现 Web 没有 operator 凭据，`GET /api/settings` 与 `POST /api/host/join-command` 都会把 token 交给本机调用方。

## 决定

1. **loopback 调用方被视为本机同一系统用户。** daemon 在 loopback 上不查 token（WebSocket `initialize`、HTTP 传输层、metrics），`GET /api/settings` 向 loopback 返回完整 token（#249），`POST /api/host/join-command` 在 Root 本机生成可直接运行的加入命令并签发一次性邀请（#247）。这些都保持不变。
2. **这条边界与同用户可读的文件相同。** token 在 `config.yml`，operator 密钥在本机文件里，两者对同一系统用户可读；只收口 HTTP 路径不能把 token 挡在 worker 之外，反而会让 Web 设置页失去显示 token 与一键加入命令。
3. **operator 凭据管的是“操作权限”，不是“读 token”。** 需要 operator 的操作（邀请、改名、团队、代答等）照旧要求 `x-cafe-operator-key`，且只接受 loopback。
4. **worker 不继承 token 与身份变量**（`WORKER_IDENTITY_VARS`）仍然保留：它减少的是环境变量、日志、崩溃转储里的凭据副本，属于卫生。

## Consequences

- 同一台机器上的 worker 之间、worker 与本机用户之间**没有隔离**；任何本机进程都能以任意 agent 身份 `initialize`。这是已知并接受的边界。
- 真正的隔离只有两条路：worker 以独立系统用户/沙箱运行，或 daemon 不再信任 loopback（每连接凭据）。两者都是产品级改变，需另开 ADR。
- 同机反向代理会让远程流量看起来像 loopback；部署时不得在 daemon 前放同机反向代理（该风险早于本 ADR）。
- Barista 专属 token 不做：在 loopback 不查 token 的前提下，它只增加签发/吊销/持久化的债，不增加安全。

## 补充（Round 95，2026-12-08，用户拍板）：限定范围的 worker token 不做

v9 拍板 b 留下的「worker 限定范围 token」正式结案为**不做**。理由：在第 1 条（loopback 即同一系统用户、loopback 上不查 token）成立的前提下，任何本机进程本来就能以任意身份 `initialize`，`config.yml` 也对同一用户可读；给 worker 单独签发、吊销、持久化一种 token 只增加维护面，不增加隔离。worker 环境卫生保持现状：`WORKER_IDENTITY_VARS`（`CAFE_TOKEN`、`CAFE_TEAM_*`、connector 身份等）不从 daemon 环境继承，由 `tests/worker-env.test.ts` 钉住；不改成 `CAFE_*` 前缀白名单（worker 侧调参变量三十多个，白名单本身就是要维护的债）。若将来需要真正的隔离，只有两条路——worker 以独立系统用户/沙箱运行，或 daemon 不再信任 loopback（每连接凭据）——须另开 ADR。
