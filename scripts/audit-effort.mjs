// 只向已运行的本机 MagPie 发送合成请求，核对实际 CASA 出站参数及原厂商账本。
// 不创建客户端会话、不执行工具、不启动程序；上游账单的显示另行人工核对。
import { readFile, mkdir, writeFile, stat, open } from 'node:fs/promises';
import { homedir } from 'node:os';
import { randomUUID, randomInt } from 'node:crypto';
import assert from 'node:assert/strict';
import { frames } from '../test/helpers.mjs';

const root = `${process.env.XDG_CONFIG_HOME ?? `${homedir()}/.config`}/magpie`;
const settings = JSON.parse(await readFile(`${root}/settings.json`, 'utf8'));
const gateway = JSON.parse(await readFile(`${root}/gateway.json`, 'utf8'));
const origin = gateway.addr.startsWith('http') ? gateway.addr : `http://${gateway.addr}`;
if (!['127.0.0.1', 'localhost'].includes(new URL(origin).hostname)) throw Error('只连接本机已有 MagPie');
const dir = process.env.CASA_REPORT_DIR ?? `${homedir()}/Documents/Mac配置资料/2026-11-28-MagPie工具调用兼容/升级与推理档位复测`;
await mkdir(dir, { recursive: true, mode: 0o700 });
const logFiles = { diagnostic: `${root}/plugin-work/casa-gemini-compat/diagnostics.jsonl`, usage: `${root}/usage.jsonl` };
const offsets = Object.fromEntries(await Promise.all(Object.entries(logFiles).map(async ([name, file]) => [name, (await stat(file)).size])));
async function rows(name) {
  const file = await open(logFiles[name], 'r');
  try {
    const length = (await file.stat()).size - offsets[name];
    if (length < 0) throw Error('测试期间日志轮转，请重新运行');
    const buffer = Buffer.alloc(length), { bytesRead } = await file.read(buffer, 0, length, offsets[name]);
    return buffer.subarray(0, bytesRead).toString('utf8').split('\n').flatMap(line => { try { return [JSON.parse(line)]; } catch { return []; } });
  } finally { await file.close(); }
}
async function findRow(name, matches) {
  for (let i = 0; i < 30; i++) {
    const found = (await rows(name)).findLast(matches);
    if (found) return found;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw Error(`缺少对应${name === 'diagnostic' ? '插件诊断' : '宿主账本'}`);
}
const cases = [
  { name: 'Carbon-Anthropic-high', model: 'gemini-4-carbon', protocol: 'anthropic', effort: 'high', expected: 'high', stream: false },
  ...['xhigh', 'max'].flatMap(effort => ['responses', 'anthropic'].map(protocol => ({ name: `Neon-${protocol}-${effort}`, model: 'gemini-4-neon', protocol, effort, expected: 'xhigh', stream: true }))),
  { name: 'Neon-chat-xhigh', model: 'gemini-4-neon', protocol: 'chat', effort: 'xhigh', expected: 'xhigh', stream: true },
  { name: 'Neon-gemini-xhigh', model: 'gemini-4-neon', protocol: 'gemini', effort: 'xhigh', expected: 'xhigh', stream: true },
  { name: 'Hydrogen-responses-xhigh', model: 'gemini-4-hydrogen', protocol: 'responses', effort: 'xhigh', expected: 'xhigh', stream: true },
];
const selected = process.env.CASA_AUDIT_CASES?.split(',');
if (selected?.some(n => !cases.some(c => c.name === n))) throw Error('测试用例名称不存在');
const results = [], budgetBase = randomInt(4096, 6000), agent = 'casa-effort-audit';
for (const [i, c] of cases.filter(c => !selected || selected.includes(c.name)).entries()) {
  const start = Date.now(), budget = budgetBase + i, session = randomUUID();
  const prompt = '这是推理参数链路诊断，只回复 EFFORT_OK。', model = `casa/${c.model}`;
  let path, body;
  if (c.protocol === 'responses') { path = '/v1/responses'; body = { model, stream: c.stream, max_output_tokens: budget, reasoning: { effort: c.effort }, input: prompt }; }
  else if (c.protocol === 'anthropic') { path = '/v1/messages'; body = { model, stream: c.stream, max_tokens: budget, thinking: { type: 'adaptive' }, output_config: { effort: c.effort }, messages: [{ role: 'user', content: prompt }] }; }
  else if (c.protocol === 'chat') { path = '/v1/chat/completions'; body = { model, stream: c.stream, max_completion_tokens: budget, reasoning_effort: c.effort, stream_options: { include_usage: true }, messages: [{ role: 'user', content: prompt }] }; }
  else { path = `/v1beta/models/${model}:streamGenerateContent?alt=sse`; body = { contents: [{ role: 'user', parts: [{ text: prompt }] }], generationConfig: { maxOutputTokens: budget, thinkingConfig: { thinkingLevel: c.effort } } }; }
  const result = { 用例: c.name, 模型: c.model, 入口: c.protocol, 请求档位: c.effort, 预期上游档位: c.expected, 开始时间: new Date(start).toISOString() };
  try {
    const response = await fetch(new URL(path, origin), { method: 'POST', headers: { authorization: `Bearer ${settings.lanKey}`, 'content-type': 'application/json', 'anthropic-version': '2023-06-01', 'user-agent': `${agent}/0.2.6`, 'x-session-id': session }, body: JSON.stringify(body), signal: AbortSignal.timeout(180000) });
    const raw = await response.text(), events = c.stream ? frames(raw) : [];
    result.HTTP状态 = response.status;
    assert.equal(response.status, 200); assert.equal(events.some(e => e.error || e.type === 'error'), false, '收到协议错误事件');
    let text, input, output, cached;
    if (c.protocol === 'responses') {
      const done = events.findLast(e => e.type === 'response.completed')?.response;
      assert.ok(done, '缺少 Responses 完成事件');
      text = done.output.filter(x => x.type === 'message').flatMap(x => x.content ?? []).map(x => x.text ?? '').join('');
      input = done.usage.input_tokens; output = done.usage.output_tokens; cached = done.usage.input_tokens_details?.cached_tokens ?? 0;
    } else if (c.protocol === 'anthropic') {
      const data = c.stream ? { content: events.filter(e => e.delta?.type === 'text_delta').map(e => ({ text: e.delta.text })), usage: { ...events.find(e => e.type === 'message_start')?.message.usage, ...events.find(e => e.type === 'message_delta')?.usage }, stop_reason: events.find(e => e.type === 'message_delta')?.delta.stop_reason } : JSON.parse(raw);
      assert.equal(data.stop_reason, 'end_turn');
      text = data.content.map(x => x.text ?? '').join(''); cached = data.usage.cache_read_input_tokens ?? 0;
      input = data.usage.input_tokens + cached + (data.usage.cache_creation_input_tokens ?? 0); output = data.usage.output_tokens;
    } else if (c.protocol === 'chat') {
      assert.equal(events.flatMap(e => e.choices ?? []).findLast(x => x.finish_reason)?.finish_reason, 'stop');
      text = events.flatMap(e => e.choices ?? []).map(x => x.delta?.content ?? '').join('');
      const usage = events.findLast(e => e.usage)?.usage; input = usage?.prompt_tokens; output = usage?.completion_tokens; cached = usage?.prompt_tokens_details?.cached_tokens ?? 0;
    } else {
      assert.equal(events.flatMap(e => e.candidates ?? []).findLast(c => c.finishReason)?.finishReason, 'STOP');
      text = events.flatMap(e => e.candidates ?? []).flatMap(c => c.content?.parts ?? []).filter(p => !p.thought).map(p => p.text ?? '').join('');
      const usage = events.findLast(e => e.usageMetadata)?.usageMetadata; input = usage?.promptTokenCount; output = (usage?.candidatesTokenCount ?? 0) + (usage?.thoughtsTokenCount ?? 0); cached = usage?.cachedContentTokenCount ?? 0;
    }
    assert.ok(text.includes('EFFORT_OK'), '缺少最终合成答复');
    const diagnostic = await findRow('diagnostic', d => Date.parse(d.time) >= start && d.model === c.model && d.requested_max_output_tokens === budget && d.total_input_tokens === input && d.output_tokens === output);
    result.传输模型 = diagnostic.transport_model; result.上游模型 = diagnostic.upstream_model; result.上游档位 = diagnostic.upstream_reasoning_effort;
    assert.equal(diagnostic.upstream_model, c.model); assert.equal(diagnostic.upstream_reasoning_effort, c.expected); assert.equal(diagnostic.upstream_max_tokens, budget);
    const usage = await findRow('usage', u => u.agent === agent && Date.parse(u.t) >= start - 1000 && u.model === c.model && u.out === output && u.in === input - cached);
    assert.equal(usage.status, 200); assert.equal(usage.provider, 'casa'); assert.equal(usage.providerKeyName, 'gemini'); assert.equal(usage.cache_read ?? 0, cached);
    Object.assign(result, { 结果: '通过', 厂商: usage.provider, 账户: usage.providerKeyName, 宿主档位: usage.effort, 输入: input, 缓存读取: cached, 输出: output, 上游尝试数: diagnostic.trace?.length });
  } catch (error) { result.结果 = '失败'; result.错误 = error.message; }
  result.毫秒 = Date.now() - start; results.push(result); console.log(JSON.stringify(result));
  await writeFile(`${dir}/宿主档位验收.json`, JSON.stringify({ 时间: new Date().toISOString(), 说明: '真实合成请求核对本机 MagPie、插件实际出站字段和原厂商用量；不代表供应商账单页面已核对。', 明细: results }, null, 2), { mode: 0o600 });
}
if (results.some(r => r.结果 === '失败')) process.exitCode = 1;
