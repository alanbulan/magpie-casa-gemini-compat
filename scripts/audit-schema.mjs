// 默认走已运行的 MagPie。可选读取本地 Claude 请求形状；仅复用工具定义，正文与图片不发送。
// 工具执行由本脚本提供合成回包，不执行模型请求的命令或读取模型指定的文件。
import { readFile, mkdir, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import assert from 'node:assert/strict';
import { Gateway } from '../lib/engine.mjs';
import { loadConfig, makeCredentialResolver } from '../lib/config.mjs';
import { decodeRequest } from '../lib/adapters.mjs';
import { normalize } from '../lib/prefix.mjs';
import { frames } from '../test/helpers.mjs';

const model = process.env.CASA_AUDIT_MODEL ?? 'gemini-4-neon';
if (!model.startsWith('gemini-')) throw Error('只允许 Gemini 模型');
const effort = process.env.CASA_AUDIT_EFFORT ?? 'low';
if (!['low', 'medium', 'high', 'xhigh', 'max'].includes(effort)) throw Error('推理档位无效');
const root = `${process.env.XDG_CONFIG_HOME ?? `${homedir()}/.config`}/magpie`;
const dir = process.env.CASA_REPORT_DIR ?? `${homedir()}/Documents/Mac配置资料/2026-11-28-MagPie工具调用兼容/Claude工具Schema复测`;
await mkdir(dir, { recursive: true, mode: 0o700 });
let tools = [{ name: 'Read', description: '读取测试文件。', input_schema: { $schema: 'https://json-schema.org/draft/2020-12/schema', type: 'object', properties: { file_path: { type: 'string' } }, required: ['file_path'], additionalProperties: false } }];
if (process.env.CASA_SCHEMA_TRANSCRIPT) {
  const rows = (await readFile(process.env.CASA_SCHEMA_TRANSCRIPT, 'utf8')).split('\n').filter(Boolean).map(JSON.parse);
  const latest = rows.findLast(r => r.type === 'api-request');
  tools = rows.find(r => r.type === 'api-request-shape' && r.shapeHash === latest?.shapeHash)?.shape?.tools;
  if (!tools?.length || !tools.some(t => t.name === 'Read')) throw Error('本地请求形状缺少工具定义或 Read 工具');
}
const config = await loadConfig();
const ir = normalize(decodeRequest({ model, messages: [{ role: 'user', content: '检查定义' }], tools }, 'anthropic'), config);
const dialects = Object.fromEntries([...new Set(tools.map(t => t.input_schema?.$schema ?? '未声明（draft-07）'))].map(d => [d, tools.filter(t => (t.input_schema?.$schema ?? '未声明（draft-07）') === d).length]));
const candidate = process.env.CASA_SCHEMA_ENGINE === '1';
const candidateTrack = process.env.CASA_SCHEMA_TRACK ?? 'sync';
if (!['sync', 'stream'].includes(candidateTrack)) throw Error('候选传输轨道无效');
if (!candidate && candidateTrack !== 'sync') throw Error('轨道切换只允许在独立候选引擎中使用，不改生产配置');
let send;
const diagnostics = [];
if (candidate) {
  for (const channel of config.channels) { channel.track = candidateTrack; channel.streamVerified = candidateTrack === 'stream'; }
  const gateway = await new Gateway({ config, credentialResolver: makeCredentialResolver(root), logger: row => diagnostics.push(row) }).init();
  send = body => gateway.handle(new Request('http://127.0.0.1/v1/messages', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ...body, model }), signal: AbortSignal.timeout(180000) }));
} else {
  const settings = JSON.parse(await readFile(`${root}/settings.json`, 'utf8'));
  const gw = JSON.parse(await readFile(`${root}/gateway.json`, 'utf8'));
  const origin = gw.addr.startsWith('http') ? gw.addr : `http://${gw.addr}`;
  if (!['127.0.0.1', 'localhost'].includes(new URL(origin).hostname)) throw Error('只连接本机 MagPie');
  send = body => fetch(new URL('/v1/messages', origin), { method: 'POST', headers: { authorization: `Bearer ${settings.lanKey}`, 'content-type': 'application/json', 'anthropic-version': '2023-06-01', 'user-agent': 'casa-gemini-schema-audit/0.2.5' }, body: JSON.stringify(body), signal: AbortSignal.timeout(180000) });
}
function parseAnthropic(text, stream) {
  if (!stream) { const data = JSON.parse(text); assert.equal(data.error, undefined); return data; }
  const events = frames(text); assert.equal(events.some(e => e.error || e.type === 'error'), false);
  assert.equal(events[0]?.type, 'message_start'); assert.equal(events.at(-1)?.type, 'message_stop');
  const content = [];
  for (const e of events) {
    if (e.type === 'content_block_start') content[e.index] = { ...e.content_block, json: '' };
    if (e.delta?.type === 'input_json_delta') content[e.index].json += e.delta.partial_json;
    if (e.delta?.type === 'text_delta') content[e.index].text = (content[e.index].text ?? '') + e.delta.text;
  }
  const end = events.find(e => e.type === 'message_delta');
  return { content: content.map(({ json, ...b }) => b.type === 'tool_use' ? { ...b, input: json ? JSON.parse(json) : b.input } : b), stop_reason: end?.delta?.stop_reason, usage: { ...events[0].message?.usage, ...end?.usage } };
}
const report = { 时间: new Date().toISOString(), 插件版本: JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8')).version, 路径: candidate ? '候选代码直接调用 CASA' : '本机 MagPie 原 CASA 路由', 候选轨道: candidate ? candidateTrack : null, 请求档位: effort, 模型: model, 工具总数: tools.length, 规范化通过: ir.tools.length, 草案分布: dialects, 说明: '复用工具定义，使用合成短正文与合成工具结果，不执行工具、不发送原对话或图片。', 明细: [] };
for (const stream of [false, true]) {
  if (process.env.CASA_SCHEMA_MODE && process.env.CASA_SCHEMA_MODE !== (stream ? 'sse' : 'json')) continue;
  const started = Date.now();
  try {
    const body = { model: `casa/${model}`, stream, max_tokens: 2048, tools, tool_choice: { type: 'tool', name: 'Read' }, thinking: { type: 'adaptive' }, output_config: { effort }, messages: [{ role: 'user', content: '这是工具协议测试。只调用 Read 一次，file_path 必须是 /tmp/magpie-schema-audit.txt。收到结果后只回复 SCHEMA_TOOL_OK。' }] };
    const first = await send(body), raw = await first.text(); assert.equal(first.status, 200);
    const one = parseAnthropic(raw, stream), use = one.content.find(c => c.type === 'tool_use');
    assert.equal(one.stop_reason, 'tool_use'); assert.equal(use?.name, 'Read'); assert.equal(use.input.file_path, '/tmp/magpie-schema-audit.txt');
    const next = { ...body, tool_choice: { type: 'none' }, messages: [...body.messages, { role: 'assistant', content: one.content }, { role: 'user', content: [{ type: 'tool_result', tool_use_id: use.id, content: 'SCHEMA_TOOL_OK' }] }] };
    const second = await send(next), rawSecond = await second.text(); assert.equal(second.status, 200);
    const two = parseAnthropic(rawSecond, stream);
    assert.equal(two.stop_reason, 'end_turn'); assert.ok(two.content.some(c => c.text?.includes('SCHEMA_TOOL_OK')));
    report.明细.push({ 模式: stream ? 'SSE' : 'JSON', 结果: '通过', 工具名: use.name, 参数: use.input, 工具回传: 'SCHEMA_TOOL_OK', 首轮用量: one.usage, 续轮用量: two.usage, ...(candidate ? { 上游计量: diagnostics.slice(-2).map(d => ({ 档位: d.upstream_reasoning_effort, 原始输入: d.raw_prompt_tokens, 明确缓存: d.reported_cached_tokens, 缓存证据: d.cache_evidence, 输出: d.output_tokens })) } : {}), 毫秒: Date.now() - started });
  } catch (e) { report.明细.push({ 模式: stream ? 'SSE' : 'JSON', 结果: '失败', 错误: e.message, 毫秒: Date.now() - started }); }
  console.log(JSON.stringify(report.明细.at(-1)));
  await writeFile(`${dir}/工具Schema验收.json`, JSON.stringify(report, null, 2), { mode: 0o600 });
}
if (report.明细.some(r => r.结果 === '失败')) process.exitCode = 1;
