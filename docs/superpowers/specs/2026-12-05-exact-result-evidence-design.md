# #319：一份精确 Order 结果，保留各入口授权

## 目的与范围

Agent `order/result` 和 `observer/read` 各自先授权，再调用 `Daemon.orderResult()` 取精确结果，之后又读同一文件与 Order 的事件以生成 declines。将该第二次读移除，只共享已经读取的同一份精确证据与相同的 decline 映射。HTTP、Root RPC、Agent、Observer DTO 不变，无写权限、schema、协议或代际改变。JSONL 扫描仍可能随历史增长；本片不是有界查询或生产提速承诺。

## 方案

采用私有结果取证方法，由现有公共 `orderResult()` 解包，只返回现有 HTTP/Root 形状。两个 WS handler 保持各自授权和前置 Thread/Order 寻址，分别传入其已经授权的 `ThreadMeta`。私有方法从原 `taskOrderMeta` 及同样的 Root catch-up 选择结果范围，返回业务结果并按需将该次精确事件映射 declines；映射地址仍使用调用方原先取证时的 meta 与相同 `declinerAddress`。若内部结果元数据在取证或 catch-up 后指向不同 journal，已授权的 WS 请求返回原有 `not_found`，不从新路径读出任何结果字段。独立代码审查指出仅将 declines 回退到旧路径仍会将其它字段从不同的 journal 返回；受控变更回归要求整个请求拒绝，不能混合两份授权证据。一次调用快照内共享，不跨请求持有正文或缓存权限判断。私有实现不会把原始事件返回给任何 RPC/HTTP 调用者。

不合并原始授权、不用历史摘要代替精确读，不优化 `taskOrderMeta` 的多个尾扫（其 last append 与 `readOrderEvents` 的顺序不同）。不改 `order/resume-results` 的剪裁、订阅、关闭或历史重放。Observer 独立保留本机、权威名册、非镜像、频道、正文与附件上限；Agent 保留原发单者绑定；HTTP 不新增 declines 字段。保留 decline append/read 次序、现有地址回退、started 仅随 unavailable 传播，及 replies、reports、after catch-up 的读取顺序与字段省略。

## 验收

真实 Agent 和 Observer WS RPC 对各自有权读取的 exact Order，验证回复、decline 及拒绝无权调用，观察同 file/Order 的 `readOrderEvents` 从两次降至一次。用普通与 unavailable decline（started true/false/缺失）和同 Thread 后续轮检验不混单；保留跨 Host 补齐、HTTP 形状和历史选择覆盖。若文件变化分支测试需构造控制，必须证明只进入原授权范围的 file；不改变目录或权限作优化。以确定性调用次数表述证据；除非另测，不报提速倍数。
