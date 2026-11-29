// 观察当前 MagPie 的真实正文到达时间，不修改路由或运行插件引擎。
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { readSSE } from '../lib/util.mjs';

const model = process.env.CASA_AUDIT_MODEL ?? 'gemini-4-neon';
if (!/^gemini-[\w.-]+$/.test(model)) throw Error('仅允许 Gemini 模型');
const root = `${homedir()}/.config/magpie`;
const settings = JSON.parse(await readFile(`${root}/settings.json`, 'utf8'));
const gw = JSON.parse(await readFile(`${root}/gateway.json`, 'utf8'));
const origin = gw.addr.startsWith('http') ? gw.addr : `http://${gw.addr}`;
if (!['127.0.0.1', 'localhost'].includes(new URL(origin).hostname)) throw Error('仅访问已有本机 MagPie');
const dir = process.env.CASA_REPORT_DIR ?? `${homedir()}/Documents/Mac配置资料/2026-11-29-MagPie原生链路验收/原生流式`;
await mkdir(dir, { recursive: true, mode: 0o700 });
const start = performance.now(), row = { 模型: model, 正文分片数: 0, 协议: 'Anthropic Messages', 配置上游协议: settings.modelAPIs?.[`casa/${model}`] ?? '自动' };
const textTimes = [], textParts = [];
try {
  const res = await fetch(`${origin}/v1/messages`, {
    method: 'POST', headers: { authorization: `Bearer ${settings.lanKey}`, 'content-type': 'application/json', 'anthropic-version': '2023-06-01' },
    body: JSON.stringify({ model: `casa/${model}`, stream: true, max_tokens: 4096, thinking: { type: 'adaptive' }, output_config: { effort: 'low' }, messages: [{ role: 'user', content: '这是输出时序实验。不要调用工具，不要解释。逐行输出80行，每行为四位递增编号和句子“真实流式数据应在最终完成事件之前分段到达。”，从0001到0080。不得省略，最后另起一行 END_NATIVE_STREAM。' }] }),
    signal: AbortSignal.timeout(120000),
  });
  row.HTTP状态 = res.status;
  if (!res.ok) { await res.body.cancel(); throw Error(`HTTP ${res.status}`); }
  for await (const e of readSSE(res)) {
    if (e.error || e.type === 'error') throw Error('协议错误事件');
    if (e.type === 'message_start') row.用量 = e.message?.usage;
    if (e.delta?.type === 'text_delta' && e.delta.text) { textParts.push(e.delta.text); textTimes.push(Math.round(performance.now() - start)); }
    if (e.type === 'message_delta') { row.结束原因 = e.delta?.stop_reason; row.用量 = { ...row.用量, ...e.usage }; }
    if (e.type === 'message_stop') row.收到结束事件 = true;
  }
  row.正文分片数 = textTimes.length;
  row.首正文毫秒 = textTimes[0]; row.末正文毫秒 = textTimes.at(-1);
  row.正文到达时间桶数 = new Set(textTimes.map(t => Math.floor(t / 100))).size;
  row.完整尾标 = textParts.join('').includes('END_NATIVE_STREAM');
  row.观测到持续分段到达 = row.正文到达时间桶数 >= 3 && row.末正文毫秒 - row.首正文毫秒 > 500;
  row.通过 = !!row.收到结束事件 && row.完整尾标 && row.观测到持续分段到达;
} catch (e) { row.错误 = e.name === 'TimeoutError' ? '超时' : e.message; row.通过 = false; }
row.总毫秒 = Math.round(performance.now() - start);
await writeFile(`${dir}/${model}.json`, JSON.stringify(row, null, 2), { mode: 0o600 });
console.log(JSON.stringify(row));
if (!row.通过) process.exitCode = 1;
