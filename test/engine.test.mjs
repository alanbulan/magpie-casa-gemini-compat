import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { gateway, completion, requestBody, makeRequest, frames, syncConfig } from './helpers.mjs';
import { loadConfig, validateConfig } from '../lib/config.mjs';
import { sse } from '../lib/util.mjs';
import { SessionStore } from '../lib/store.mjs';

for (const protocol of ['responses', 'chat', 'anthropic', 'gemini']) {
  for (const stream of [false, true]) test(`${protocol}: ${stream ? 'SSE' : 'JSON'} 完整工具调用经过统一引擎往返`, async () => {
    const sent = [], logs = [];
    const g = await gateway(async (_url, init) => { sent.push(JSON.parse(init.body)); return Response.json(completion()); }, {}, e => logs.push(e));
    const body = requestBody(protocol, stream); body._stream = stream;
    const res = await g.handle(makeRequest(protocol, body)); assert.equal(res.status, 200);
    const text = await res.text();
    assert.equal(sent[0].stream, false); assert.equal(JSON.stringify(sent[0]).includes('cache_control'), false);
    if (stream) {
      const events = frames(text);
      if (protocol === 'responses') { assert.equal(events[0].type, 'response.created'); assert.equal(events.at(-1).type, 'response.completed'); assert.equal(events.filter(e => e.type === 'response.function_call_arguments.done')[0].arguments, '{"payload":"hello"}'); }
      if (protocol === 'anthropic') { assert.equal(events[0].type, 'message_start'); assert.equal(events.at(-1).type, 'message_stop'); assert.equal(events.find(e => e.delta?.type === 'input_json_delta').delta.partial_json, '{"payload":"hello"}'); }
      if (protocol === 'chat') { assert.ok(text.endsWith('data: [DONE]\n\n')); assert.equal(events.at(-1).usage.prompt_tokens, 1000); }
      if (protocol === 'gemini') assert.equal(events.at(-1).usageMetadata.promptTokenCount, 1000);
    } else assert.ok(JSON.parse(text));
    assert.equal(logs[0].cache_status, 'COLD_START');
  });
}
test('SSE 注释心跳覆盖 502 降级，业务帧不会提前发送', async () => {
  let attempts = 0;
  const config = await syncConfig();
  config.channels.push({ ...config.channels[0], id: '备用Gemini测试通道' });
  const g = await gateway(async () => { attempts++; await delay(40); return attempts === 1 ? new Response('pool down', { status: 502 }) : Response.json(completion()); }, { ...config, heartbeatMs: 10 });
  const res = await g.handle(makeRequest('responses', requestBody('responses', true)));
  const text = await res.text();
  assert.equal(attempts, 2); assert.ok(text.startsWith(': keep-alive\n\n'));
  assert.ok(text.indexOf('event: response.created') > text.lastIndexOf(': keep-alive'));
  assert.equal(frames(text).at(-1).type, 'response.completed');
});
test('400 仅裁剪一次配置尾块并保留前方所有字节', async () => {
  const requests = [];
  const g = await gateway(async (_url, init) => { requests.push(JSON.parse(init.body)); return requests.length === 1 ? new Response('', { status: 400 }) : Response.json(completion(undefined, false)); });
  const body = requestBody('chat'); body.messages.at(-1).content = 'user text\n<codex_goal>auxiliary</codex_goal>';
  const res = await g.handle(makeRequest('chat', body)); assert.equal(res.status, 200); assert.equal(requests.length, 2);
  assert.equal(requests[1].messages.at(-1).content, 'user text'); assert.deepEqual(requests[0].messages.slice(0, -1), requests[1].messages.slice(0, -1));
});
test('400 无匹配尾块时保留用户正文并明确失败', async () => {
  let count = 0; const g = await gateway(async () => { count++; return new Response('', { status: 400 }); });
  assert.equal((await g.handle(makeRequest('chat', requestBody('chat')))).status, 400); assert.equal(count, 1);
});
for (const protocol of ['chat', 'responses', 'anthropic', 'gemini']) test(`${protocol}: 最终上游失败按协议输出错误帧`, async () => {
  const g = await gateway(async () => new Response('', { status: 503 })); const body = requestBody(protocol, true); body._stream = true;
  const events = frames(await (await g.handle(makeRequest(protocol, body))).text()); assert.equal(events.length, 1); assert.ok(events[0].error || events[0].type === 'error');
});
test('Responses 字符串增量恢复历史，全量数组不重复叠加', async () => {
  const requests = [];
  const g = await gateway(async (_url, init) => { requests.push(JSON.parse(init.body)); return Response.json(completion(undefined, false)); });
  const first = await (await g.handle(makeRequest('responses', requestBody('responses')))).json();
  const next = { model: 'gemini-test', prompt_cache_key: 'session', input: 'second', previous_response_id: first.id };
  assert.equal((await g.handle(makeRequest('responses', next))).status, 200); assert.equal(requests[1].messages.length, 4);
  const full = requestBody('responses'); full.previous_response_id = first.id;
  assert.equal((await g.handle(makeRequest('responses', full))).status, 200); assert.equal(requests[2].messages.length, 2);
  assert.equal((await g.handle(makeRequest('responses', { ...next, prompt_cache_key: 'other' }))).status, 400);
});
test('同会话串行保护避免并发冷启动争抢快照', async () => {
  let active = 0, max = 0;
  const g = await gateway(async () => { active++; max = Math.max(max, active); await delay(25); active--; return Response.json(completion()); });
  await Promise.all([1, 2, 3].map(() => g.handle(makeRequest('chat', requestBody('chat')))));
  assert.equal(max, 1); assert.equal(g.store.locks.size, 0);
});
test('轨道 B 首包前门控，首段文本后实时转发并缓冲完整工具 JSON', async () => {
  const config = await loadConfig(); config.channels[0].track = 'stream'; config.channels[0].streamVerified = true;
  const payload = [
    { choices: [{ index: 0, delta: { role: 'assistant' } }] },
    { choices: [{ index: 0, delta: { content: 'hello' } }] },
    { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'c', function: { name: 'echo', arguments: '{"payload":' } }] } }] },
    { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: '"hello"}' } }] } }] },
    { choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 1000, completion_tokens: 10 } },
  ].map(x => sse('', x)).join('') + 'data: [DONE]\n\n';
  let calls = 0;
  const g = await gateway(async () => { calls++; return new Response(payload, { headers: { 'content-type': 'text/event-stream' } }); }, config);
  const events = frames(await (await g.handle(makeRequest('responses', requestBody('responses', true)))).text());
  assert.equal(calls, 1); assert.equal(events.find(e => e.type === 'response.function_call_arguments.delta').delta, '{"payload":"hello"}'); assert.equal(events.at(-1).type, 'response.completed');
});
test('轨道 B 发出文本业务帧后不再切换上游', async () => {
  const config = await loadConfig(); config.channels[0].track = 'stream'; config.channels[0].streamVerified = true;
  let calls = 0; const payload = sse('', { choices: [{ index: 0, delta: { content: 'partial' } }] }) + sse('', { error: { message: 'failed' } });
  const g = await gateway(async () => { calls++; return new Response(payload); }, config);
  const events = frames(await (await g.handle(makeRequest('responses', requestBody('responses', true)))).text());
  assert.equal(calls, 1); assert.equal(events.at(-1).type, 'error'); assert.equal(events.some(e => e.type === 'response.completed'), false);
});
test('CASA 拆分异常调用不产生可执行输出', async () => {
  const data = completion(); data.choices[0].message.tool_calls = [{ id: 'one', function: { name: 'echo', arguments: '{}' } }, { id: 'two', function: { name: 'tool', arguments: '{"payload":"hello"}' } }];
  const g = await gateway(async () => Response.json(data));
  const events = frames(await (await g.handle(makeRequest('responses', requestBody('responses', true)))).text());
  assert.equal(events.length, 1); assert.equal(events[0].type, 'error');
});
for (const protocol of ['responses', 'chat', 'anthropic', 'gemini']) test(`${protocol}: 严格模式拒绝 CASA 跨索引配对编码`, async () => {
  // 2026-11-29 原站复现：合法工具空参数，紧接未声明的 tool 携带实际参数。
  const config = await loadConfig(); config.channels[0].track = 'stream'; config.channels[0].streamVerified = true; config.channels[0].streamToolMode = 'strict';
  const calls = [
    { index: 0, id: '名称调用', function: { name: 'echo', arguments: '' } },
    { index: 0, function: { arguments: '{}' } },
    { index: 1, id: '参数调用', function: { name: 'tool', arguments: '' } },
    { index: 1, function: { arguments: '{"payload":"hello"}' } },
  ];
  const payload = calls.map(call => sse('', { choices: [{ index: 0, delta: { tool_calls: [call] } }] })).join('')
    + sse('', { choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 1000, completion_tokens: 20 } })
    + 'data: [DONE]\n\n';
  const g = await gateway(async () => new Response(payload, { headers: { 'content-type': 'text/event-stream' } }), config);
  const body = requestBody(protocol, true); body._stream = true;
  const events = frames(await (await g.handle(makeRequest(protocol, body))).text());
  // 首条业务帧之前已校验失败；不输出空参数工具、猜测合并或伪造完成。
  assert.equal(events.length, 1);
  assert.ok(events[0].type === 'error' || events[0].error);
});
test('配置拒绝未验收轨道 B、未知字段或无效边界', async () => {
  const cfg = await loadConfig(); assert.throws(() => validateConfig({ ...cfg, unexpected: true }), /配置无效/);
  cfg.channels[0].track = 'stream'; cfg.channels[0].streamVerified = false; assert.throws(() => validateConfig(cfg), /验收/);
});
test('过期会话与 previous_response_id 被清理', async () => {
  const cfg = await loadConfig(); const store = new SessionStore(cfg.sessions); store.slots.set('old', { touched: 0 }); store.responses.set('old', { touched: 0 }); store.prune(); assert.equal(store.slots.size, 0); assert.equal(store.responses.size, 0);
});
