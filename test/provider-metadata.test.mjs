import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { decodeRequest } from '../lib/adapters.mjs';
import { loadConfig } from '../lib/config.mjs';
import { normalize, finalBody } from '../lib/prefix.mjs';
import { SessionStore } from '../lib/store.mjs';
import { googleMetadata, signatureOf } from '../lib/provider-metadata.mjs';
import { StreamToolCollector } from '../lib/stream-tools.mjs';
import { sse } from '../lib/util.mjs';
import { gateway, completion, requestBody, makeRequest, frames } from './helpers.mjs';

const signature = 'opaque-test-signature+/==', secondSignature = 'opaque-second==';
const extra = sig => ({ extra_content: { google: { thought_signature: sig } } });
const config = await loadConfig();

test('原生文本、空文本和工具签名经过 IR 和 thinking:drop 后保持顺序、原值、参数不变', () => {
  const source = { contents: [{ role: 'user', parts: [{ text: '测试' }] }, { role: 'model', parts: [
    { text: '正文', thoughtSignature: signature }, { text: '', thoughtSignature: secondSignature },
    { functionCall: { name: 'echo', id: 'a', args: { z: 1, a: 2 } }, thoughtSignature: signature },
    { functionCall: { name: 'echo', id: 'b', args: { z: 3 } } },
  ] }] };
  const before = JSON.stringify(source);
  const ir = decodeRequest(source, 'gemini', new Headers(), 'http://offline/models/gemini-test:generateContent');
  const body = finalBody(normalize(ir, config), config.channels[0], 'session', true);
  assert.equal(JSON.stringify(source), before);
  const text = body.messages[1].content;
  assert.deepEqual(text.map(p => p.extra_content.google.thought_signature), [signature, secondSignature]);
  const calls = body.messages[2].tool_calls;
  assert.equal(calls[0].extra_content.google.thought_signature, signature);
  assert.equal(calls[0].function.arguments, '{"a":2,"z":1}');
  assert.equal(calls[1].extra_content, undefined);
  assert.equal(JSON.stringify(body).includes('providerMetadata'), false);
});

test('Chat 签名位于消息、内容块、工具时分别保留；原参数字符串不重新序列化', () => {
  const literal = '{ "z": 1, "a": 2 }';
  const source = { model: 'gemini-test', messages: [{ role: 'assistant', ...extra(signature), content: [{ type: 'text', text: '正文', ...extra(secondSignature) }], tool_calls: [{ id: 'a', type: 'function', ...extra(signature), function: { name: 'echo', arguments: literal } }] }] };
  const body = finalBody(normalize(decodeRequest(source, 'chat'), config), config.channels[0], 's', false);
  assert.deepEqual(body.messages[0], source.messages[0]);
});

test('签名只属于原调用，交错和尾帧签名不串用；冲突或不完整值明确拒绝', () => {
  const c = new StreamToolCollector();
  c.push([{ index: 1, id: 'b', function: { name: 'echo', arguments: '{"payload":"b"}' } }, { index: 0, id: 'a', function: { name: 'echo', arguments: '{"payload":' } }]);
  c.push([{ index: 0, function: { arguments: '"a"}' }, ...extra(signature) }]);
  const out = c.finish('tool_calls', []);
  assert.equal(signatureOf(out.calls[0]), signature); assert.equal(signatureOf(out.calls[1]), undefined);
  assert.throws(() => c.push([{ index: 0, ...extra(secondSignature) }]), e => e.code === 'invalid_provider_metadata');
  assert.throws(() => googleMetadata({ thoughtSignature: {} }), e => e.code === 'invalid_provider_metadata');
  const sequence = new StreamToolCollector('json_sequence');
  sequence.push([{ index: 0, id: 'a', function: { name: 'echo', arguments: '{"payload":"a"}' }, ...extra(signature) }]);
  sequence.push([{ index: 0, function: { arguments: '{"payload":"b"}' } }]);
  assert.equal(sequence.finish('tool_calls', []).repairs.length, 0);
});

function signedCompletion() {
  const data = completion();
  data.choices[0].message.tool_calls[0] = { ...data.choices[0].message.tool_calls[0], ...extra(signature) };
  return data;
}
function signedStream() {
  const events = [
    { choices: [{ index: 0, delta: { content: 'hello' } }] },
    { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call-upstream', function: { name: 'echo', arguments: '{"payload":' } }] } }] },
    { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: '"hello"}' }, ...extra(signature) }] } }] },
    { choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 1000, completion_tokens: 10 } },
  ];
  return new Response(events.map(e => sse('', e)).join('') + 'data: [DONE]\n\n');
}
function nextRequest(protocol, wire, streaming) {
  const es = streaming ? frames(wire) : [JSON.parse(wire)], body = requestBody(protocol);
  if (protocol === 'responses') {
    const output = streaming ? es.at(-1).response.output : es[0].output;
    body.input.push(...output, { type: 'function_call_output', call_id: 'call-upstream', output: 'ok' });
  } else if (protocol === 'anthropic') {
    const content = streaming ? [{ type: 'text', text: 'hello' }, { ...es.find(e => e.content_block?.type === 'tool_use').content_block, input: { payload: 'hello' } }] : es[0].content;
    body.messages.push({ role: 'assistant', content }, { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call-upstream', content: 'ok' }] });
  } else if (protocol === 'chat') {
    const calls = streaming ? es.flatMap(e => e.choices ?? []).flatMap(c => c.delta?.tool_calls ?? []) : es[0].choices[0].message.tool_calls;
    // 模拟 SDK 丢弃 Google 扩展字段，仍应通过受限会话状态恢复。
    body.messages.push({ role: 'assistant', content: 'hello', tool_calls: calls.map(({ id, type, function: fn }) => ({ id, type, function: fn })) }, { role: 'tool', tool_call_id: 'call-upstream', content: 'ok' });
  } else {
    const parts = es.flatMap(e => e.candidates ?? []).flatMap(c => c.content?.parts ?? []);
    assert.equal(parts.find(p => p.functionCall).thoughtSignature, signature);
    body.contents.push({ role: 'model', parts }, { role: 'user', parts: [{ functionResponse: { id: 'call-upstream', name: 'echo', response: { result: 'ok' } } }] });
  }
  return body;
}
for (const protocol of ['responses', 'chat', 'anthropic', 'gemini']) for (const track of ['sync', 'stream']) for (const streaming of [false, true]) {
  test(`${protocol}/${track}/${streaming ? 'SSE' : 'JSON'} 工具签名双轮闭环，Claude/Responses 不展示扩展字段`, async () => {
    const cfg = structuredClone(config); cfg.channels[0].track = track;
    const sent = [], logs = [];
    const g = await gateway(async (_url, init) => { sent.push(JSON.parse(init.body)); return track === 'stream' ? signedStream() : Response.json(signedCompletion()); }, cfg, e => logs.push(e));
    const body = { ...requestBody(protocol, streaming), _stream: streaming };
    const first = await g.handle(makeRequest(protocol, body)), wire = await first.text();
    assert.equal(first.status, 200);
    if (protocol === 'anthropic' || protocol === 'responses') assert.equal(wire.includes(signature), false);
    const second = await g.handle(makeRequest(protocol, nextRequest(protocol, wire, streaming)));
    assert.equal(second.status, 200); await second.text();
    const call = sent[1].messages.flatMap(m => m.tool_calls ?? [])[0];
    assert.equal(call.extra_content.google.thought_signature, signature);
    assert.equal(call.id, 'call-upstream'); assert.equal(call.function.arguments, '{"payload":"hello"}');
    assert.equal(JSON.stringify(logs).includes(signature), false);
  });
}

test('状态按账户、模型、会话和完整前文隔离，改参数或 ID 不借签名', () => {
  const store = new SessionStore(config.sessions);
  const history = [{ role: 'user', content: [{ type: 'text', text: '开始' }] }, { role: 'assistant', content: [], toolCalls: [{ id: 'a', name: 'echo', arguments: '{"z":1,"a":2}', ...googleMetadata({ thoughtSignature: signature }) }] }];
  store.rememberProviderState(history, 'account-model-session');
  for (const mutation of ['none', 'scope', 'prompt', 'args', 'id', 'name', 'format']) {
    const replay = structuredClone(history); delete replay[1].toolCalls[0].providerMetadata;
    if (mutation === 'prompt') replay[0].content[0].text = '另一个会话';
    if (mutation === 'args') replay[1].toolCalls[0].arguments = '{"z":2}';
    if (mutation === 'id') replay[1].toolCalls[0].id = 'b';
    if (mutation === 'name') replay[1].toolCalls[0].name = 'other';
    if (mutation === 'format') replay[1].toolCalls[0].arguments = '{ "a": 2, "z": 1 }';
    store.restoreProviderState(replay, mutation === 'scope' ? 'other-account' : 'account-model-session');
    assert.equal(signatureOf(replay[1].toolCalls[0]), ['none', 'format'].includes(mutation) ? signature : undefined);
  }
});

test('有签名文本经 Responses 完整历史和 previous_response_id 续接都不丢失', async () => {
  const sent = [], data = completion(undefined, false);
  data.choices[0].message = { role: 'assistant', content: 'hello', ...extra(signature) };
  const g = await gateway(async (_url, init) => { sent.push(JSON.parse(init.body)); return Response.json(data); });
  const first = await (await g.handle(makeRequest('responses', requestBody('responses')))).json();
  const full = requestBody('responses'); full.input.push(...first.output, { role: 'user', content: '继续' });
  await g.handle(makeRequest('responses', full));
  assert.equal(sent[1].messages[2].content[0].extra_content.google.thought_signature, signature);
  await g.handle(makeRequest('responses', { model: 'gemini-test', prompt_cache_key: 'session', input: '继续', previous_response_id: first.id }));
  assert.equal(sent[2].messages[2].extra_content.google.thought_signature, signature);
});

test('状态受 TTL 和总字节限制，可选磁盘状态兼容旧版且不保留过期签名', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'magpie-signature-'));
  try {
    const settings = { ...config.sessions, statePath: join(dir, 'state.json') }, store = new SessionStore(settings);
    const history = [{ role: 'assistant', content: [], toolCalls: [{ id: 'a', name: 'echo', arguments: '{}', ...googleMetadata({ thoughtSignature: signature }) }] }];
    store.rememberProviderState(history, 'scope'); await store.save();
    const loaded = new SessionStore(settings); await loaded.load(); assert.equal(loaded.providerStates.size, 1);
    for (const state of loaded.providerStates.values()) state.touched = 0;
    loaded.prune(); assert.equal(loaded.providerStates.size, 0);
    const small = new SessionStore({ ...settings, maxStateBytes: 10 }); small.rememberProviderState(history, 'scope');
    assert.equal(small.providerStates.size, 0);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

for (const track of ['sync', 'stream']) for (const streaming of [false, true]) test(`${track}/${streaming ? 'SSE' : 'JSON'} 文本签名绑定原内容块，空文本签名原样输出`, async () => {
  const cfg = structuredClone(config); cfg.channels[0].track = track;
  const blocks = [{ type: 'text', text: '正文甲', ...extra(signature) }, { type: 'text', text: '正文乙' }, { type: 'text', text: '', ...extra(secondSignature) }];
  const data = completion(undefined, false); data.choices[0].message.content = blocks;
  const g = await gateway(async () => track === 'sync' ? Response.json(data) : new Response(blocks.map(part => sse('', { choices: [{ delta: { content: [part] } }] })).join('') + sse('', { choices: [{ delta: {}, finish_reason: 'stop' }], usage: data.usage })), cfg);
  const wire = await (await g.handle(makeRequest('gemini', { ...requestBody('gemini'), _stream: streaming }))).text();
  const es = streaming ? frames(wire) : [JSON.parse(wire)];
  const parts = es.flatMap(e => e.candidates ?? []).flatMap(c => c.content?.parts ?? []);
  assert.deepEqual(parts, [{ text: '正文甲', thoughtSignature: signature }, { text: '正文乙' }, { text: '', thoughtSignature: secondSignature }]);
});

test('Claude 合并文本块后按原始位置还原多个签名，不改变正文或顺序', () => {
  const store = new SessionStore(config.sessions);
  const history = [{ role: 'user', content: [{ type: 'text', text: '开始' }] }, { role: 'assistant', content: [
    { type: 'text', text: '第一段', ...googleMetadata({ thoughtSignature: signature }) },
    { type: 'text', text: '第二段' },
    { type: 'text', text: '', ...googleMetadata({ thoughtSignature: secondSignature }) },
  ] }];
  store.rememberProviderState(history, 'scope');
  const replay = [history[0], { role: 'assistant', content: [{ type: 'text', text: '第一段第二段' }] }];
  store.restoreProviderState(replay, 'scope');
  assert.equal(replay[1].content.map(p => p.text).join(''), '第一段第二段');
  assert.deepEqual(replay[1].content.map(signatureOf), [signature, secondSignature]);
});

test('失败或未完成请求不会缓存新签名，成功的原生缓存字段不会重复计入总输入', async () => {
  const data = signedCompletion();
  data.usage = { prompt_tokens: 5984, prompt_tokens_details: { cached_tokens: 3827 }, completion_tokens: 450 };
  const g = await gateway(async () => Response.json(data));
  const first = await (await g.handle(makeRequest('gemini', requestBody('gemini')))).json();
  assert.equal(first.usageMetadata.promptTokenCount, 5984);
  assert.equal(first.usageMetadata.cachedContentTokenCount, 3827);
  assert.equal(first.usageMetadata.totalTokenCount, 6434);
  const rejected = signedCompletion(); rejected.choices[0].message.tool_calls[0].function.arguments = '{}';
  const failed = await gateway(async () => Response.json(rejected));
  assert.equal((await failed.handle(makeRequest('chat', requestBody('chat')))).status, 502);
  assert.equal(failed.store.providerStates.size, 0);
});

test('带签名的推理块在 drop 下只保留 opaque 状态，正文与真实流式顺序不变', async () => {
  const cfg = structuredClone(config);
  const events = [
    { choices: [{ delta: { content: [{ type: 'thinking', thinking: '不显示的推理', ...extra(signature) }] } }] },
    { choices: [{ delta: { content: '答案' } }] },
    { choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 100, completion_tokens: 10 } },
  ];
  const g = await gateway(async () => new Response(events.map(e => sse('', e)).join('')), cfg);
  const raw = await (await g.handle(makeRequest('gemini', { ...requestBody('gemini'), _stream: true }))).text();
  assert.equal(raw.includes('不显示的推理'), false);
  const parts = frames(raw).flatMap(e => e.candidates ?? []).flatMap(c => c.content.parts);
  assert.deepEqual(parts, [{ text: '', thought: true, thoughtSignature: signature }, { text: '答案' }]);
});

test('Chat 文本 SSE 始终保持字符串增量，不向普通客户端发送数组式 content', async () => {
  const cfg = structuredClone(config), data = completion(undefined, false);
  const events = [
    { choices: [{ delta: { content: [{ type: 'text', text: '答案', ...extra(signature) }] } }] },
    { choices: [{ delta: {}, finish_reason: 'stop' }], usage: data.usage },
  ];
  const g = await gateway(async () => new Response(events.map(e => sse('', e)).join('')), cfg);
  const raw = await (await g.handle(makeRequest('chat', requestBody('chat', true)))).text();
  for (const delta of frames(raw).flatMap(e => e.choices ?? []).map(c => c.delta)) if (delta.content != null) assert.equal(typeof delta.content, 'string');
});

test('换账户不从冻结历史恢复旧签名，previous_response_id 也不能越过桥鉴权账户', async () => {
  const sent = []; let account = 'a';
  const g = await gateway(async (_url, init) => { sent.push(JSON.parse(init.body)); return Response.json(signedCompletion()); });
  g.credentials = async () => ({ identity:account, key:'test', baseURL:'http://upstream.invalid/v1' });
  const first = await (await g.handle(makeRequest('responses', requestBody('responses')))).text();
  const history = nextRequest('responses', first, false);
  await g.handle(makeRequest('responses', history));
  assert.equal(sent[1].messages.flatMap(m=>m.tool_calls??[])[0].extra_content.google.thought_signature, signature);
  account = 'b'; await g.handle(makeRequest('responses', history));
  assert.equal(sent[2].messages.flatMap(m=>m.tool_calls??[])[0].extra_content, undefined);
  const response = await (await g.handle(makeRequest('responses', requestBody('responses')), {key:'authenticated-a'})).json();
  const other = await g.handle(makeRequest('responses', {model:'gemini-test',prompt_cache_key:'session',input:'继续',previous_response_id:response.id}), {key:'authenticated-b'});
  assert.equal(other.status,400);
});
