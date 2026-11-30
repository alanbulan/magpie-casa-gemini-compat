import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:net';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startBridge } from '../lib/bridge.mjs';
import { magpieModelAlias } from '../lib/magpie-models.mjs';
import { gateway, completion } from './helpers.mjs';
import { makeCredentialResolver } from '../lib/config.mjs';
import plugin from '../plugin.mjs';
import { onRequest } from '../gateway.mjs';
import { PLUGIN_VERSION } from '../lib/package-info.mjs';
import { PLUGIN_SPEC } from '../lib/endpoint-lease.mjs';
import { runtime } from '../lib/runtime.mjs';

test('原厂商桥只监听回环、只接受启用的 Gemini 账户，并传递选中账户', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'casa-bridge-')); t.after(() => rm(dir, { recursive: true, force: true }));
  const data = { providers: [{ id: 'casa', chat: 'https://example.invalid/v1', key: 'gpt-key', keys: [{ name: 'gemini', key: 'gemini-key-a' }, { name: 'gemini', key: 'gemini-key-b' }, { name: 'gemini', key: 'disabled', off: true }] }] };
  await writeFile(join(dir, 'providers.json'), JSON.stringify(data));
  const temp = createServer(); await new Promise(resolve => temp.listen(0, '127.0.0.1', resolve)); const port = temp.address().port; await new Promise(resolve => temp.close(resolve));
  data.providers[0].models = ['gemini-test']; data.providers[0].gemini = `http://127.0.0.1:${port}/v1beta`;
  await writeFile(join(dir, 'providers.json'), JSON.stringify(data));
  await writeFile(join(dir, 'settings.json'), JSON.stringify({ modelAPIs: { 'casa/gemini-test': 'gemini' } }));
  await writeFile(join(dir, 'plugins.json'), JSON.stringify({ plugins: [{ spec: PLUGIN_SPEC, options: { nativeBridge: true, bridgePort: port } }] }));
  const g = await gateway(async () => Response.json(completion(undefined, false)));
  let context; const handle = g.handle.bind(g); g.handle = (req, c) => { context = c; return handle(req, c); };
  const server = await startBridge({ gateway: g, configDir: dir, port }); t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  assert.equal(server.address().address, '127.0.0.1');
  const health = await (await fetch(`http://127.0.0.1:${port}/health`)).json();
  assert.equal(health.packageVersion, PLUGIN_VERSION); assert.equal(health.version, '0.2.0');
  const url = `http://127.0.0.1:${port}/v1beta/models/gemini-test:generateContent`;
  const body = JSON.stringify({ contents: [{ role: 'user', parts: [{ text: '你好' }] }] });
  for (const key of ['', 'wrong', 'gpt-key', 'disabled']) { const r = await fetch(url, { method: 'POST', headers: { 'x-goog-api-key': key }, body }); assert.equal(r.status, 401); await r.text(); }
  const good = await fetch(url, { method: 'POST', headers: { 'x-goog-api-key': 'gemini-key-b' }, body }); assert.equal(good.status, 200); await good.text(); assert.deepEqual(context, { sourceId: 'casa', key: 'gemini-key-b' });
  assert.equal((await fetch(url.replace('gemini-test', 'gpt-test'), { method: 'POST', body })).status, 404);
  const resolve = makeCredentialResolver(dir), channel = { id: 'casa', sourceProvider: 'casa', keyName: 'gemini' };
  assert.equal((await resolve(channel, 'gemini-test', 'fixed', context)).key, 'gemini-key-b');
  await assert.rejects(resolve(channel, 'gemini-test', 'fixed', { sourceId: 'casa', key: 'disabled' }));
  assert.equal(await startBridge({ gateway: g, configDir: dir, port }), null);
  const title = { model: 'casa/gemini-test', input: '请总结一个标题', max_output_tokens: 256, text: { format: { type: 'json_schema', schema: { type: 'object', properties: { title: { type: 'string' } } } } } };
  const snapshot = JSON.stringify(title);
  const outcomes = [], hookContext = { options: { nativeBridge: true, bridgePort: port, magpieConfigDir: dir, runtimeDir: join(dir, 'runtime') }, report: code => outcomes.push(code) };
  const value = await runtime(hookContext.options); t.after(() => value.lease?.close());
  assert.equal(value.lease.status, 'standby');
  assert.equal(await onRequest(title, hookContext), undefined); assert.equal(outcomes.at(-1), 'ready');
  await writeFile(join(dir, 'settings.json'), JSON.stringify({ modelAPIs: { 'casa/gemini-test': 'chat' } }));
  assert.equal(await onRequest(title, hookContext), undefined); assert.equal(outcomes.at(-1), 'unbound');
  assert.equal(JSON.stringify(title), snapshot);
});
test('默认插件不注册第二个供应商，不修改模型路由', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'casa-default-')); t.after(() => rm(dir, { recursive: true, force: true }));
  assert.deepEqual(await plugin({}, { runtimeDir: dir }), {});
});
test('网关钩子跳过非 CASA Gemini，连非法运行配置也不会读取', async () => {
  for (const model of ['casa/gpt-test', 'casa/claude-test', 'other/gemini-test']) {
    const body = { model, messages: [{ role: 'user', content: '原文' }] }, snapshot = JSON.stringify(body);
    assert.equal(await onRequest(body, { options: { nativeBridge: true, configPath: '/不存在的配置' } }), undefined);
    assert.equal(JSON.stringify(body), snapshot);
  }
});

test('宿主档位别名仅匹配已配置 Gemini 基础模型，完整配置名优先', () => {
  const models = ['gemini-4-carbon', 'gemini-4-neon', 'gemini-4-neon-high', 'gpt-6-astra'];
  for (const effort of ['minimal', 'low', 'medium', 'high', 'xhigh', 'XHIGH']) {
    assert.deepEqual(magpieModelAlias(`gemini-4-carbon-${effort}`, models), { transportModel: `gemini-4-carbon-${effort}`, model: 'gemini-4-carbon', effort: effort.toLowerCase() });
  }
  for (const model of ['gemini-4-carbon', 'gemini-4-neon-high', 'gemini-unknown-high', 'gemini-4-carbon-max', 'gemini-4-carbon-none', 'gemini-4-carbon-high-preview', 'gpt-6-astra-high', 'other/gemini-4-carbon-high']) assert.equal(magpieModelAlias(model, models), undefined);
  assert.equal(magpieModelAlias('gemini-4-carbon-high'), undefined);
});

test('回环桥还原模型且保留显式档位、禁用与预算，冷/热请求字节一致', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'casa-model-')); t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, 'providers.json'), JSON.stringify({ providers: [{ id: 'casa', models: ['gemini-4-carbon', 'gemini-4-neon'], keys: [{ name: 'gemini', key: 'test-key' }] }] }));
  const temp = createServer(); await new Promise(resolve => temp.listen(0, '127.0.0.1', resolve)); const port = temp.address().port; await new Promise(resolve => temp.close(resolve));
  const sent = [], logs = []; let fail = false;
  const g = await gateway(async (_url, init) => { sent.push(init.body); return fail ? Response.json({ error: '拒绝' }, { status: 404 }) : Response.json(completion(undefined, false)); }, {}, x => logs.push(x));
  const server = await startBridge({ gateway: g, configDir: dir, port }); t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  const send = async (model, thinkingConfig, extra = {}, stream = false) => {
    const body = { contents: [{ role: 'user', parts: [{ text: '合成请求' }] }], generationConfig: { maxOutputTokens: 64000, ...(thinkingConfig ? { thinkingConfig } : {}) }, ...extra };
    const r = await fetch(`http://127.0.0.1:${port}/v1beta/models/${model}:${stream ? 'streamGenerateContent?alt=sse' : 'generateContent'}`, { method: 'POST', headers: { 'x-goog-api-key': 'test-key' }, body: JSON.stringify(body) });
    const text = await r.text(); return { status: r.status, text, sent: JSON.parse(sent.at(-1)) };
  };
  let r = await send('gemini-4-carbon-high');
  assert.equal(r.status, 200); assert.equal(r.sent.model, 'gemini-4-carbon'); assert.equal(r.sent.reasoning_effort, 'high'); assert.equal(r.sent.max_tokens, 64000);
  assert.equal(JSON.parse(r.text).modelVersion, 'gemini-4-carbon');
  assert.equal(logs.at(-1).transport_model, 'gemini-4-carbon-high'); assert.equal(logs.at(-1).upstream_model, 'gemini-4-carbon');
  const bytes = sent.at(-1);
  await send('gemini-4-carbon', { thinkingLevel: 'high' }); assert.equal(sent.at(-1), bytes);
  r = await send('gemini-4-neon-xhigh', { thinkingLevel: 'XHIGH' }, {}, true);
  assert.equal(r.status, 200); assert.equal(r.sent.reasoning_effort, 'xhigh'); assert.ok(r.text.includes('data:'));
  for (const effort of ['low', 'none', 'max']) {
    r = await send('gemini-4-neon-xhigh', { thinkingLevel: effort }); assert.equal(r.sent.reasoning_effort, effort);
  }
  r = await send('gemini-4-neon-xhigh', { thinkingBudget: 1024 }); assert.equal(r.sent.reasoning_effort, 'low');
  r = await send('gemini-4-neon-xhigh', { thinkingBudget: -1 }); assert.equal(r.sent.reasoning_effort, undefined);
  r = await send('gemini-unknown-high'); assert.equal(r.sent.model, 'gemini-unknown-high'); assert.equal(r.sent.reasoning_effort, undefined);
  r = await send('gemini-4-carbon-high', undefined, { model: 'gemini-4-neon' }); assert.equal(r.sent.model, 'gemini-4-neon'); assert.equal(r.sent.reasoning_effort, undefined);
  fail = true; r = await send('gemini-4-carbon-high'); assert.equal(r.status, 404);
  assert.equal(logs.at(-1).model, 'gemini-4-carbon'); assert.equal(logs.at(-1).transport_model, 'gemini-4-carbon-high'); assert.equal(logs.at(-1).trace[0].parameters.upstream_model, 'gemini-4-carbon');
  assert.equal(JSON.stringify(logs).includes('test-key'), false); assert.equal(JSON.stringify(logs).includes('合成请求'), false);
});
