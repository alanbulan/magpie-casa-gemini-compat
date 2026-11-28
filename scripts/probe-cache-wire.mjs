// 独立直连探针：固定消息、user 与参数，只切换同步/流式，不改生产配置。
import { mkdir, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { randomUUID, createHash } from 'node:crypto';
import { loadConfig, makeCredentialResolver } from '../lib/config.mjs';
import { readSSE } from '../lib/util.mjs';

const model = process.env.CASA_WIRE_MODEL ?? 'gemini-4-neon';
const lines = Number(process.env.CASA_WIRE_PREFIX_LINES ?? 2200);
if (!/^gemini-[a-zA-Z0-9._-]+$/.test(model)) throw new Error('直连探针只允许 Gemini 系列模型');
if (!Number.isSafeInteger(lines) || lines < 100 || lines > 12000) throw new Error('前缀行数必须在 100～12000 之间');
const config = await loadConfig(), channel = config.channels[0];
if (!channel) throw new Error('缺少可测试通道');
const nonce = randomUUID(), user = createHash('sha256').update(nonce).digest('hex');
const credential = await makeCredentialResolver()(channel, model, user);
const prefix = `独立直连缓存验收 ${nonce}\n` + Array.from({ length: lines }, (_, i) => `资料${i}：此行只用于固定前缀缓存实验，编号必须保持不变。`).join('\n');
const messages = [{ role: 'system', content: prefix }, { role: 'user', content: '只回复“好”。' }];
const results = [], sequence = [false, false, false, false, true, true, false, false];
const dir = process.env.CASA_REPORT_DIR ?? `${homedir()}/Documents/Mac配置资料/2026-11-28-MagPie工具调用兼容/上游账单大前缀复测/直连`;
await mkdir(dir, { recursive: true, mode: 0o700 });
const save = () => writeFile(`${dir}/固定请求同步流式对照.json`, JSON.stringify({ 日期: new Date().toISOString(), 模型: model, 前缀行数: lines, 前缀UTF8字节: Buffer.byteLength(prefix), 说明: '同一组合成消息与固定 user；同步请求体逐字节相同，流式仅修改 stream 与 stream_options。此探针不经过 MagPie，不产生宿主用量记录。', 明细: results }, null, 2), { mode: 0o600 });
for (const [index, stream] of sequence.entries()) {
  const body = JSON.stringify({ model, messages, user, max_tokens: 768, stream, ...(stream ? { stream_options: { include_usage: true } } : {}) });
  const start = Date.now(), entry = { 轮次: index + 1, 开始时间: new Date(start).toISOString(), 流式: stream, 请求UTF8字节: Buffer.byteLength(body), 请求SHA256: createHash('sha256').update(body).digest('hex') };
  try {
    const response = await fetch(`${credential.baseURL}/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json', ...channel.headers, authorization: `Bearer ${credential.key}` }, body, signal: AbortSignal.timeout(channel.timeoutMs) });
    entry.状态码 = response.status;
    if (!response.ok) { await response.body?.cancel(); throw new Error(`HTTP ${response.status}`); }
    let usage, text = '', finished = false;
    if (stream) {
      for await (const event of readSSE(response)) {
        if (event.error) throw new Error('上游返回 SSE 错误');
        if (event.usage) usage = event.usage;
        text += event.choices?.[0]?.delta?.content ?? '';
        if (event.choices?.[0]?.finish_reason) finished = true;
      }
    } else {
      const data = await response.json();
      usage = data.usage; text = data.choices?.[0]?.message?.content ?? ''; finished = !!data.choices?.[0]?.finish_reason;
    }
    if (!usage || !finished) throw new Error('缺少最终用量或结束标记');
    entry.原始用量 = usage; entry.答复字符数 = typeof text === 'string' ? text.length : null;
  } catch (error) { entry.错误 = error.name === 'TimeoutError' ? '请求超时' : error.message; }
  entry.完成时间 = new Date().toISOString(); entry.毫秒 = Date.now() - start;
  results.push(entry); await save(); console.log(JSON.stringify(entry));
}
