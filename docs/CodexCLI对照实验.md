# 本机 Codex CLI 对照实验

> 2026-11-29 补充：本文的 Chat 路径在单工具链中通过，但后续 Claude Desktop 的同名并行工具暴露了 CASA Chat 流式编码缺陷。当前推荐已改为 [Gemini Native 无插件路径](./无插件原生链路验收.md)。不能用本文的单工具执行结果证明所有并行工具都可用。

日期：2026-11-28。Codex CLI 0.172.0，MagPie 0.1.5037，插件运行代码 0.2.6。

## 真实任务与验收标准

使用已安装的 `codex exec`，临时忽略用户配置并选择实验模型，不写入用户配置。每次建立独立工作目录，放置随机数字与标记、一个求和错误的模块、验证脚本。要求 Codex 真正使用终端工具读取文件，通过 `apply_patch` 修复模块，执行 `node verify.mjs`，写入 `result.json` 并读回核对。

最终判断包括 CLI 退出码、实际工具事件、验证命令结果、磁盘上的随机标记与求和结果。仅输出“完成”不算成功。实验只允许操作生成的目录；采用 workspace-write，关闭多代理和网页搜索，CLI 会话为 ephemeral。

回环观测器仅透传字节、记录事件时间，不转换工具参数和协议。A、B 两组均经过同一个观测器和已运行的 MagPie，没有启动第二个 MagPie。

## 结果

| 模式 | 模型／档位 | 结果 |
| --- | --- | --- |
| A：插件开启，实际轨道 stream | Carbon／high | 两次均在首次工具执行前报“上游工具参数不符合声明的结构” |
| A：插件开启，实际轨道 stream | Neon／xhigh | 第一条终端命令成功；第二轮超过观测器 150 秒请求上限，任务未完成 |
| B：插件关闭，MagPie 使用 Chat，未固定上游名 | Carbon／high、Neon／xhigh | 均 404；路由日志分别发出 `gemini-4-carbon-high`、`gemini-4-neon-xhigh` |
| B2：插件关闭，Chat，固定基础上游模型名 | Carbon／high | 23.654 秒完成；5 条命令成功，1 次补丁修改；实际文件、验证与最终结果正确 |
| B2：插件关闭，Chat，固定基础上游模型名 | Neon／xhigh | 21.528 秒完成；5 条命令成功，1 次补丁修改；实际文件、验证与最终结果正确 |

B2 两模型各 7 轮请求均为 200，未经过插件引擎，MagPie 原 `casa` 厂商与 `gemini` 账户账本均保留。Carbon 观察到 10,240／20,480 缓存 token；Neon 第 2～7 轮均回报 20,480。部分输入总量在轮次间明显跳变，未把它解释成精确成本或保证的缓存稳定性。

以上耗时来自独立任务和当前上游路由，不能用来计算固定性能提升倍数。Carbon 参数错误的具体产生位置仍需额外抓取实际出站 Schema 与原始参数确认；Neon 超时受本次观测器 150 秒上限约束，不能宣称生产链路必然在同一时间失败。

## 结论与配置边界

本批真实客户端结果支持：**Codex 可以经 MagPie 原生 Chat 转换直接调用 CASA 工具，无需本插件参与。** 这不等于 Codex 直接连接 CASA 的 Responses API，也不证明所有客户端和复杂任务都已通过。

单纯关闭插件不够。MagPie 新版的档位模型后缀仍会导致 404，需要将这两个模型的上游名称明确配置为 CASA 基础名，再将模型 API 设为 Chat。测试实际使用：

```sh
magpie model api casa/gemini-4-carbon casa/gemini-4-neon chat
magpie model wire casa/gemini-4-carbon gemini-4-carbon
magpie model wire casa/gemini-4-neon gemini-4-neon
```

这些命令会修改正在运行的路由，不能在未备份或未处理其他模型端点时直接照抄后停用插件。实验期间先把所有原先经过回环桥的 Gemini 模型切到 Chat，再停用插件，避免留下停用后不可达的端点。实验完成后已局部恢复原插件选项、启用状态、三个模型 API 和原上游名称覆盖；供应商地址、密钥未变。

恢复时保留了实验前的实际配置：Carbon、Hydrogen 为 Gemini API，Neon 为 Chat；没有把实验里的模型名覆盖留在生产。额外恢复检查：Carbon 请求返回 200，插件诊断确认轨道已恢复 `sync`。因此，本轮没有默认启用真流式或永久关闭插件。

## 可复测脚本

```sh
# 脚本只测当前路由；不会替你切轨道、关闭插件或改模型 API。
CASA_CODEX_CASE=当前路由 CASA_AUDIT_MODEL=gemini-4-carbon npm run audit:codex
CASA_CODEX_CASE=当前路由 CASA_AUDIT_MODEL=gemini-4-neon npm run audit:codex
```

默认报告在 Documents 的 MagPie 诊断目录。`CASA_REPORT_DIR` 可指定目录，`CASA_CODEX_CAPTURE=1` 可在本地保存合成任务的完整请求和响应事件以便诊断；凭据和请求头不会保存。诊断文件中可能包含工具定义、用户级指令和本地路径，不应公开上传。公开[结果报告](./reports/CodexCLI对照实验.json)仅包含结果和脱敏计数。

插件真流式本轮未通过真实任务验收，当前不建议默认启用。较早的合成工具流通过仅证明对应请求形状正常，不能替代本次客户端实验。
