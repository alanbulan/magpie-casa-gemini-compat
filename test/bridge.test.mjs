import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:net';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startBridge } from '../lib/bridge.mjs';
import { gateway, completion } from './helpers.mjs';
import { makeCredentialResolver } from '../lib/config.mjs';
import plugin from '../plugin.mjs';
import { onRequest } from '../gateway.mjs';

test('原厂商桥只监听回环、只接受启用的 Gemini 账户，并传递选中账户', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'casa-bridge-')); t.after(() => rm(dir, { recursive: true, force: true }));
  const data = { providers: [{ id: 'casa', chat: 'https://example.invalid/v1', key: 'gpt-key', keys: [{ name: 'gemini', key: 'gemini-key-a' }, { name: 'gemini', key: 'gemini-key-b' }, { name: 'gemini', key: 'disabled', off: true }] }] };
  await writeFile(join(dir, 'providers.json'), JSON.stringify(data));
  const temp = createServer(); await new Promise(resolve => temp.listen(0, '127.0.0.1', resolve)); const port = temp.address().port; await new Promise(resolve => temp.close(resolve));
  const g = await gateway(async () => Response.json(completion(undefined, false)));
  let context; const handle = g.handle.bind(g); g.handle = (req, c) => { context = c; return handle(req, c); };
  const server = await startBridge({ gateway: g, configDir: dir, port }); t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  assert.equal(server.address().address, '127.0.0.1');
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
  assert.equal(await onRequest(title, { options: { nativeBridge: true, bridgePort: port, magpieConfigDir: dir, runtimeDir: join(dir, 'runtime') } }), undefined);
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
