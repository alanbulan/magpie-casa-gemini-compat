// 通过现有 MagPie 发合成长前缀，逐轮比对响应、插件诊断和宿主原生账本。
import { readFile, mkdir, writeFile, open, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
import { frames } from '../test/helpers.mjs';

const root = `${process.env.XDG_CONFIG_HOME ?? `${homedir()}/.config`}/magpie`;
const settings = JSON.parse(await readFile(`${root}/settings.json`, 'utf8'));
const gw = JSON.parse(await readFile(`${root}/gateway.json`, 'utf8'));
const origin = gw.addr.startsWith('http') ? gw.addr : `http://${gw.addr}`;
if (!['127.0.0.1', 'localhost'].includes(new URL(origin).hostname)) throw new Error('只允许连接本机已有 MagPie');
const model = process.env.CASA_AUDIT_MODEL ?? 'gemini-4-neon';
if (!/^gemini-[a-zA-Z0-9._-]+$/.test(model)) throw new Error('对账脚本只允许 Gemini 系列模型');
const prefixLines = Number(process.env.CASA_AUDIT_PREFIX_LINES ?? 600);
const rounds = Number(process.env.CASA_AUDIT_ROUNDS ?? 4);
if (!Number.isSafeInteger(prefixLines) || prefixLines < 100 || prefixLines > 12000) throw new Error('前缀行数必须在 100～12000 之间');
if (!Number.isSafeInteger(rounds) || rounds < 2 || rounds > 12) throw new Error('测试轮数必须在 2～12 之间');
const nonce = randomUUID(), agent = 'casa-cache-audit';
const prefix = `独立宿主缓存验收 ${nonce}\n` + Array.from({ length: prefixLines }, (_, i) => `资料${i}：此行只用于固定前缀缓存实验，编号必须保持不变。`).join('\n');
const input = [{ role: 'user', content: '只回复“好”。' }], results = [];
// 只读测试开始后追加的记录，避免每轮载入整个宿主历史账本。
const usageFile = `${root}/usage.jsonl`, diagnosticFile = `${root}/plugin-work/casa-gemini-compat/diagnostics.jsonl`;
const offsets = new Map(await Promise.all([usageFile, diagnosticFile].map(async file => [file, (await stat(file)).size])));
const lines = async file => {
  const handle = await open(file, 'r');
  try {
    const size = (await handle.stat()).size, offset = offsets.get(file);
    if (size < offset) throw new Error('测试期间日志发生轮转，请重新运行对账');
    const buffer = Buffer.alloc(size - offset);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, offset);
    return buffer.subarray(0, bytesRead).toString('utf8').split('\n').flatMap(l => { try { return [JSON.parse(l)]; } catch { return []; } });
  } finally { await handle.close(); }
};
const dir = process.env.CASA_REPORT_DIR ?? `${homedir()}/Documents/Mac配置资料/2026-11-28-MagPie工具调用兼容/统计与正文修复`;
await mkdir(dir, { recursive: true, mode: 0o700 });
const save = () => writeFile(`${dir}/宿主长前缀三层对账.json`, JSON.stringify({ 日期: new Date().toISOString(), 模型: model, 前缀行数: prefixLines, 前缀UTF8字节: Buffer.byteLength(prefix), 计划轮数: rounds, 明细: results }, null, 2), { mode: 0o600 });
console.log(JSON.stringify({ 模型: model, 前缀行数: prefixLines, 前缀UTF8字节: Buffer.byteLength(prefix), 计划轮数: rounds }));
for (let i = 0; i < rounds; i++) {
  const since = new Date().toISOString(), start = Date.now();
  const response = await fetch(`${origin}/v1/responses`, { method: 'POST', headers: { authorization: `Bearer ${settings.lanKey}`, 'content-type': 'application/json', 'user-agent': `${agent}/0.2.3`, 'x-session-id': nonce }, body: JSON.stringify({ model: `casa/${model}`, stream: true, instructions: prefix, prompt_cache_key: nonce, input, max_output_tokens: 768 }), signal: AbortSignal.timeout(240000) });
  assert.equal(response.status, 200);
  const events = frames(await response.text()), completed = events.find(e => e.type === 'response.completed')?.response;
  assert.ok(completed, '缺少最终完成事件');
  const usage = completed.usage;
  let diagnostic;
  for (let n = 0; n < 30; n++) {
    const logs = (await lines(diagnosticFile)).filter(l => l.time >= since && l.model === model && !l.error);
    diagnostic = logs.findLast(l => l.total_input_tokens === usage.input_tokens && l.output_tokens === usage.output_tokens);
    if (diagnostic) break;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  assert.ok(diagnostic, '未找到对应插件诊断');
  let row;
  for (let n = 0; n < 20; n++) {
    row = (await lines(usageFile)).findLast(l => l.agent === agent && Date.parse(l.t) >= start - 1000 && l.model === model);
    if (row) break;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  assert.ok(row, '未找到原生账本记录');
  assert.equal(row.provider, 'casa'); assert.equal(row.providerKeyName, 'gemini'); assert.equal(row.req, `casa/${model}`);
  assert.equal(row.in, usage.input_tokens - usage.input_tokens_details.cached_tokens);
  assert.equal(row.cache_read, usage.input_tokens_details.cached_tokens); assert.equal(row.out, usage.output_tokens);
  assert.equal(row.in, diagnostic.uncached_tail_tokens); assert.equal(row.cache_read, diagnostic.cached_tokens);
  const result = { 轮次: i + 1, 开始时间: since, 完成时间: new Date().toISOString(), 毫秒: Date.now() - start, 原始输入: diagnostic.raw_prompt_tokens, 上游明确缓存: diagnostic.reported_cached_tokens, 校准总输入: usage.input_tokens, 未缓存输入: row.in, 缓存读取: row.cache_read, 输出: row.out, 缓存证据: diagnostic.cache_evidence, 缓存状态: diagnostic.cache_status, 前缀比例: diagnostic.lcp_ratio, 重试轨迹: diagnostic.trace, 厂商: row.provider, 账户: row.providerKeyName, 请求模型: row.req, 对账: '三层一致', 请求时间: row.t };
  results.push(result); await save(); console.log(JSON.stringify(result));
  const answer = completed.output?.filter(item => item.type === 'message').flatMap(item => item.content ?? []).filter(item => item.type === 'output_text').map(item => item.text).join('') ?? '';
  assert.ok(answer, '缺少可回填的真实最终答复');
  input.push({ role: 'assistant', content: answer }, { role: 'user', content: `第${i + 2}轮，只回复“好”。` });
}
