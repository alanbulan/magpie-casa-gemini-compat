import test from 'node:test';
import assert from 'node:assert/strict';
import { normalize, finalBody, calibrate, fingerprint, isolate, trimTail } from '../lib/prefix.mjs';
import { decodeRequest } from '../lib/adapters.mjs';
import { loadConfig } from '../lib/config.mjs';
import { lcp, stable } from '../lib/util.mjs';

const config = await loadConfig();
test('首条 system 置顶，其余 system 与 developer 降级为 user', () => {
  const ir = decodeRequest({ model: 'm', messages: [{ role: 'user', content: 'start' }, { role: 'system', content: 'first' }, { role: 'system', content: 'second' }, { role: 'developer', content: 'third' }] }, 'chat');
  const normalized = normalize(ir, config); assert.equal(normalized.messages[0].content[0].text, 'first'); assert.deepEqual(normalized.messages.map(m => m.role), ['system', 'user', 'user', 'user']);
});
test('工具按名称排序，Schema 键递归稳定排序', () => {
  const schema1 = { required: ['x'], properties: { x: { description: 'x', type: 'string' } }, type: 'object' };
  const schema2 = { type: 'object', properties: { x: { type: 'string', description: 'x' } }, required: ['x'] };
  const make = s => decodeRequest({ model: 'm', messages: [{ role: 'user', content: 'hi' }], tools: [{ type: 'function', function: { name: 'z', parameters: s } }, { type: 'function', function: { name: 'a', parameters: {} } }] }, 'chat');
  assert.equal(stable(normalize(make(schema1), config).tools), stable(normalize(make(schema2), config).tools)); assert.equal(normalize(make(schema1), config).tools[0].name, 'a');
});
test('动态头仅后置一次，历史重放保持不变，变化值仅进入最新用户轮', () => {
  const cfg = { ...config, toolProfiles: [{ id: 'env', pattern: '<env>[^]*?</env>', action: 'move' }] };
  const make = (head, messages) => decodeRequest({ model: 'm', messages: [{ role: 'system', content: `static<env>${head}</env>` }, ...messages] }, 'chat');
  const first = normalize(make('one', [{ role: 'user', content: 'first' }]), cfg);
  assert.equal(first.messages[0].content[0].text, 'static'); assert.match(first.messages[1].content[1].text, /one/);
  const second = normalize(make('two', [{ role: 'user', content: 'first' }, { role: 'assistant', content: 'answer' }, { role: 'user', content: 'second' }]), cfg, first.normalizedState);
  assert.deepEqual(second.messages[1], first.messages[1]); assert.match(second.messages[3].content[1].text, /two/);
  const third = normalize(make('two', [{ role: 'user', content: 'first' }, { role: 'assistant', content: 'answer' }, { role: 'user', content: 'second' }, { role: 'user', content: 'third' }]), cfg, second.normalizedState);
  assert.equal(third.messages[4].content.length, 1); assert.deepEqual(third.messages[3], second.messages[3]);
});
test('纯工具续轮延迟动态环境变化直到出现新用户消息', () => {
  const cfg = { ...config, toolProfiles: [{ id: 'env', pattern: '<env>[^]*?</env>', action: 'move' }] };
  const first = normalize(decodeRequest({ model: 'm', messages: [{ role: 'system', content: '<env>one</env>' }, { role: 'user', content: 'first' }] }, 'chat'), cfg);
  const next = normalize(decodeRequest({ model: 'm', messages: [{ role: 'system', content: '<env>two</env>' }, { role: 'user', content: 'first' }, { role: 'assistant', content: 'done' }] }, 'chat'), cfg, first.normalizedState);
  assert.deepEqual(next.messages[0], first.messages[0]); assert.equal(next.normalizedState.pendingDynamic.env, '<env>two</env>');
});
test('正文兼容规则保留工具参数并强制幂等', () => {
  const ir = decodeRequest({ model: 'm', messages: [{ role: 'user', content: 'SinceStartup' }, { role: 'assistant', tool_calls: [{ id: 'c', function: { name: 'f', arguments: '{"value":"SinceStartup"}' } }] }] }, 'chat');
  const body = finalBody(normalize(ir, config), config.channels[0], 's', false);
  assert.equal(body.messages[0].content, 'Since Startup'); assert.match(body.messages[1].tool_calls[0].function.arguments, /SinceStartup/);
  assert.throws(() => finalBody(normalize(ir, config), { bodyRules: [{ pattern: 'a', replacement: 'aa' }] }, 's', false), /幂等/);
});
test('400 裁剪只处理最后一条用户消息的已配置尾块', () => {
  const body = { messages: [{ role: 'user', content: 'old <codex_goal>old</codex_goal>' }, { role: 'user', content: 'actual user text\n<codex_goal>injection</codex_goal>' }] };
  const out = trimTail(body, config.channels[0].tailTrimRules);
  assert.equal(out.messages[0].content, body.messages[0].content); assert.equal(out.messages[1].content, 'actual user text');
  assert.equal(trimTail({ messages: [{ role: 'user', content: '<codex_goal>middle</codex_goal> user text' }] }, config.channels[0].tailTrimRules), null);
  assert.equal(trimTail({ messages: [{ role: 'tool', content: '<codex_goal>x</codex_goal>' }] }, config.channels[0].tailTrimRules), null);
});
test('缓存估算采用字节 LCP，限制 k 并避免多轮膨胀', () => {
  const bytes = 'x'.repeat(30000), cold = calibrate(undefined, bytes, 12000, undefined, 'a', config.cache);
  assert.equal(cold.status, 'COLD_START'); assert.equal(cold.k, 0.4);
  let prev = { bytes, k: cold.k, identity: 'a' };
  for (let i = 0; i < 10; i++) { const current = bytes + 'tail'.repeat(i + 1); const hit = calibrate(prev, current, 200, undefined, 'a', config.cache); assert.equal(hit.status, 'HIT'); assert.equal(hit.k, 0.4); assert.ok(hit.total < 12050); prev = { bytes: current, k: hit.k, identity: 'a' }; }
  const mutate = calibrate(prev, 'changed'.repeat(1000), 2800, undefined, 'a', config.cache); assert.equal(mutate.status, 'MISS_PREFIX_MUTATED'); assert.equal(mutate.cached, 0);
  assert.equal(calibrate(prev, prev.bytes, 4000, undefined, 'b', config.cache).status, 'COLD_START');
});
test('原生缓存计数优先于估算，OpenAI 总量模式保持包含式', () => {
  const previous = { bytes: 'abc', k: 1, identity: 'a' };
  const value = calibrate(previous, 'abcd', 1000, 900, 'a', config.cache);
  assert.equal(value.total, 1000); assert.equal(value.tail, 100); assert.equal(value.estimated, false);
  assert.equal(calibrate(previous, 'abcd', 1, undefined, 'a', { ...config.cache, usageMode: 'total' }).cached, 0);
});
test('相同显式会话键的辅助短请求仍独立隔离', () => {
  const make = text => normalize(decodeRequest({ model: 'm', user: 'same', messages: [{ role: 'user', content: text }] }, 'chat'), config);
  const one = make('long main request'), two = make('title'); const f = fingerprint(one, 'owner');
  const short = isolate(fingerprint(two, 'owner'), two, { anchor: f.anchor, messageCount: 10, messageBytes: 5000 });
  assert.match(short, /:side:/); assert.equal(fingerprint(one, 'other-owner').key === f.key, false);
});
test('LCP 按 UTF-8 字节计数，诊断片段不泄露正文', () => {
  assert.equal(lcp('中文甲', '中文乙').firstDiffPos, 6);
  const c = calibrate({ bytes: '{"key":"secret"}', k: 1, identity: 'a' }, '{"key":"private"}', 5, undefined, 'a', config.cache);
  assert.equal(JSON.stringify(c.snippets).includes('secret'), false); assert.equal(JSON.stringify(c.snippets).includes('private'), false);
});

test('短请求的字节误差不能制造缓存命中，原生回报仍可信', () => {
  const previous = { bytes: 'x'.repeat(500), k: 1, identity: 'a' };
  const noEvidence = calibrate(previous, previous.bytes + 'tail', 300, undefined, 'a', config.cache);
  assert.equal(noEvidence.cached, 0); assert.equal(noEvidence.total, 300);
  const reported = calibrate(previous, previous.bytes, 500, 400, 'a', config.cache);
  assert.equal(reported.cached, 400); assert.equal(reported.estimated, false);
});
