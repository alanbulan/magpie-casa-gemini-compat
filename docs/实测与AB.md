# 测试、实测与 A/B

## 离线验证

```sh
npm ci --ignore-scripts
npm test
npm run check:plugin
bun test test/plugin.test.mjs
```

0.2.0 当前 87 项 Node.js 测试通过，其中 27 项插件、桥接和用量测试也在 Bun 中通过。覆盖四协议 JSON/SSE 往返与用量、全量/增量 Responses 历史、Schema 递归排序、命名空间和客户端工具搜索、并行结果顺序、动态头冻结、尾块裁剪、心跳及 502 备用切换、轨道 B 首包门控、取消排队、粘性通道、多轮 k 校准与 Prefix Diff。所有离线测试只使用临时合成配置与假响应，不安装或启动 MagPie，也不请求厂商。

## 2026-11-28 真实工具闭环

通过 `plugin.mjs` 返回的 `auth.loader().fetch` 闭包直连 CASA；每项都是“调用 echo → 校验完整 payload → 回传结果 → 得到成功文本”的两轮闭环。三模型四协议共 12 项通过：

| 模型 | Responses SSE | Chat SSE | Anthropic SSE | Gemini SSE |
| --- | --- | --- | --- | --- |
| gemini-4-carbon | 通过 | 通过 | 通过 | 通过 |
| gemini-4-hydrogen | 通过 | 通过 | 通过 | 通过 |
| gemini-4-neon | 通过 | 通过 | 通过 | 通过 |

报告：[真实工具验收.json](./reports/真实工具验收.json)。上游固定同步整包，客户端出口请求 SSE。测试只包含合成诊断文本，没有把真实对话、工作目录或文件上传到厂商。

这项实测早于最后一轮规范修正；后续 options、免密引用、回包模型字段与边界修正已通过离线测试，未再次发起付费实测。该报告不代表最终发布包已经在 MagPie 内安装和客户端中验收。

## 已复现的原始故障

CASA 的同步 Chat 返回完整工具名与参数。其流式 Chat 在同一工具逻辑中出现不同调用 ID/索引：前一调用带名称但参数为 `{}`，后一调用带实际参数而名称为空或变成 `tool`。插件不猜测合并不同 ID，默认使用轨道 A；即使上游整包异常，Schema 校验也会阻止输出可执行工具事件。

## 缓存 A/B 结果

本次使用约 11.7 万输入 tokens 的固定前缀，超过 8000 tokens 门槛。为降低后续测试开销，脚本现默认改为 1800 行合成前缀，依然按真实首轮 token 数判断是否满足门槛。

| 组别 | 已观察数据 | 结论 |
| --- | --- | --- |
| 同步写、同步读，固定 user | raw 117082 → 117223 → 500 | 观察到隐式缓存尾部计数 |
| 同步写、流式读，固定 user | 首轮 HTTP 524 | 样本不足，无法判断跨轨读取 |
| 流式写、流式读，固定 user | raw 117212 → 117226 → 117239；后两轮原生 cached 均为 116992 | 观察到流式原生缓存计数 |
| 同步、无 user | 首轮 HTTP 524 | 样本不足，无法比较固定 user 的作用 |
| 闲置 TTL | 未采样 | 不推断 TTL |

报告：[缓存AB实测.json](./reports/缓存AB实测.json)。HTTP 524 样本被标记为“样本不足”，不能写成“确定不命中”。同一通道在同步与流式下的 usage 口径存在差异，优先使用上游原生 cached；尾部推算仅用于缺少字段时。

**CASA 当前建议轨道 A。** 即使流式缓存存在，已复现的工具流拆分仍不满足轨道 B 的工具完整性条件。没有据此宣称固定 user 提升命中率、确定 TTL 或所有模型都有同样缓存行为。

## 手动复测

以下脚本会真实调用 CASA 并产生 token 用量，按需要手动执行。它们不安装、启用或启动 MagPie。

```sh
# 一次同步/流式工具故障对比，只使用合成工具
npm run probe

# 三模型、四协议完整两轮工具闭环
npm run smoke

# 单模型四组缓存 A/B
npm run ab
```

| 环境变量 | 作用 |
| --- | --- |
| `CASA_REPORT_DIR` | 报告输出目录；默认 Documents 下按主题保存 |
| `CASA_SMOKE_MODELS` | 逗号分隔的 Gemini 模型，默认 Carbon、Hydrogen、Neon |
| `CASA_AB_MODEL` | A/B Gemini 模型，默认 `gemini-4-carbon` |
| `CASA_AB_PREFIX_LINES` | 合成前缀行数，100～12000，默认 1800；需看实际首轮 >8000 tokens |
| `CASA_AB_TTL_MS` | 可选闲置等待时间，默认不测 TTL |

A/B 测试为每组构造独立前缀，分别连续请求三轮。流式读取请求携带 `include_usage:true`。原生 cached 大于零或 raw 较首轮下降超过 10% 视为观察到命中；首轮失败、成功轮数不足或前缀不足门槛都不能得出否定结论。脚本不把结果写回生产缓存槽位。

要启用轨道 B，至少还需要多个独立冷前缀、不同时间窗口的重复样本、工具名称与参数的完整性、并行调用及中断验证。脚本提出的轨道建议只是这批样本的结论，不能替代厂商行为保证。

## 客户端验收边界

0.1.0 已经从 GitHub 安装并在本机 MagPie 完成四协议工具回合。0.2.0 改用原供应商桥，验收记录见 [统计与正文修复](./统计与正文修复.md)。Codex/Claude Code/Cursor/Cline 的实际界面与长会话自动压缩，仍需按各客户端版本分别观察；协议验收不等于所有客户端全功能认证。

```sh
# 直接通过本机正在运行的 MagPie 验证三 Gemini × 四入口两轮工具调用
CASA_SMOKE_GATEWAY=1 npm run smoke
# 用量字段与内容形状探针，不保存正文
node scripts/diagnose.mjs
```
