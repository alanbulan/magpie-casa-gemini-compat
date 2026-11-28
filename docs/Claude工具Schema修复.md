# Claude Desktop 工具 Schema 兼容修复

核验日期：2026-11-28；插件版本：0.2.5；宿主：MagPie 0.1.4572；范围：原 CASA 厂商下的 Gemini 系列。

## 真实故障与原因

Claude Desktop 通过 Anthropic `/v1/messages` 请求 CASA Gemini Neon，MagPie 转换为 Gemini Native 后送入兼容桥。界面显示 `Invalid request / CASA: 工具 JSON Schema 无效 / Status: 400`。

该中文错误由插件本地校验抛出，请求尚未送达 CASA 推理端点。失败请求记录中共有 48 个工具，其中 20 个声明 JSON Schema 2020-12、27 个声明 draft-07，另 1 个未声明版本。旧版只实例化默认 Ajv，无法编译 2020-12 声明，误报合法工具定义无效。此前只覆盖简化工具定义的验收没有发现这一缺陷。

## 修复方式

- 按 `$schema` 使用相应版本的校验器，支持 draft-06、draft-07、2019-09 与 2020-12。未声明时保持 draft-07。
- 保留 `$schema` 与本地 `$defs/$ref`。不同草案中 `items`、`prefixItems`、`unevaluatedProperties` 等关键字按各自语义校验；不通过删除版本声明或关闭校验绕过错误。
- 不把工具的 `$id` 注册成跨请求的全局身份，避免不同工具或更新后的定义发生碰撞。验证器按内容哈希缓存，限制缓存数量。
- 仅在 Schema 节点将 Gemini 大写类型映射为小写。业务属性名、`const/enum/default/examples` 及扩展字段不改写。
- 工具参数与结构化输出使用同一校验入口。无效参数仍阻止发送可执行工具事件。
- 日志增加草案、错误类别、工具索引及工具名哈希，不记录原始定义、工具参数或正文。

## 验证与范围

Node 全部 124 项通过；Bun 针对 Schema、插件契约、原厂商桥的 32 项通过。覆盖四协议 JSON/SSE、混合草案、现代关键字语义、局部引用、重复 `$id`、错误诊断脱敏和无效工具参数阻断。

从失败请求的本地日志读取同一批 48 个工具定义，使用合成短正文请求一次 `Read`，再由测试脚本提供合成 `tool_result`，验证第二轮返回 `SCHEMA_TOOL_OK`。候选代码直接调用 CASA 的 JSON 与 SSE 均通过；没有执行模型生成的文件或命令操作，也没有发送原对话和图片。该测试证明工具定义与协议闭环，不等同于重做用户的完整项目任务。

通过 MagPie 前端的插件“更新”按钮，从 GitHub 安装 0.2.5 / `16d6b2c`；19 个运行与验收文件和仓库字节一致。更新后通过原 `/v1/messages → Gemini Native → 插件 → CASA Chat` 链路复用 48 个工具定义，JSON、SSE 各两轮全部通过。MagPie 账本记录 4 次请求均为 200，仍归属原 `casa / gemini-4-neon` 及原 Gemini 账户，推理强度为 `low`。脱敏数值见 [验收报告](./reports/Claude工具Schema验收.json)。

缓存字段可能来自本地估算，不能把本次测试中的缓存数视为上游折扣账单证据。

## 复测方法

从 GitHub 更新后，默认通过已有本机 MagPie 执行合成 2020-12 工具测试：

```sh
npm run audit:schema
```

需要复用 Claude 本机已记录的工具定义时：

```sh
CASA_SCHEMA_TRANSCRIPT='/绝对路径/Claude会话.jsonl' npm run audit:schema
```

脚本只读取最后一次 `api-request` 引用的 `api-request-shape.tools`。不上传日志文件，不重放正文或图片。不要把会话日志加入公开仓库。`CASA_REPORT_DIR` 可以指定报告目录；`CASA_SCHEMA_ENGINE=1` 可在开发中直接测试候选代码，不安装或启动 MagPie。

## Codex 自动标题问题的边界

同日另查一段已结束的 HTML 会话：桌面数据库中的名称仍为首条提示截断，创建后约半秒写入临时名称。MagPie 记录里只有正文调用，没有该会话的自动标题请求。桌面安装包含自动标题生成与保存逻辑，但现有日志没有记录具体提前退出分支。

因此，合成标题 JSON 测试通过不能代表 Codex 自动总结并保存标题成功。此次 Schema 修复没有改写 Codex 会话名称，也不宣称解决桌面端未触发标题请求的问题。
