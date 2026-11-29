# Carbon 工具拆分与 Neon 404

2026-11-29 中午复测，MagPie 0.1.5063。两种错误来自不同环节，不能用“已开启插件”或一次 HTTP 200 代替实际工具验收。

## 插件为什么开启却没有作用

检查时 Carbon、Neon 的模型 API 为 `chat`，请求直接前往 CASA Chat，绕过插件；Hydrogen 为 `gemini`，指向兼容桥。早上验收时三个模型 API 均为 Gemini，具体在哪一步变为 Chat 没有证据，不归因于某位操作者。

0.2.6 的开关只控制插件宿主加载和回环桥监听，供应商端点与每模型 API 独立决定流量。请求 Hook 原先只检查桥能启动就报告 `ready`，没有确认模型 API 与端点，容易误导使用者。这是插件的配置诊断缺口。

MagPie 的异步 `onRequest` Hook 不允许改模型、`stream`、工具或工具选择；修改会回滚，Hook 也不能拦截并代发响应。因此本插件通过原 CASA 的 Gemini 回环端点进入统一引擎，保留原厂商统计。它不是可对所有上游连接自动接管的网络拦截器。

**0.2.7 增加只读路由自检：** 启动时及相关请求前检查 Gemini 模型 API、实际 Gemini 地址和端口。旁路模型报告 `unbound` 并通过宿主显示中文提醒；正确配置才报告 `ready`。配置变化时更新本地 `route-status.json`，不保存正文、密钥或会话标识。提醒按配置状态去重，Hook 不改请求或宿主设置。路由组和客户端别名不会被猜测为 CASA 模型。

可运行 `npm run check:route` 检查已安装配置。脚本只读配置、探测现有本地桥，不启动服务，不调用上游。`ready` 表示桥接配置就绪；上游可用性和缓存需真实请求另行验证。

## Carbon 的实际故障与修复

Claude Desktop 原记录中出现 `Read({})`、`Write({})`，实际参数被送给未声明的 `tool`，导致必填参数缺失和工具不存在。

绕过 MagPie 和插件，直接请求 CASA Chat 真流式也复现：

```json
[
  {"name":"Read","arguments":"{}"},
  {"name":"tool","arguments":"{\"file_path\":\"/tmp/audit-a.json\"}"}
]
```

要求同名 `Read` 三次，原站返回六次上述拆分调用。同步整包则正常。没有猜测拼接不同调用 ID；继续使用同步轨道，并补充四协议流式回归用例，确认异常拆分只产生错误、不输出可执行工具。

仅将 Carbon 的模型 API 从 Chat 改为 Gemini，沿用已经从 GitHub 安装的同步桥，其他模型 API、供应商与密钥未改。恢复后的结果：

| 验收 | 结果 |
| --- | --- |
| Claude 的 35 个真实工具定义，合成任务 | 直接同步引擎、本机 MagPie 两轮调用与结果回传均通过 |
| Claude Desktop 真实任务 | Read 4 次、Edit 1 次、Write 1 次、Bash 1 次，零工具错误；修改后的程序和结果文件独立核验通过 |
| Claude 自动标题 | 自动生成“Carbon 同步桥修复验收”，没有手工改名 |
| Codex CLI 0.172.0 真实任务 | 6 轮完成、3 次命令、2 个文件修改事件，文件内容和运行验证正确，无 CLI 错误 |

截图中的英文被 Codex 会话记录为可见 `commentary`。当时 Carbon 直连 Chat，插件没有处理该内容。当前同步桥 CLI 实测未复现；不能保证上游以后不再将内部文字混入普通正文，也没有按英文词句猜测删除用户可见内容。Codex Desktop 自动标题不在本轮验证范围。

原失败会话已经包含错误工具历史，修复验收使用全新合成会话。旧错误记录不会被删除；继续旧会话的结果不等于本次新会话验收结果。

## Neon 的 404

使用同一 CASA Gemini 账户直接请求：

| 接口 / 模型 | 结果 |
| --- | --- |
| Chat / gemini-4-neon | 404，Resource not found |
| Gemini Native / gemini-4-neon | 404，Model "gemini-4-neon" is not supported by any configured account in this group |
| Chat / gemini-4-neon-xhigh | 404，Resource not found |
| Chat 模型列表 | 仍列出 Neon 及其档位别名 |

这是当前账户组在原站无法执行 Neon 的证据，列表存在不代表可调用。插件无法创建 CASA 侧的模型资源或授权，不能用重装插件解决，也没有把 Neon 偷换成 Carbon/Hydrogen。需要 CASA 恢复该账户组的 Neon 通道；本轮未联系厂商。

## 用量与范围

这次 Carbon 同步 CLI 后续轮原始输入降为 659、512、379、222、465 token，插件估算命中；这是尾部计数的观察证据，上游未给明确缓存字段，也未核对本轮账单，不能称作精确缓存计费。它不推翻早上八轮没有观察到命中的记录。

完整脱敏数据见 [复测数据](./reports/Carbon工具拆分与Neon404复测.json)。0.2.7 只增加路由诊断与提醒，不更换工具转换、缓存校准或流式实现。

## 0.2.7 安装后复核

用户完成 GitHub 更新后，已核实本机包版本为 `0.2.7`，安装来源标记指向发布提交 `bd8e5de`，入口、Hook、运行时、路由检查与配置文件均与发布源码一致。当前宿主生成的路由状态中，Carbon、Hydrogen 为 `ready`；Neon 仍为 Chat，明确报告 `unbound / api_bypasses_bridge`。本次复核没有修改 Neon 路由。

从已安装包运行验收脚本，复用 Claude 的 35 个工具定义、使用合成正文，经现有 MagPie 发起 Anthropic SSE 两轮请求：`Read` 的必填参数正确，回传后得到 `SCHEMA_TOOL_OK`，耗时约 8.5 秒。插件诊断确认两轮均为 Carbon、`high`、`sync`，分别以 `tool_calls`、`stop` 结束。此前的 Claude Desktop 真实文件操作和 Codex CLI 六轮验收发生在 0.2.6 恢复正确路由后，未将它们冒充为 0.2.7 的整套重测。

本次短请求没有确认缓存命中；只读路由检查仍因 Neon 旁路返回非零状态，这是检测结果，不是安装失败。已验证状态文件及真实请求经过新插件，未单独验收提醒弹窗的可见性。Neon 的上游 404 仍需原站恢复。

后续核对上游账单已更正缓存结论：这次 795 普通输入的请求实际有 15,360 个缓存 token，本地冷启动没有识别；这里“没有确认”是安装时证据范围，不代表实际未命中。另两笔约 8.4 万输入则确认上游缓存为零，见 [缓存漏报与上游未命中](./Carbon缓存漏报与上游未命中.md)。
