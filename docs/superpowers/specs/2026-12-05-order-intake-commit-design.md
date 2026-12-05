# Cafe K1b：创建/续单与替换的可观察提交边界

承接 [路线 A](2026-12-05-cafe-kernel-consolidation-design.md) 和 [K1a](2026-12-05-owner-assignment-commit-design.md)。初稿独立审查后收缩发布范围：**本片只做替换的无副作用准备与提交前重验**。不改实际 append、投影和发布顺序，不建立第二写者、通用 EventLog、失败后盲重试或进程内永久锁。JSONL 仍是权威。下述另两道边界是设计要求，不是能力声明。

## 取舍

不把两个入口变成统一的「先路由再写」：普通创建/续单必须先写并展示，再等路由，期间允许取消。替换路由和预检期间旧轮仍是当前轮；一条 `order.replaced` 同时产生新轮和旧轮的准确关闭证据，不额外追加旧轮 close。采用逐入口收敛；只有物理追加和经证明相同的事实才共用。

## 本片：替换的准备、最后重验和原 writer

- 保留调用身份解析和现有权限分支。普通单及澄清答案路径不迁移。替换以旧 tracking 和前序 Order ID 为基准；附件只检验并取出归一化 wire 元数据，路由使用相同 Order 形状。variants、每目标 canonical payload 与引用只在内存准备。预检仍使用原无正文调用。等待路由/预检时无新 owner KV、附件移动、订阅、knownOrders、variants 或 assignment 私有写；允许既有 caller principal provisioning 和网络连接动作。
- 在替换最后一次 `await` 后，同步检查 daemon 没有停止、原 Peer 仍是活跃调用者、原 tracking 仍 open 且内存与持久当前轮未变、deadline 未过、目标仍绑定同一 Host，按当下 `forTarget` 重算精确正文/历史 hash。继续使用现有替换 deadline 的含义；不把默认与 idle/hard cap 已有差别修在这里。不重跑路由。连接器身份在外层既已 provision；此片不添加新的认证事实。附件使用原有大小/数量/归属/存在性规则再次读取；证明元数据与准备时一致再移动，拒绝被其他 Thread 抢占的上传。按现有读法取 predecessor，仍不新增历史扫。
- 重验成功才进入同步旧 staging：移附件、写 owner KV / 私有数据并订阅，新单交给原 `order.replaced` writer（原 append、旧 tracking 终止、投影、发布、依赖重放及投递顺序不变）。普通路径继续按现有顺序提交附件。兼容 staging 一旦开始，仍可能在 append 前失败并留下残余；不宣称 append 边界或重启问题已修复。

**验收：** 真实注册 WS 或 HTTP 发起替换；失败预检保持旧单可用，证明 staged blob、归属未动，且无新私有写、订阅或 replacement。可控最后一次 await 期间换掉旧单/Host 绑定或抢占附件，拒绝陈旧请求；稳定正对照仍收到新单、正常旧轮取消和精确 `:previous`，并可取附件。避免假睡眠。现有严格中继、附件、旧轮精确读与重启控制照跑。

## 下一片：创建/普通续单的提交与恢复

- 先建立有界的、Store 内的尝试定位/进度证据，只作恢复线索，不作 JSONL 权威；准备不碰共享状态。不能将首轮/续单简单改为 append 后才投影：`recover()` 按开放 SQLite 元数据枚举，首轮可能无行，普通续单可能藏在已关前轮之后。须在相关 scope 可接命令或投递前核对尝试的原字节与精确 ID：已完整追加修复原轮，已证实未写释放，未能证明则保守暂停并诊断。含可解析但无终止换行、追加后投影失败、首轮无行和续单旧行已关闭的重新打开负控制。
- 同一 scope 的同请求指纹沿用原 ID；未决尝试和已提交但响应失败与普通 TTL/LRU 分开，不靠过期放行。容量先预留再开始写，不存无界 hold；不得删另一尝试的 key。现有窗口并不保证跨重启幂等，无 key 首单没有可靠重试关联。独立控制正常可见创建后路由失败和键缓存压力，保留路由期间取消和已授权观察。
- 写前故障不能漏出新轮的 `metas`、FTS 或派工。追加后按实际提交结果处理；发布原 creation 后才能放出后续帧。当前候选完整恢复还需持久 owner、附件与正确性事实，不把读回当 fsync 或事务。

## 下一片：替换的提交、安装与发布

- 实际 replacement 先于常规 append 位置；K1a 的 witness 不能原样证明它。确认未写旧单可运行；已证实写入即使后续失败也必须结束旧 tracking 并可读精确旧关闭；未知必须阻止依赖旧轮仍当前的重派、timer、关单和结果接受。暂时不确定在 receipt/status 上是 `assignment_pending`，不能伪称 `active: false` 导致 Agent 抛弃持久队列。持久恢复与上节一起验证，不能只加临时 tracking hold。
- 在发布/重放前装入已验证但不发送的 replacement tracking 及 exact assignment；先发布 replacement，再重放依赖事件，最后重查目标仍 pending 再释放发送/计时。重放引发的 fallback 也不得提前发。至少证明 staged rejection 未丢、部分发布不能盲重放整个 fan-out；同一个 deadline 分别覆盖预检、引用和运行，变更含义须独立测试。

以上追加/重启/发布能力未交付前不推进完整 K1b 或 #321 关闭。取消/关闭与级联另外审查，不能拿单条 close 的持久性代表整树。隔离验证，不动 live home、外部台账、被拒的实验分支或协议。
