import test from 'node:test';
import assert from 'node:assert/strict';
import { SessionStore } from '../lib/store.mjs';
import { loadConfig } from '../lib/config.mjs';
import { readSSE } from '../lib/util.mjs';
import { decodeRequest } from '../lib/adapters.mjs';
import { normalize, validateCalls, calibrate } from '../lib/prefix.mjs';
import { newResult, responseObject } from '../lib/encoders.mjs';
import { gateway, completion, requestBody, makeRequest } from './helpers.mjs';

const config = await loadConfig();
test('SSE 解析正确处理跨网络分片的 CRLF、注释与多行 data', async () => {
  const payload = [': keep-alive\r', '\n\r\ndata: {"a":\r', '\ndata: 1}\r', '\n\r', '\ndata: [DONE]\r\n\r\n'];
  const res = new Response(new ReadableStream({ start(c) { for (const x of payload) c.enqueue(new TextEncoder().encode(x)); c.close(); } }));
  const values = []; for await (const value of readSSE(res)) values.push(value);
  assert.deepEqual(values, [{ a: 1 }]);
});
test('排队取消与等待上限不会越过正在执行的同会话请求', async () => {
  const store = new SessionStore({ ...config.sessions, maxPending: 2 });
  let release; const gate = new Promise(r => { release = r; }); const order = [];
  const first = store.locked('s', null, async () => { order.push(1); await gate; order.push(2); });
  await Promise.resolve();
  const abort = new AbortController(); const queued = store.locked('s', abort.signal, () => order.push(99));
  await assert.rejects(store.locked('s', null, () => {}), /超限/);
  abort.abort(new Error('测试取消')); await assert.rejects(queued, /测试取消/);
  const next = store.locked('s', null, () => order.push(3));
  release(); await Promise.all([first, next]); assert.deepEqual(order, [1, 2, 3]); assert.equal(store.pending, 0); assert.equal(store.locks.size, 0);
});
test('Responses 命名空间与客户端工具搜索保持调用、结果和新增工具一致', () => {
  const body = { model: 'm', tools: [{ type: 'namespace', name: 'files', tools: [{ type: 'function', name: 'read', parameters: { type: 'object' } }] }, { type: 'tool_search', execution: 'client' }], input: [{ type: 'tool_search_call', call_id: 'search', arguments: { query: '写文件' } }, { type: 'tool_search_output', call_id: 'search', tools: [{ type: 'function', name: 'write', parameters: { type: 'object' } }] }, { type: 'function_call', namespace: 'files', name: 'read', call_id: 'read', arguments: '{}' }, { type: 'function_call_output', call_id: 'read', output: '内容' }] };
  const ir = normalize(decodeRequest(body, 'responses'), config);
  assert.deepEqual(ir.tools.map(t => t.name), ['files__read', 'tool_search', 'write']);
  assert.equal(ir.messages[2].toolCalls[0].name, 'files__read');
  const calls = [{ id: 'out', name: 'files__read', arguments: '{}' }]; validateCalls(calls, ir.tools);
  const result = newResult('m'); result.toolCalls = calls;
  assert.equal(responseObject('responses', result).output[0].namespace, 'files'); assert.equal(responseObject('responses', result).output[0].name, 'read');
});
test('原生缓存计数初始化 k，随后缺少缓存字段仍可继续校准', () => {
  const cold = calibrate(undefined, 'x'.repeat(30000), 12000, 9000, 'a', config.cache);
  assert.equal(cold.k, 0.4);
  const next = calibrate({ bytes: 'x'.repeat(30000), k: cold.k, identity: 'a' }, 'x'.repeat(30001), 100, undefined, 'a', config.cache);
  assert.equal(next.status, 'HIT'); assert.equal(next.total, 12000);
});
test('负数、非整数、无穷或超过总量的缓存用量明确失败', () => {
  for (const [raw, cached] of [[-1, undefined], [1.2, undefined], [Infinity, undefined], [100, -2], [100, 101], [100, NaN]]) assert.throws(() => calibrate(undefined, 'body', raw, cached, 'a', config.cache), /用量无效/);
});
test('Schema 递归规范化不改写 const、enum 中的业务数据', () => {
  const ir = decodeRequest({ model: 'm', input: '测试', tools: [{ type: 'function', name: 'f', parameters: { type: 'OBJECT', properties: { value: { const: { type: 'UPPER' } } } } }] }, 'responses');
  const n = normalize(ir, config); assert.equal(n.tools[0].parameters.type, 'object'); assert.equal(n.tools[0].parameters.properties.value.const.type, 'UPPER');
});
test('同一次回答的重复工具调用 ID 被拒绝', () => {
  assert.throws(() => validateCalls([{ id: 'x', name: 'f', arguments: '{}' }, { id: 'x', name: 'f', arguments: '{}' }], [{ name: 'f', parameters: {} }]), /重复/);
});
test('备用 Gemini 通道成功后会话在 TTL 内继续使用它', async () => {
  const cfg = structuredClone(config); cfg.channels[0].track = 'sync'; cfg.channels.push({ ...cfg.channels[0], id: '备用通道' });
  const seen = [];
  const g = await gateway(async (_url, init) => { seen.push(init.headers.authorization); return init.headers.authorization.includes('primary') ? new Response('', { status: 502 }) : Response.json(completion()); }, cfg);
  g.credentials = async channel => ({ key: channel.id === cfg.channels[0].id ? 'primary' : 'fallback', identity: channel.id, baseURL: 'https://example.invalid/v1' });
  await g.handle(makeRequest('chat', requestBody('chat'))); await g.handle(makeRequest('chat', requestBody('chat')));
  assert.deepEqual(seen, ['Bearer primary', 'Bearer fallback', 'Bearer fallback']);
});
test('核心引擎拒绝所有非 Gemini 模型，不发送上游请求', async () => {
  let calls = 0; const g = await gateway(async () => { calls++; return Response.json(completion()); });
  for (const model of ['gpt-test', 'claude-test', 'other/gemini-test']) assert.equal((await g.handle(makeRequest('chat', { ...requestBody('chat'), model }))).status, 400);
  assert.equal(calls, 0);
});
