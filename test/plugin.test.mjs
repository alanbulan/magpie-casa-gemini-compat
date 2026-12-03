import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import plugin from '../plugin.mjs';
import * as entry from '../plugin.mjs';
import { onRequest, onEvent, onResponse } from '../route.middleware.js';
import { makeCredentialResolver } from '../lib/config.mjs';

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'casa-plugin-contract-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const providers = { providers: [{ id: 'casa', models: ['gemini-test', 'gpt-test', 'claude-test'], chat: 'https://example.invalid/v1', contexts: { 'gemini-test': 123456 }, keys: [{ name: 'gemini', key: '仅供离线测试的密钥甲' }, { name: 'gemini', key: '仅供离线测试的密钥乙' }, { name: 'other', key: '其他模型测试密钥' }] }] };
  await mkdir(join(dir, 'config'));
  await writeFile(join(dir, 'config/providers.json'), JSON.stringify(providers));
  return { dir, options: { legacyProvider: true, magpieConfigDir: join(dir, 'config'), runtimeDir: join(dir, 'runtime') }, providers };
}
test('MagPie 入口只导出一个异步插件函数，配置与鉴权钩子符合宿主契约', async t => {
  assert.deepEqual(Object.keys(entry), ['default']);
  const { dir, options } = await fixture(t);
  const hooks = await plugin({}, options), cfg = {};
  await hooks.config(cfg);
  assert.equal(hooks.auth.provider, 'casa-gemini-compat');
  assert.equal(hooks.auth.methods[0].type, 'api');
  assert.equal(hooks.auth.methods[0].keyless, true);
  assert.equal(typeof hooks.auth.loader, 'function');
  assert.equal(typeof hooks.config, 'function');
  const auth = await hooks.auth.methods[0].authorize();
  assert.deepEqual(auth, { type: 'success', key: 'local-reference:casa', metadata: { sourceProvider: 'casa' } });
  const loader = await hooks.auth.loader(async () => ({ type: 'api', key: auth.key }));
  assert.equal(typeof loader.fetch, 'function');
  assert.equal(loader.apiKey, 'local-reference:casa');
  const saved = JSON.parse(await readFile(join(dir, 'config/providers.json'), 'utf8'));
  assert.equal(saved.providers[0].keys.length, 3);
  await assert.rejects(hooks.auth.loader(async () => null), /请先登录/);
});
test('模型列表仅声明 Gemini，四协议 npm 与 API id 一致，并保留用户已有 provider 配置', async t => {
  const { options } = await fixture(t), hooks = await plugin({}, options), cfg = {};
  await hooks.config(cfg);
  const p = cfg.provider['casa-gemini-compat'];
  assert.equal(p.npm, '@ai-sdk/openai-compatible');
  assert.deepEqual(Object.keys(p.models), ['gemini-test__responses', 'gemini-test__chat', 'gemini-test__anthropic', 'gemini-test__gemini']);
  const expected = { responses: '@ai-sdk/openai', chat: '@ai-sdk/openai-compatible', anthropic: '@ai-sdk/anthropic', gemini: '@ai-sdk/google' };
  for (const [protocol, npm] of Object.entries(expected)) {
    const m = p.models[`gemini-test__${protocol}`];
    assert.equal(m.id, 'gemini-test'); assert.equal(m.provider.npm, npm); assert.equal(m.limit.context, 123456); assert.equal(m.tool_call, true);
    assert.ok(m.provider.api.startsWith('https://'));
  }
  const prior = { provider: { 'casa-gemini-compat': { name: '用户自定义' }, other: { name: '其他供应商' } } };
  const snapshot = structuredClone(prior); await hooks.config(prior); assert.deepEqual(prior, snapshot);
});
for (const protocol of ['responses', 'chat', 'anthropic', 'gemini']) test(`${protocol} 中间件只路由 CASA Gemini，并恢复回包模型名`, () => {
  const ctx = { protocol, state: {}, options: { legacyProvider: true } }, body = { model: 'casa/gemini-test', nested: { untouched: true } };
  assert.equal(onRequest(body, ctx).model, `casa-gemini-compat/gemini-test__${protocol}`);
  assert.deepEqual(body.nested, { untouched: true });
  assert.equal(onEvent({ response: { model: '内部模型' } }, ctx).response.model, 'casa/gemini-test');
  assert.equal(onEvent({ message: { model: '内部模型' } }, ctx).message.model, 'casa/gemini-test');
  assert.equal(onEvent({ modelVersion: '内部模型' }, ctx).modelVersion, 'casa/gemini-test');
  assert.equal(onResponse({ model: '内部模型' }, ctx).model, 'casa/gemini-test');
  assert.equal(onResponse({ modelVersion: '内部模型' }, ctx).modelVersion, 'casa/gemini-test');
});
test('关闭 legacy provider 时只修复回包，不改写上游路由', () => {
  const body = { model: 'casa/gemini-test' }, ctx = { protocol: 'responses', state: {}, options: { legacyProvider: false } };
  assert.equal(onRequest(body, ctx), undefined);
  assert.equal(body.model, 'casa/gemini-test');
  assert.equal(ctx.state.originalModel, 'casa/gemini-test');
  assert.equal(ctx.state.toolCompat, true);
});
test('其他供应商、GPT、Claude 和未知协议保持逐字节不变', () => {
  for (const model of ['casa/gpt-test', 'casa/claude-test', 'google/gemini-test', 'auto/gemini-test', 'gemini-test']) {
    const body = { model, messages: [{ role: 'user', content: '原始正文' }] }, before = JSON.stringify(body), ctx = { protocol: 'chat', state: {} };
    assert.equal(onRequest(body, ctx), undefined); assert.equal(JSON.stringify(body), before); assert.deepEqual(ctx.state, {});
  }
  const body = { model: 'casa/gemini-test' };
  assert.equal(onRequest(body, { protocol: 'unknown', state: {} }), undefined);
  assert.equal(body.model, 'casa/gemini-test');
});
test('供应商别名通过真正的插件 options 传入，无需未声明的 package 字段', () => {
  const ctx = { protocol: 'chat', state: {}, options: { sourceProvider: '我的CASA', providerId: '我的插件', legacyProvider: true } };
  assert.equal(onRequest({ model: '我的CASA/gemini-test' }, ctx).model, '我的插件/gemini-test__chat');
});
test('中间件不导入 Node、依赖包或网络 API，可独立交给 moejs 执行', async () => {
  const code = await readFile(new URL('../route.middleware.js', import.meta.url), 'utf8');
  assert.equal(/\b(?:import|require|fetch|setTimeout|setInterval|process|Buffer)\b/.test(code), false);
  const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
  assert.equal(pkg.main, './plugin.mjs'); assert.equal(pkg.magpie.middleware, './route.middleware.js'); assert.equal(pkg.magpie.hooks, './gateway.mjs');
  assert.equal(pkg.magpie.options, undefined);
  assert.ok(Buffer.byteLength(pkg.magpie.name) <= 80); assert.ok(Buffer.byteLength(pkg.magpie.summary.zh) <= 300);
  assert.ok((await readFile(new URL('../assets/casa-logo.jpg', import.meta.url))).byteLength < 1_000_000);
});
test('多密钥按会话稳定选择，只使用 Gemini 密钥且不会把密钥暴露为 identity', async t => {
  const { options } = await fixture(t), resolve = makeCredentialResolver(options.magpieConfigDir), channel = { id: 'casa', keyName: 'gemini' };
  const one = await resolve(channel, 'gemini-test', 'session-a'), two = await resolve(channel, 'gemini-test', 'session-a');
  assert.deepEqual(one, two); assert.ok(one.key.includes('仅供离线测试')); assert.equal(one.identity.includes(one.key), false);
  const selected = new Set(); for (let i = 0; i < 32; i++) selected.add((await resolve(channel, 'gemini-test', `session-${i}`)).key);
  assert.equal(selected.size, 2);
});
