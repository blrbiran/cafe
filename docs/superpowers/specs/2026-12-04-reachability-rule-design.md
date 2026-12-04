# Cafe #319：Host 可达规则的单一实现

状态：已独立审查并修订。延续 [架构演进总纲](../../specs/2026-12-04-cafe-architecture-roadmap.md)。**不改协议、不改 JSONL 权威、不改权限、不迁移数据。**

真实 TLS 两 child 夹具先暴露了一个前置问题：`daemons()` 在 child 上只含本机与 Root，不是其他 child 的能力来源。把对端 Host 的 `online` 和 `human-clarifications` 能力从当前 Root 的 `daemonsChanged` 快照读取，不从缓存直连地址或对端自报取能力。Root 仍读自己的 child 记录；child 对 Root 本身使用协商出的能力。只在原有 Root 在线、功能协商和 parent 已送达的条件都成立时创建新的跨 Host 澄清。能力快照按 uplink Peer 归属并整表替换：TLS 在认证后的当前拨号 socket 上可收到 `host/ready` 响应前的首帧，但只能在该 Peer 成为活动 uplink 后读取；换线不继承旧 Peer 的能力。这是让两 child 的前置同步真实走通所需的最小改动；不改变对外 daemon 列表。

## 问题

“这台 Host 现在能不能收单/能不能被唤醒”分散在至少五处手写表达式，且已经分歧：

| 位置 | 当前表达式 | 语义 |
| --- | --- | --- |
| `daemon.ts:2037`（团队前门） | `rootOnline \|\| r.host === this.host \|\| peerUrls.has(r.host)` | Root 在线，或本机，或有直连地址 |
| `daemon.ts:4260`（`eligible()` 路由） | 同上 | 同上 |
| `daemon.ts:4347`（follow-up 响应者保留） | 同上 | 同上 |
| `daemon.ts:5246`（replacement 重派） | `recipient.host === this.host ? agents.has(id) : rootOnline \|\| peerUrls.has(host)` | 本机要**连接在册**，远端只看 Root/直连 |
| `daemon.ts:5276`（澄清重派） | `rec.host === this.host ? agents.has(id) : rootOnline` | **漏掉 `peerUrls`** |
| `daemon.ts:4123`（澄清发起者存活） | `r.host === this.host ? agents.has(r.agentId) : rootOnline` | 同上，漏掉直连 |
| `daemon.ts:8610-8616`（`ownerState`） | 三态 `online / offline / unknown` | 镜像归属判断，unknown 不能让副本等待 |

后果：Root 离线时，有直连地址的远端成员在 replacement 路径被判可达、在澄清路径被判不可达；同一台远端 Agent 的路由资格与澄清唤醒资格不一致。`ownerState` 的 `unknown` 是另一件事（“无法判断”不等于“不可达”），必须保留，不能合并进去。

## 目标

共用一个路由候选谓词 `hasOrderRoute(host)`：同 Host，或有 Root 路径，或 child 在 Root 离线时有已知直连地址。它不证明 Agent 在线，不是授权，也不决定真正走哪条路。需要本地 Agent 实际连接的调用点另用 `hasOrderRecipientRoute(agentId, host)`：本机查 `agents.has`，远端调用同一个 Host 谓词。

| 调用点 | 保留语义 |
| --- | --- |
| 团队前门、`eligible()` | 只替换 Host 条件；保留各自的角色、状态、频道及名册过滤。 |
| follow-up 响应者 | 只替换 Host 条件。保留发起者与原响应者的例外；不套用普通路由的频道和 offline 过滤。 |
| replacement 重派 | 保留状态过滤、本机 socket 要求、已投递证据、失败处理。 |
| 澄清 `liveRequester`、`armAck` | 保留角色/状态、#208 名册后继、原 Host 和本机 socket 要求。远端具备直连候选时可以尝试，不再只看 Root。 |
| `ownerState` | 完全不动。child 可以同时有直连候选和镜像 owner `unknown`。 |

同时保留跟踪事实的发出方区别：recipient 的 ACK、heartbeat、reply 仍只能来自指定 Agent/Host；经原有证据校验的 `order.final-accepted` 及 owner 发出的 `order.failed`/`order.dispatch-failed` 来自 Order 所属 Host，不能被 recipient Host 守卫误丢。实际 TLS 回归显示误丢会使已收到的回复最终以心跳丢失关闭，也会使明确拨号失败等到期限。只调整当前澄清跟踪的 Host 判断，不调整身份校验或证据写入。

实际投递拓扑不变：Root 本机或已连接 child；child 优先 Root，Root 离线后才选择本机或直连。缓存地址仅是候选，TLS/Host 校验和 assignment 收件规则不变。创建新澄清请求仍须现有 Root 发布路径；放宽的仅是已同步且可授权的澄清答案。HTTP 成功表示答案已记录，不代表送达或已读；如果直连失败，沿用已有明确的 `root_unreachable` 投递失败，不冒充 ACK，也不发给另一个 Agent。没有地址时尚未接受的答案继续拒绝；已接受而等待路由的重派仍在现有期限内等待。同文重试仍返回原 Order ID。

## 验收

1. Root 在线时通过真实链路同步澄清，确认所属 Host 有精确关闭证据。断 Root 后，验证无权回答仍拒绝，有直连候选且匹配身份的答案由真实 Agent 收到并回复；不能只断言 HTTP 200。另用已记录答案但尚未派送的恢复场景，证明 `armAck` 分支。
2. 缓存地址不等于活连接：断 Root 后关目标 Host，观察接受与送达/失败是不同状态，没有 ACK、没有回复。保留既有无直连、陌生身份和 orphan mirror `unknown` 测例。若真实 TLS 链路另有前置约束挡住某个场景，先复现再决定范围，不绕过授权或假装通过。
3. 全量门禁：类型检查、全量测试、离线路由；整批须通过隔离发布包验证。不得重启来代替隔离测试。

## 明确不做

不改地址学习、直连优先级、Host 身份验证或 TLS，不改收件/重试协议，不增加设置项，不迁移真实数据。