// 仅发送合成前缀；报告只保留用量、内容形状和标记，不记录提示、正文或密钥。
import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { loadConfig, makeCredentialResolver } from '../lib/config.mjs';
import { readSSE } from '../lib/util.mjs';

const model = process.env.CASA_DIAG_MODEL ?? 'gemini-4-neon';
if (!model.startsWith('gemini-')) throw new Error('仅允许 Gemini 系列');
const config = await loadConfig(), channel = config.channels[0];
const credential = await makeCredentialResolver()(channel, model, '独立用量诊断');
const nonce = randomUUID(), results = [];
const prefix = `合成用量诊断 ${nonce}\n` + Array.from({ length: 600 }, (_, i) => `资料${i}：此行只用于固定前缀缓存实验，编号必须保持不变。`).join('\n');
const messages = [{ role: 'system', content: prefix }, { role: 'user', content: '请只回复“好”。' }];
for (const [index, stream] of [false, false, false, true].entries()) {
  const start = Date.now();
  try {
    const body = { model, messages, user: nonce, max_tokens: 768, stream, ...(stream ? { stream_options: { include_usage: true } } : {}) };
    const response = await fetch(`${credential.baseURL}/chat/completions`, { method: 'POST', headers: { ...channel.headers, authorization: `Bearer ${credential.key}`, 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(channel.timeoutMs) });
    if (!response.ok) { await response.body?.cancel(); throw new Error(`HTTP ${response.status}`); }
    let usage, answer = '', finish, reasoningChars = 0, markedThoughts = 0;
    const types = new Set(), fields = new Set();
    function inspect(message) {
      for (const k of Object.keys(message)) fields.add(k);
      reasoningChars += (message.reasoning_content ?? message.reasoning ?? '').length;
      if (message.extra_content?.google?.thought || message.thought) markedThoughts++;
      if (typeof message.content === 'string') { types.add('string'); answer += message.content; }
      else for (const part of message.content ?? []) { types.add(part.type ?? '无类型块'); if (part.thought || part.type === 'thinking' || part.type === 'reasoning') markedThoughts++; answer += part.text ?? ''; }
    }
    if (stream) for await (const e of readSSE(response)) { if (e.usage) usage = e.usage; const c = e.choices?.[0]; if (c?.delta) inspect(c.delta); if (c?.finish_reason) finish = c.finish_reason; }
    else { const data = await response.json(); usage = data.usage; inspect(data.choices?.[0]?.message ?? {}); finish = data.choices?.[0]?.finish_reason; }
    const row = { 轮次: index + 1, 流式: stream, 毫秒: Date.now() - start, 原始用量: usage, 消息字段: [...fields], 内容类型: [...types], 独立推理字符数: reasoningChars, 带推理标记块数: markedThoughts, 正文字符数: answer.length, 正文有推理标签: /^\s*<(think|thinking|thought)>/i.test(answer), 正文有推理标题: /^\s*(?:#{1,6}\s*)?(?:\*\*)?Thinking Process\s*:/i.test(answer), 结束原因: finish };
    results.push(row); console.log(JSON.stringify(row));
    // 诊断的续轮使用固定合成历史，不保存或重放模型的推理内容。
    messages.push({ role: 'assistant', content: '好' }, { role: 'user', content: `第${index + 2}轮，请只回复“好”。` });
  } catch (error) { const row = { 轮次: index + 1, 流式: stream, 错误: error.message }; results.push(row); console.log(JSON.stringify(row)); }
}
const dir = process.env.CASA_REPORT_DIR ?? `${homedir()}/Documents/Mac配置资料/2026-11-28-MagPie工具调用兼容/统计与正文修复`;
await mkdir(dir, { recursive: true, mode: 0o700 });
await writeFile(`${dir}/上游计量与内容形状.json`, JSON.stringify({ 日期: new Date().toISOString(), 模型: model, 明细: results }, null, 2), { mode: 0o600 });
