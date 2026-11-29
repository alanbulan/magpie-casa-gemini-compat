# Gemini 签名与续传边界（0.3.2）

2026-11-29：修复 Gemini 扩展字段在协议转换中丢失的问题。本版默认仍为真正流式，适用范围仍为 CASA 的 Gemini 系列。

## 修复内容

- 原生历史的 `thoughtSignature` 和 Chat 的 `extra_content.google.thought_signature` 进入专用 `providerMetadata.google.thoughtSignature` 字段。签名只作为不透明字符串保存和转发，不执行 Base64 解密，不拼入正文，也不借用 Anthropic 的 `signature` 或 Responses 的 `encrypted_content`。
- 工具签名绑定原调用的 ID、名称、参数与顺序。并行调用只给收到签名的调用回填，尾帧补发的完整签名也能保存。同一调用出现冲突签名时明确失败；带签名的非法多对象工具流不猜测拆分归属，仍受首业务帧前最多一次工具重试约束。
- 文本签名包括空文本块都能保留。Gemini 响应保留内容块位置；Chat 的响应正文及流式增量保持字符串格式。无法在标准客户端字段中表达的多个签名位置由会话状态保存。
- Claude/Responses 等客户端可能省略 Google 扩展字段，新增有 TTL 和内存上限的签名状态。只有账户、模型、会话范围及完整历史前缀匹配时恢复；工具 ID、名称、参数或前文变化都不会借用旧签名。恢复签名不改写工具参数原字符串。
- `thinking: drop` 只隐藏思考文字，不再顺带丢弃 Google 的协议状态。诊断只记录签名数量，不记录签名内容。
- 极短的纯点号前言在收到有效正文或工具校验结束前暂存，避免 `...` 提前开启业务帧、使后续缺参工具无法走既有兜底。正常正文仍实时发送；合法的纯省略号回答在结束时原样交付。
- 未知内容块、缺少完成标记、异常协议响应不再静默丢弃后报告成功。

## 续传能力边界

Google 的 Long decode 通过 `finishReason: CONTINUATION` 与 `continuationToken` 续接生成。它不是把省略号解码成答案。原生续传必须重发原请求及续传状态，并正确处理检查点、累计用量和取消；不能用普通重试代替。

当前插件的上游执行通道是 Chat Completions。Google 官方文档明确指出其 OpenAI 兼容端点不支持 Long decode。本版不改变上游路由，也不擅自增加原生请求或换用其他模型。

若上游返回续传标记，本版以 `unsupported_continuation` 结束，绝不伪造 `response.completed`、`message_stop` 或成功用量，也不写入本轮缓存校准与签名历史。已经交付正文时不会重放。客户端主动传入原生续传 token 时同样明确拒绝，避免丢弃 token 后错误地从头生成。

## 用量与参考资料

用户提供的交接说明强调：原生总输入包含缓存，不能再把 `cachedContentTokenCount` 加到 `promptTokenCount` 上。已有转换逻辑遵循这一口径，本版增加对应回归：输入 5984、缓存 3827、输出 450，Gemini 编码仍输出总输入 5984、总计 6434。

本版没有改变当前 Chat 通道的 `cache.usageMode`。显式缓存字段优先，缺失字段时既有估算继续标记为 `estimated`，不得用估算或响应时间证明上游计费折扣。若某通道确认始终返回完整输入，应配置 `cache.usageMode: total`。

附件 Python 模板是同步 Chat→Responses 示例，不包含交接说明提到的 `native_gemini_turn`、原生路由或 Long decode，也没有省略号专用解码器。本版借鉴协议与计数边界，没有复制其中的 GPT 降级、固定端口、请求响应回放缓存或全量提示词日志。参考文件及本机请求、密钥不进入仓库。

## 验证与限制

离线测试覆盖四协议 × 两种上游轨道 × 两种客户端响应方式的签名双轮闭环和续传失败边界；另覆盖文本签名位置、合并文本块恢复、账户/会话隔离、冲突签名、TTL、磁盘状态、点号门控、Unicode/SSE 解码和正常流式时序。

Node 与 Bun 全套离线回归各 276 项通过，打包检查通过。真实请求共 18 次，工具优先场景四协议双轮均通过，其中三个入口各触发一次首帧前同步兜底；原生 Gemini 双轮也通过。本轮所有响应都没有提供思考签名，不能宣称完成了线上签名往返验收。先正文后工具的三组请求仍出现名称/参数分离，插件按边界拒绝，未重放正文或猜测执行。见 [脱敏验收报告](./reports/Gemini签名与完成状态验收.json)。此前两条省略号故障缺少完整上游响应，因此本版修复已确认的兼容缺口，不能据此声称已证明省略号的唯一根因。没有上游签名的旧会话无法凭空补出签名。签名状态默认随进程保存在内存，受 `sessions.ttlMs`、`sessions.maxSessions`、`sessions.maxStateBytes` 限制；配置 `sessions.statePath` 时才随现有状态一起落盘，旧版状态仍可读取。

真实四协议工具双轮验收可运行 `node scripts/audit-provider-metadata.mjs`。默认使用候选引擎并发出付费上游请求，不监听端口、不改宿主路由、不执行工具；只发送合成资料。报告对签名、续传状态做长度和哈希脱敏。可用 `CASA_PROTOCOLS` 选择协议、`CASA_AUDIT_MODEL` 选择 Gemini 模型、`CASA_REPORT_DIR` 指定私有报告目录。

## 从 GitHub 更新后的宿主验收

2026-11-29，用户在现有 MagPie 界面点击更新后，插件卡片显示 `v0.3.2 / 206cf58 / 已是最新`，回环桥的 `packageVersion` 为 `0.3.2`。安装来源为 GitHub，25 个运行文件与发布提交一致。通过现有网关的 Anthropic Messages 入口完成 Carbon 合成 `echo` 双轮：首轮输出完整工具参数，第二轮接收工具结果并回复预期标记。此项是协议层验收，没有声称完成新的 Claude Desktop 界面验收。

该闭环实际发出 3 次上游请求：首轮流式工具缺参，首业务帧前同步重试一次；第二轮直接使用流式。两轮成功响应的输入、输出和缓存字段与插件诊断、MagPie 原生账本一致，归属仍为 `casa` 的 `gemini` 账户。失败尝试的用量保存在诊断 `discarded_usage` 中，不计入成功响应的上下文用量；本次未核对上游账单，因此不能将客户端用量当作包含重试的实际扣费总量。两轮缓存字段为 0，本次短请求不构成缓存折扣验收，也未收到思考签名。

宿主配置在验收前后保持一致：Carbon、Hydrogen 接入插件桥，Neon 保持原 Chat 路由。候选验收 18 次加安装后 3 次，共 21 次上游请求；各场景的通过与失败边界见脱敏报告。

## 官方依据

- [Google 思考签名](https://aistudio.google.com/docs/thought-signatures?generate-content=true)
- [Google Long decode 与 OpenAI 兼容限制](https://aistudio.google.com/docs/long-decode?generate-content=true)
- [MagPie 签名转换实现](https://github.com/yetone/magpie/blob/main/internal/gateway/gemini_signature.go)

通过 MagPie 原有 GitHub 插件更新入口更新本包即可，无需另建供应商或启动第二个网关。
