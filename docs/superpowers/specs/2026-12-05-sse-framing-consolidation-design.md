# #319：收敛客户端 Cafe SSE 分帧

目标：从 CLI follow、CLI tail、MCP wait 和 Connector 的 `streamThread` 移除重复的字节解码与分帧。只替代相同机制，不合并调用者生命周期、权限、请求头、JSON 校验、显示、重连或进度策略。无 daemon、协议号、字段或权威变更，不做服务端背压。

## 方案

选择每条连接一个小型 `CafeSseDecoder`，放在无依赖的内部 `@cafe/protocol/sse` 子路径，`push(chunk: Uint8Array)` 逐帧迭代本块完成的 `{ event?: string; id?: string; data?: string }`。调用者消费当前迭代器后再读取下一块；弃读只发生于丢弃整个连接。共享异步连接读取会改变 follow 的 `Promise.race`/退订与 MCP 的本块停止边界；通用 WHATWG/EventSource 解析会扩大 CRLF、无空格、合并 DATA 等输入语义；两者不采用。

- 用 `TextDecoder` 流式解码，字节切割可穿过多字节码点或空行。仅 `\n\n` 结束帧、只选各字段第一次出现的 `event: `、`id: `、`data: `。缺失和空字符串有区别；注释、残尾和不识别的行不能产生业务数据。EOF 不补行。不换标准或最大帧大小。
- 调用者保留 JSON 解码及错误时点，不提前消费 Connector 后续帧；CLI tail 先更新 `lastId`（含仅有 ID 与显式空 ID），再处理数据；每次重连使用新解码器。Follow 保留卡住 reader 停止时的清理、exact Order 过滤和 EOF 策略。MCP 收到 close 后仍处理同一块中的其余完整帧，再决定退出。Connector 保留 async generator、abort 和 HTTP 错误转换。现状不按 `event` 丢弃任何含 data 帧；命名 `gap` 仍由调用者按原规则处理，不由解码器制造或过滤。
- 连接级和协议级行为不动；单一 helper 不依赖 Node 和 DTO。以安装产物验证 Connector 子路径会被 bundle，不引入包运行依赖。

## 验收

纯分帧测试树覆盖每个字节位置、多个帧同块、first field、空 ID、命名 gap、注释和未终止帧；使用独立期望值。真实消费入口测试关注不同承诺：follow 的读取停止和精确轮，MCP 的 close 同块与预算，CLI tail 断线重连的原 `Last-Event-ID`，Connector 正常流、退出/abort 与失败转换。现有端到端场景不因共享实现而删除；需要人工构造传输字节时只用本地受控流。通过 CLI/Connector 打包与全量测试，不报告未测的内存、吞吐或背压收益。
