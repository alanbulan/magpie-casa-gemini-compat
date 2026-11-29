// 独立合成实验：比较原站与现有 MagPie；不改配置，不执行工具，不发送原会话。
import { mkdir, readFile, writeFile, stat, open } from 'node:fs/promises';
import { homedir } from 'node:os';
import { randomUUID, createHash } from 'node:crypto';
import { loadConfig, makeCredentialResolver, magpieConfigDir } from '../lib/config.mjs';
import { frames } from '../test/helpers.mjs';

const model = process.env.CASA_AUDIT_MODEL ?? 'gemini-4-carbon';
if (!/^gemini-[\w.-]+$/.test(model)) throw Error('只允许 Gemini 模型');
const root = magpieConfigDir(), config = await loadConfig(), channel = config.channels[0];
const prefixLines = Number(process.env.CASA_AUDIT_PREFIX_LINES ?? 1000);
const rounds = Number(process.env.CASA_AUDIT_ROUNDS ?? 3);
if (!Number.isSafeInteger(prefixLines) || prefixLines < 100 || prefixLines > 5000 || !Number.isSafeInteger(rounds) || rounds < 2 || rounds > 6) throw Error('实验规模超出范围');
const dir = process.env.CASA_REPORT_DIR ?? `${homedir()}/Documents/Mac配置资料/2026-11-29-Carbon缓存未命中复核/合成对照`;
await mkdir(dir, { recursive: true, mode: 0o700 });
let tools = [{ name: 'Read', description: '读取合成测试文件。', input_schema: { type: 'object', properties: { file_path: { type: 'string' } }, required: ['file_path'] } }];
if (process.env.CASA_SCHEMA_TRANSCRIPT) {
  const rows = (await readFile(process.env.CASA_SCHEMA_TRANSCRIPT, 'utf8')).split('\n').filter(Boolean).map(JSON.parse);
  const latest = rows.findLast(r => r.type === 'api-request');
  tools = rows.find(r => r.type === 'api-request-shape' && r.shapeHash === latest?.shapeHash)?.shape?.tools;
  if (!tools?.length) throw Error('缺少工具定义');
}
const settings = JSON.parse(await readFile(`${root}/settings.json`, 'utf8'));
const gw = JSON.parse(await readFile(`${root}/gateway.json`, 'utf8'));
const origin = gw.addr.startsWith('http') ? gw.addr : `http://${gw.addr}`;
if (!['127.0.0.1', 'localhost'].includes(new URL(origin).hostname)) throw Error('只允许现有本机 MagPie');
const diagnosticFile = `${root}/plugin-work/casa-gemini-compat/diagnostics.jsonl`;
const logStart = (await stat(diagnosticFile)).size;
const results = [];
const save = () => writeFile(`${dir}/缓存路径对照.json`, JSON.stringify({ 日期: new Date().toISOString(), 模型: model, 前缀行数: prefixLines, 工具定义数: tools.length, 说明: '原站两组完全相同请求各重复多次；宿主一组逐轮追加实际答复。只有合成正文，工具定义可来自本地客户端，工具不执行。', 明细: results }, null, 2), { mode: 0o600 });
const availableGroups = ['原站无工具固定', '原站带工具固定', '宿主带工具续轮'];
const groups = process.env.CASA_CACHE_GROUPS?.split(',') ?? availableGroups;
if (!groups.length || groups.some(g => !availableGroups.includes(g))) throw Error('实验组无效');
for (const group of groups) {
  const session = randomUUID(), sticky = createHash('sha256').update(session).digest('hex');
  const credential = await makeCredentialResolver()(channel, model, sticky);
  const prefix = `缓存路径独立验收 ${session}\n` + Array.from({ length: prefixLines }, (_, i) => `资料${i}：此行只用于固定前缀缓存实验，编号必须保持不变。`).join('\n');
  const messages = [{ role: 'user', content: '请直接回复 CACHE_PATH_OK，不调用任何工具。' }];
  for (let i = 0; i < rounds; i++) {
    const hosted = group.startsWith('宿主');
    const withTools = group !== '原站无工具固定';
    const body = hosted
      ? { model: `casa/${model}`, system: prefix, messages, tools, max_tokens: 64000, thinking: { type: 'adaptive' }, output_config: { effort: 'high' }, metadata: { user_id: session }, stream: true }
      : { model, ...(withTools ? { tools: tools.map(t => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.input_schema } })) } : {}), messages: [{ role: 'system', content: prefix }, ...messages], user: sticky, max_tokens: 64000, reasoning_effort: 'high', stream: false };
    const wire = JSON.stringify(body), start = Date.now();
    const entry = { 组: group, 轮次: i + 1, 开始时间: new Date(start).toISOString(), 请求字节: Buffer.byteLength(wire), 请求SHA256: createHash('sha256').update(wire).digest('hex') };
    try {
      const response = await fetch(hosted ? `${origin}/v1/messages` : `${credential.baseURL}/chat/completions`, { method: 'POST', headers: hosted
        ? { 'content-type': 'application/json', authorization: `Bearer ${settings.lanKey}`, 'anthropic-version': '2023-06-01', 'x-session-id': session, 'user-agent': 'casa-cache-path-audit/0.2.7' }
        : { 'content-type': 'application/json', ...channel.headers, authorization: `Bearer ${credential.key}` }, body: wire, signal: AbortSignal.timeout(90000) });
      entry.HTTP = response.status;
      const raw = await response.text();
      if (!response.ok) throw Error(`HTTP ${response.status}`);
      let answer;
      if (hosted) {
        const events = frames(raw), startEvent = events.find(e => e.type === 'message_start'), end = events.find(e => e.type === 'message_delta');
        if (events.some(e => e.type === 'error') || events.at(-1)?.type !== 'message_stop') throw Error('缺少有效最终事件');
        entry.客户端用量 = { ...startEvent?.message?.usage, ...end?.usage };
        entry.结束 = end?.delta?.stop_reason;
        answer = events.filter(e => e.delta?.type === 'text_delta').map(e => e.delta.text).join('');
      } else {
        const data = JSON.parse(raw);
        entry.原始用量 = data.usage;
        entry.结束 = data.choices?.[0]?.finish_reason;
        answer = data.choices?.[0]?.message?.content ?? '';
        entry.响应头名称 = [...response.headers.keys()].filter(k => /cache|token|request|model/i.test(k));
      }
      entry.答复标记正确 = answer.trim() === 'CACHE_PATH_OK';
      if (entry.结束 !== (hosted ? 'end_turn' : 'stop')) throw Error('意外结束类型');
      if (hosted) messages.push({ role: 'assistant', content: answer }, { role: 'user', content: `第${i + 2}轮，仍只回复 CACHE_PATH_OK。` });
    } catch (e) { entry.错误 = e.message; }
    entry.完成时间 = new Date().toISOString(); entry.毫秒 = Date.now() - start;
    results.push(entry); await save(); console.log(JSON.stringify(entry));
    if (entry.错误) break;
  }
}
const handle = await open(diagnosticFile, 'r');
try {
  const buffer = Buffer.alloc((await handle.stat()).size - logStart);
  const { bytesRead } = await handle.read(buffer, 0, buffer.length, logStart);
  const rows = buffer.subarray(0, bytesRead).toString('utf8').split('\n').filter(Boolean).map(JSON.parse);
  const selected = results.filter(r => r.组.startsWith('宿主') && !r.错误).map(entry => {
    const matches = rows.filter(r => r.model === model && r.time >= entry.开始时间 && r.time <= entry.完成时间 && r.uncached_tail_tokens === entry.客户端用量.input_tokens && r.cached_tokens === entry.客户端用量.cache_read_input_tokens && r.output_tokens === entry.客户端用量.output_tokens);
    if (matches.length !== 1) return { 轮次: entry.轮次, 错误: '未能唯一关联插件诊断，不纳入其他请求' };
    const row = matches[0];
    return { 轮次: entry.轮次, ...Object.fromEntries(['time', 'protocol', 'track', 'lcp_ratio', 'first_diff_pos', 'raw_prompt_tokens', 'expected_total_tokens', 'cached_tokens', 'total_input_tokens', 'output_tokens', 'cache_status', 'cache_evidence'].map(k => [k, row[k]])) };
  });
  await writeFile(`${dir}/插件诊断.json`, JSON.stringify(selected, null, 2), { mode: 0o600 });
} finally { await handle.close(); }
if (results.some(r => r.错误)) process.exitCode = 1;
