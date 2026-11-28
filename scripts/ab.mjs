// 独立 A/B 探针，不经过生产缓存引擎，不更新生产会话快照。
import { mkdir, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { loadConfig, makeCredentialResolver } from '../lib/config.mjs';
import { readSSE } from '../lib/util.mjs';

const config = await loadConfig();
const model = process.env.CASA_AB_MODEL ?? 'gemini-4-carbon';
if (!model.startsWith('gemini-')) throw new Error('A/B 探针只允许 Gemini 系列模型');
const lines = Number(process.env.CASA_AB_PREFIX_LINES ?? 1800);
if (!Number.isSafeInteger(lines) || lines < 100 || lines > 12000) throw new Error('CASA_AB_PREFIX_LINES 必须是 100 到 12000 的整数');
const resolver = makeCredentialResolver();
const nonce = randomUUID();
const prefix = `独立缓存诊断 ${nonce}\n` + Array.from({ length: lines }, (_, i) => `词${i} 固定的缓存诊断内容。`).join('\n');
const results = [], summaries = [];
async function ask(channel, name, stream, user, turn, messages) {
  const credential = await resolver(channel, channel.model ?? model, `${nonce}-${name}`);
  const start = Date.now();
  const body = { model: channel.model ?? model, messages, max_tokens: 32, stream, ...(stream ? { stream_options: { include_usage: true } } : {}), ...(user ? { user } : {}) };
  const res = await fetch(`${credential.baseURL}/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json', ...channel.headers, authorization: `Bearer ${credential.key}` }, body: JSON.stringify(body), signal: AbortSignal.timeout(channel.timeoutMs) });
  if (!res.ok) { await res.body.cancel(); throw new Error(`HTTP ${res.status}`); }
  let usage, text = '';
  if (stream) { for await (const e of readSSE(res)) { if (e.usage) usage = e.usage; text += e.choices?.[0]?.delta?.content ?? ''; } }
  else { const data = await res.json(); usage = data.usage; text = data.choices?.[0]?.message?.content ?? ''; }
  const r = { 通道: channel.id, 组: name, 轮次: turn, 流式: stream, 固定user: !!user, 原始输入tokens: usage?.prompt_tokens, 原生缓存tokens: usage?.prompt_tokens_details?.cached_tokens, 毫秒: Date.now() - start };
  results.push(r); console.log(JSON.stringify(r)); return { r, text };
}
for (const channel of config.channels) {
  const groups = [ ['同步写同步读', [false, false, false], true], ['同步写流式读', [false, true, true], true], ['流式写流式读', [true, true, true], true], ['同步无user', [false, false, false], false] ];
  const groupResults = {};
  for (const [name, streams, sticky] of groups) {
    const messages = [{ role: 'system', content: `${name}\n${prefix}` }, { role: 'user', content: '这是缓存诊断，只回复 好。' }];
    const user = sticky ? `${nonce}-${name}` : undefined;
    groupResults[name] = [];
    for (const [turn, stream] of streams.entries()) {
      try {
        const { r, text } = await ask(channel, name, stream, user, turn + 1, messages); groupResults[name].push(r);
        messages.push({ role: 'assistant', content: text || '好' }, { role: 'user', content: `第${turn + 2}轮，只回复 好。` });
      } catch (e) { const r = { 通道: channel.id, 组: name, 轮次: turn + 1, 错误: e.message }; results.push(r); console.log(JSON.stringify(r)); break; }
    }
  }
  const hit = rows => rows.length >= 2 && rows[0].原始输入tokens > 8000 && rows.slice(1).some(r => r.原生缓存tokens > 0 || r.原始输入tokens < rows[0].原始输入tokens * 0.9);
  const coldCounts = Object.values(groupResults).flatMap(rows => rows[0]?.原始输入tokens ? [rows[0].原始输入tokens] : []);
  const enough = coldCounts.some(n => n > 8000);
  const conclusion = rows => rows.length < 2 ? '样本不足' : rows[0].原始输入tokens <= 8000 ? '冷前缀不足8000tokens' : hit(rows) ? '观察到命中' : '本轮未观察到命中';
  summaries.push({ 通道: channel.id, 冷输入大于8000tokens: enough, 同步缓存: conclusion(groupResults['同步写同步读']), 同步写流式读: conclusion(groupResults['同步写流式读']), 流式写流式读: conclusion(groupResults['流式写流式读']), 无user命中: conclusion(groupResults['同步无user']), 建议: !enough ? '样本不足，保持轨道A' : hit(groupResults['同步写流式读']) && hit(groupResults['流式写流式读']) ? '缓存允许轨道B，但工具流完整性另行验收；当前CASA拆分故障仍要求轨道A' : '轨道A', TTL说明: '默认仅测连续短间隔；设置 CASA_AB_TTL_MS 后另测闲置读，无法推断未采样TTL' });
  const ttl = Number(process.env.CASA_AB_TTL_MS ?? 0);
  if (ttl > 0) {
    const messages = [{ role: 'system', content: `TTL\n${prefix}` }, { role: 'user', content: '只回复 好。' }], user = `${nonce}-TTL`;
    await ask(channel, 'TTL闲置', false, user, 1, messages);
    // 每段不超过 60 秒，命令行可持续显示剩余等待时间。
    let remaining = ttl;
    while (remaining > 0) { console.log(`TTL探针剩余 ${Math.ceil(remaining / 1000)} 秒`); const ms = Math.min(remaining, 30000); await new Promise(r => setTimeout(r, ms)); remaining -= ms; }
    await ask(channel, 'TTL闲置', false, user, 2, messages);
  }
}
const dir = process.env.CASA_REPORT_DIR ?? `${homedir()}/Documents/Mac配置资料/2026-11-28-MagPie工具调用兼容`;
await mkdir(dir, { recursive: true });
await writeFile(`${dir}/缓存AB实测.json`, JSON.stringify({ 日期: new Date().toISOString(), 模型: model, 汇总: summaries, 明细: results }, null, 2));
console.log(JSON.stringify(summaries, null, 2));
