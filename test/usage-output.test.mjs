import test from 'node:test';
import assert from 'node:assert/strict';
import { OutputFilter, contentParts } from '../lib/output.mjs';
import { readUsage } from '../lib/usage.mjs';
import { usageFor } from '../lib/encoders.mjs';
import { gateway, completion, makeRequest, requestBody, frames } from './helpers.mjs';
import { decodeRequest } from '../lib/adapters.mjs';
import { loadConfig } from '../lib/config.mjs';
import { sse } from '../lib/util.mjs';

test('四协议用量可还原 MagPie 的净输入、缓存、总输出，推理不重复相加', () => {
  const usage = { cached: 900, tail: 100, output: 80, reasoning: 60 };
  const a = usageFor('anthropic', usage), r = usageFor('responses', usage), c = usageFor('chat', usage), g = usageFor('gemini', usage);
  assert.equal(a.input_tokens, 100); assert.equal(a.cache_read_input_tokens, 900); assert.equal(a.output_tokens, 80);
  assert.equal(r.input_tokens - r.input_tokens_details.cached_tokens, 100); assert.equal(r.output_tokens_details.reasoning_tokens, 60); assert.equal(r.total_tokens, 1080);
  assert.equal(c.prompt_tokens - c.prompt_tokens_details.cached_tokens, 100); assert.equal(c.completion_tokens_details.reasoning_tokens, 60);
  assert.equal(g.promptTokenCount - g.cachedContentTokenCount, 100); assert.equal(g.candidatesTokenCount, 20); assert.equal(g.thoughtsTokenCount, 60); assert.equal(g.totalTokenCount, 1080);
});
test('原生缓存别名、缺失与明确零分别处理；非法计数拒绝', () => {
  assert.deepEqual(readUsage({ prompt_tokens: 1000, completion_tokens: 80, reasoning_tokens: 60, cached_tokens: 900 }), { prompt: 1000, output: 80, reasoning: 60, reportedCached: 900 });
  assert.equal(readUsage({ prompt_tokens: 1000 }).reportedCached, undefined);
  assert.equal(readUsage({ prompt_tokens: 1000, prompt_tokens_details: { cached_tokens: 0 } }).reportedCached, 0);
  assert.equal(readUsage({ prompt_tokens: 1000, prompt_tokens_details: { cached_tokens: 0 }, cached_tokens: 900 }).reportedCached, 900);
  for (const raw of [{ prompt_tokens: -1 }, { prompt_tokens: 5, completion_tokens: 2, reasoning_tokens: 3 }, { prompt_tokens: 5, cached_tokens: 6 }, { prompt_tokens: 1, cached_tokens: NaN }]) assert.throws(() => readUsage(raw));
});
test('结构化推理不拼入正文，包括 Google extra_content.thought', () => {
  assert.deepEqual(contentParts({ content: [{ type: 'text', text: '答案' }, { type: 'thinking', thinking: '隐藏甲' }, { text: '隐藏乙', thought: true }, { type: 'reasoning', text: '隐藏丙' }] }), { text: '答案', reasoning: '隐藏甲隐藏乙隐藏丙' });
  assert.deepEqual(contentParts({ content: '隐藏', extra_content: { google: { thought: true } } }), { text: '', reasoning: '隐藏' });
});
test('推理标签跨任意切块仍隔离，保留代码内的闭标签和正常答复', () => {
  const sample = '<think>隐藏\n```xml\n</think>\n```\n隐藏</think>答案';
  for (let n = 1; n < 20; n++) {
    let sent = ''; const f = new OutputFilter(text => sent += text);
    for (let i = 0; i < sample.length; i += n) f.push(sample.slice(i, i + n));
    f.finish(); assert.equal(sent, '答案'); assert.ok(f.reasoning.includes('隐藏'));
  }
  for (const text of ['请解释 Thinking Process: 的含义', '```xml\n<think>例子</think>\n```', '这是 <thinking> 字符串']) { const f = new OutputFilter(); f.push(text); f.finish(); assert.equal(f.text, text); }
});
test('截图式推理前言仅在明确 Final Answer 边界后显示答案，没有答案明确报错', () => {
  const f = new OutputFilter();
  for (const s of ['Thin', 'king Process:\n1. 内部分析', '\nFinal Answer:\n', '正常回答']) f.push(s);
  f.finish(); assert.equal(f.text, '正常回答');
  const bad = new OutputFilter(); bad.push('Thinking Process:\n1. 内部分析'); assert.throws(() => bad.finish(), /缺少/); assert.equal(bad.text, '');
});
for (const protocol of ['responses', 'chat', 'anthropic', 'gemini']) for (const stream of [false, true]) test(`${protocol} ${stream ? 'SSE' : 'JSON'} 真实形状模拟：正文无推理，计量保留`, async () => {
  const data = completion({ prompt_tokens: 1000, prompt_tokens_details: { cached_tokens: 900 }, completion_tokens: 80, completion_tokens_details: { reasoning_tokens: 60 } }, false);
  data.choices[0].message.content = [{ type: 'thinking', thinking: '隐藏块' }, { type: 'text', text: '<think>隐藏前缀</think>正常答案' }];
  const logs = [], g = await gateway(async () => Response.json(data), {}, e => logs.push(e));
  const body = requestBody(protocol, stream); body._stream = stream;
  const res = await g.handle(makeRequest(protocol, body)), text = await res.text();
  assert.equal(text.includes('隐藏'), false); assert.ok(text.includes('正常答案')); assert.equal(logs[0].reasoning_tokens, 60); assert.equal(logs[0].cache_evidence, 'reported'); assert.equal(logs[0].uncached_tail_tokens, 100);
});
test('轨道 B 被标记的推理片段不会成为首个正文事件', async () => {
  const config = await loadConfig(); config.channels[0].track = 'stream'; config.channels[0].streamVerified = true;
  const chunks = [ { choices: [{ delta: { content: '隐藏', extra_content: { google: { thought: true } } } }] }, { choices: [{ delta: { content: '<thi' } }] }, { choices: [{ delta: { content: 'nk>隐藏二</think>答案' } }] }, { choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 1000, completion_tokens: 20 } } ];
  const g = await gateway(async () => new Response(chunks.map(c => sse('', c)).join('')), config);
  const text = await (await g.handle(makeRequest('responses', requestBody('responses', true)))).text();
  assert.equal(text.includes('隐藏'), false); assert.equal(frames(text).find(e => e.type === 'response.output_text.delta').delta, '答案');
});
test('宿主会话头为备用指纹，显式会话键优先', () => {
  const b = { model: 'gemini-test', messages: [{ role: 'user', content: '你好' }] };
  assert.equal(decodeRequest(b, 'chat', new Headers({ 'x-magpie-session': 'native' }), 'http://local/v1/chat/completions').explicitKey, 'native');
  assert.equal(decodeRequest({ ...b, user: 'explicit' }, 'chat', new Headers({ 'x-magpie-session': 'native' }), 'http://local/v1/chat/completions').explicitKey, 'explicit');
});
