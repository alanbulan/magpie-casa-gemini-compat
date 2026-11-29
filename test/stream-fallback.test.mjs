import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { gateway, completion, requestBody, makeRequest, frames } from './helpers.mjs';
import { loadConfig, validateConfig } from '../lib/config.mjs';
// 此套专门验证关闭同名 JSON 兼容后的兜底边界。
async function fallbackConfig() { const c = await loadConfig(); c.channels[0].streamToolMode = 'strict'; return c; }
import { sse } from '../lib/util.mjs';

// 真实上游形状：同名三次调用被错误编码为同一 index 的三个完整 JSON。
function brokenStream(prefix = '') {
  const calls = [{ index: 0, id: 'bad-call', function: { name: 'echo', arguments: '' } },
    ...['a', 'b', 'c'].map(payload => ({ index: 0, function: { arguments: JSON.stringify({ payload }) } }))];
  return new Response(prefix + calls.map(c => sse('', { choices: [{ index: 0, delta: { tool_calls: [c] } }] })).join('')
    + sse('', { choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 90000, completion_tokens: 70 } }) + 'data: [DONE]\n\n');
}
function fixed() {
  const data = completion(); data.choices[0].message.content = null;
  data.choices[0].message.tool_calls = ['a', 'b', 'c'].map(payload => ({ id: `good-${payload}`, type: 'function', function: { name: 'echo', arguments: JSON.stringify({ payload }) } }));
  return data;
}
function callsIn(text, protocol, stream) {
  const es = stream ? frames(text) : [JSON.parse(text)];
  if (protocol === 'responses') return (stream ? es.find(e => e.type === 'response.completed')?.response : es[0])?.output.filter(x => x.type === 'function_call') ?? [];
  if (protocol === 'anthropic') return stream ? es.filter(e => e.content_block?.type === 'tool_use') : es[0].content.filter(x => x.type === 'tool_use');
  if (protocol === 'chat') return es.flatMap(e => e.choices ?? []).flatMap(c => (stream ? c.delta : c.message)?.tool_calls ?? []);
  return es.flatMap(e => e.candidates ?? []).flatMap(c => c.content?.parts ?? []).filter(p => p.functionCall);
}
function withoutTransport(body) { const { stream, stream_options, ...rest } = body; return JSON.stringify(rest); }

for (const protocol of ['responses', 'chat', 'anthropic', 'gemini']) for (const stream of [false, true]) {
  test(`${protocol}/${stream ? 'SSE' : 'JSON'} 默认真流式异常仅回退一次同步，保留请求正文并交付三个独立工具`, async () => {
    const cfg = await fallbackConfig(), sent = [], logs = []; cfg.heartbeatMs = 5;
    assert.equal(cfg.channels[0].track, 'stream'); assert.equal(cfg.channels[0].streamVerified, true);
    assert.equal(cfg.channels[0].toolRetryTrack, 'sync');
    const g = await gateway(async (_url, init) => {
      sent.push({ body: JSON.parse(init.body), headers: init.headers });
      await delay(20);
      return sent.length === 1 ? brokenStream() : Response.json(fixed());
    }, cfg, e => logs.push(e));
    const b = { ...requestBody(protocol, stream), _stream: stream };
    const res = await g.handle(makeRequest(protocol, b)), text = await res.text();
    assert.equal(res.status, 200); assert.equal(sent.length, 2);
    assert.deepEqual(sent.map(s => s.body.stream), [true, false]);
    assert.deepEqual(sent[0].body.stream_options, { include_usage: true });
    assert.equal('stream_options' in sent[1].body, false);
    assert.equal(withoutTransport(sent[0].body), withoutTransport(sent[1].body));
    assert.deepEqual(sent[0].headers, sent[1].headers);
    assert.equal(callsIn(text, protocol, stream).length, 3);
    assert.equal(text.includes('bad-call'), false);
    if (stream) {
      assert.ok(text.startsWith(': keep-alive'));
      assert.ok(text.lastIndexOf(': keep-alive') < text.indexOf('data:'));
      assert.equal(frames(text).some(e => e.type === 'error' || e.error), false);
    }
    assert.equal(logs[0].action, 'retry_tool_call_sync'); assert.equal(logs[0].tool_issue, 'invalid_arguments_json');
    assert.equal(logs[0].track, 'stream'); assert.equal(logs[0].discarded_usage.raw_prompt_tokens, 90000);
    const last = logs.at(-1); assert.equal(last.track, 'sync'); assert.equal(last.total_input_tokens, 1000);
    assert.deepEqual(last.trace.filter(e => e.status === 200).map(e => e.track), ['stream', 'sync']);
    assert.equal(g.store.slots.size, 1);
    assert.equal(JSON.parse([...g.store.slots.values()][0].bytes).stream, false);
  });
}

test('默认正文在上游完成前真实到达，下轮仍优先流式', async () => {
  const cfg = await fallbackConfig(), sent = [], logs = [];
  let finish;
  const gate = new Promise(resolve => { finish = resolve; });
  const g = await gateway(async (_url, init) => {
    const b = JSON.parse(init.body); sent.push(b.stream);
    if (sent.length === 1) return brokenStream();
    if (sent.length === 2) return Response.json(fixed());
    return new Response(new ReadableStream({ async start(c) {
      c.enqueue(new TextEncoder().encode(sse('', { choices: [{ index: 0, delta: { content: '第一段真实正文' } }] })));
      await gate;
      c.enqueue(new TextEncoder().encode(sse('', { choices: [{ index: 0, delta: { content: '第二段' }, finish_reason: 'stop' }], usage: { prompt_tokens: 1000, completion_tokens: 10 } })));
      c.close();
    } }));
  }, cfg, e => logs.push(e));
  await (await g.handle(makeRequest('chat', requestBody('chat')))).text();
  const response = await g.handle(makeRequest('responses', requestBody('responses', true)));
  const reader = response.body.getReader(), decoder = new TextDecoder(); let text = '';
  try {
    while (!text.includes('第一段真实正文')) {
      const value = await reader.read(); assert.equal(value.done, false); text += decoder.decode(value.value);
    }
    assert.equal(text.includes('response.completed'), false); assert.equal(logs.length, 2);
    finish();
    for (;;) { const v = await reader.read(); if (v.done) break; text += decoder.decode(v.value); }
    assert.ok(text.includes('第二段')); assert.ok(text.includes('response.completed'));
    assert.deepEqual(sent, [true, false, true]); assert.equal(logs.at(-1).track, 'stream');
  } finally { finish(); await reader.cancel(); }
});

test('同步兜底也失败只发错误，不继续重试或写入会话', async () => {
  const cfg = await fallbackConfig(); let count = 0; const logs = [];
  const g = await gateway(async () => {
    if (++count === 1) return brokenStream();
    const data = fixed(); data.choices[0].message.tool_calls[0].function.arguments = '{}'; return Response.json(data);
  }, cfg, e => logs.push(e));
  const es = frames(await (await g.handle(makeRequest('responses', requestBody('responses', true)))).text());
  assert.equal(count, 2); assert.equal(es.length, 1); assert.equal(es[0].type, 'error');
  assert.equal(logs[1].action, 'tool_retry_exhausted'); assert.equal(logs[1].track, 'sync');
  assert.equal(g.store.slots.size, 0); assert.equal(g.store.responses.size, 0);
});

test('默认真流式输出正文后不允许同步重放；取消同样禁止兜底', async () => {
  for (const cancelled of [false, true]) {
    const cfg = await fallbackConfig(), abort = new AbortController(); let count = 0;
    const logs = [], prefix = cancelled ? '' : sse('', { choices: [{ index: 0, delta: { content: '已经显示' } }] });
    const g = await gateway(async () => { count++; return brokenStream(prefix); }, cfg, e => { logs.push(e); if (cancelled && e.event === 'tool_call_rejected') abort.abort(); });
    await (await g.handle(makeRequest('responses', requestBody('responses', true), abort.signal))).text();
    assert.equal(count, 1); assert.equal(g.store.slots.size, 0);
    if (!cancelled) assert.equal(logs[0].action, 'stop_after_output');
  }
});

test('旧配置未指定回退模式仍同轨重试，关闭重试同时关闭同步兜底', async () => {
  for (const mode of ['same', undefined, 'disabled']) {
    const cfg = await fallbackConfig(), sent = [];
    if (mode === undefined) delete cfg.channels[0].toolRetryTrack;
    else if (mode === 'disabled') cfg.channels[0].toolCallRetries = 0;
    else cfg.channels[0].toolRetryTrack = mode;
    const g = await gateway(async (_url, init) => { sent.push(JSON.parse(init.body).stream); return brokenStream(); }, cfg);
    assert.equal((await g.handle(makeRequest('chat', requestBody('chat')))).status, 502);
    assert.deepEqual(sent, mode === 'disabled' ? [true] : [true, true]);
  }
  const cfg = await fallbackConfig(); cfg.channels[0].toolRetryTrack = 'guess';
  assert.throws(() => validateConfig(cfg), /配置无效/);
});
