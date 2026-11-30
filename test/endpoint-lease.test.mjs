import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { mkdtemp, mkdir, writeFile, readFile, rm, rename, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { EndpointLease, PLUGIN_SPEC } from '../lib/endpoint-lease.mjs';
import { runtime } from '../lib/runtime.mjs';

const direct = 'https://example.invalid/v1beta', bridge = 'http://127.0.0.1:41327/v1beta';
async function fixture(t, gemini = direct) {
  const xdg = await mkdtemp(join(tmpdir(), 'casa-lease-')), configDir = join(xdg, 'magpie');
  await mkdir(configDir);
  t.after(() => rm(xdg, { recursive: true, force: true }));
  const providers = { providers: [
    { id: 'casa', gemini, chat: 'https://example.invalid/v1', keys: [{ name: 'gemini', key: '不应写入状态的密钥' }], models: ['gemini-carbon', 'gpt-test'] },
    { id: 'other', gemini: 'https://other.invalid/v1beta', arbitrary: ['原始值'] },
  ], extension: { untouched: true } };
  const plugins = { plugins: [{ spec: PLUGIN_SPEC, options: { nativeBridge: true, bridgePort: 41327 } }, { spec: 'other', options: { untouched: true } }] };
  const settings = JSON.stringify({ modelAPIs: { 'casa/gemini-carbon': 'gemini', 'casa/gemini-neon': 'chat', 'casa/gpt-test': 'responses' } });
  const put = (name, data) => writeFile(join(configDir, name), JSON.stringify(data));
  const get = async name => JSON.parse(await readFile(join(configDir, name), 'utf8'));
  await put('providers.json', providers); await put('plugins.json', plugins); await writeFile(join(configDir, 'settings.json'), settings);
  const lifecycle = new EventEmitter();
  const make = (options = {}) => new EndpointLease({ configDir, logDir: join(configDir, 'runtime'), ...options });
  const start = (options = {}, watchChanges = false) => {
    const lease = make(options).start({ lifecycle, watchChanges }); t.after(() => lease.close()); return lease;
  };
  return { configDir, xdg, providers, plugins, settings, put, get, lifecycle, make, start };
}

test('接管前持久保存真实原地址，状态不含凭据；只更改一个端点字段', async t => {
  const f = await fixture(t), lease = f.start();
  assert.equal(lease.status, 'managed');
  const expected = structuredClone(f.providers); expected.providers[0].gemini = bridge;
  assert.deepEqual(await f.get('providers.json'), expected);
  assert.deepEqual(await f.get('plugins.json'), f.plugins);
  assert.equal(await readFile(join(f.configDir, 'settings.json'), 'utf8'), f.settings);
  const saved = await f.get('runtime/native-endpoint.json'); assert.equal(saved.originalEndpoint, direct);
  assert.equal(JSON.stringify(saved).includes('密钥'), false);
  for (const name of ['providers.json', 'runtime/native-endpoint.json']) assert.equal((await stat(join(f.configDir, name))).mode & 0o777, 0o600);
});

for (const method of ['off', 'remove', 'nativeBridge']) test(`${method} 后同步恢复原地址，并能再次启用`, async t => {
  const f = await fixture(t), lease = f.start();
  if (method === 'off') f.plugins.plugins[0].off = true;
  if (method === 'remove') f.plugins.plugins.shift();
  if (method === 'nativeBridge') f.plugins.plugins[0].options.nativeBridge = false;
  await f.put('plugins.json', f.plugins);
  assert.equal(lease.restoreIfInactive(), true);
  assert.deepEqual(await f.get('providers.json'), f.providers);
  assert.equal(lease.restoreIfInactive(), false);
  f.plugins.plugins[0] = { spec: PLUGIN_SPEC, options: { nativeBridge: true } };
  await f.put('plugins.json', f.plugins); f.start();
  assert.equal((await f.get('providers.json')).providers[0].gemini, bridge);
  // 旧宿主的迟到退出不能恢复新宿主已接管的地址。
  f.lifecycle.emit('exit'); assert.equal((await f.get('providers.json')).providers[0].gemini, bridge);
});

test('原生目录监听能识别前端的原子替换；停用期间不自动重新启用', async t => {
  const f = await fixture(t); f.start({}, true);
  f.plugins.plugins[0].off = true;
  await f.put('plugins.new', f.plugins); await rename(join(f.configDir, 'plugins.new'), join(f.configDir, 'plugins.json'));
  await t.waitFor(async () => (await f.get('providers.json')).providers[0].gemini === direct, { interval: 10, timeout: 2000 });
  assert.equal((await f.get('plugins.json')).plugins[0].off, true);
});

test('退出清理无需等待异步文件事件，活动插件的宿主换代不恢复端点', async t => {
  const f = await fixture(t); f.start();
  f.lifecycle.emit('exit'); assert.equal((await f.get('providers.json')).providers[0].gemini, bridge);
  f.plugins.plugins[0].off = true; await f.put('plugins.json', f.plugins);
  f.lifecycle.emit('exit'); assert.deepEqual(await f.get('providers.json'), f.providers);
});

test('用户在运行中另改地址时不覆盖，其他字段的并发修改保留', async t => {
  const f = await fixture(t), lease = f.start();
  const changed = await f.get('providers.json'); changed.providers[0].gemini = 'https://new.invalid/v1beta'; changed.extension.added = '保留';
  await f.put('providers.json', changed); f.plugins.plugins[0].off = true; await f.put('plugins.json', f.plugins);
  assert.equal(lease.restoreIfInactive(), false); assert.deepEqual(await f.get('providers.json'), changed);
  changed.providers[0].gemini = bridge; await f.put('providers.json', changed);
  lease.restoreIfInactive(); changed.providers[0].gemini = direct; assert.deepEqual(await f.get('providers.json'), changed);
});

test('停用时换过原站则再次启用保存新地址，而不是恢复过期备份', async t => {
  const f = await fixture(t), lease = f.start();
  f.plugins.plugins[0].off = true; await f.put('plugins.json', f.plugins); lease.restoreIfInactive();
  f.providers.providers[0].gemini = 'https://new.invalid/v1beta'; await f.put('providers.json', f.providers);
  delete f.plugins.plugins[0].off; await f.put('plugins.json', f.plugins); const second = f.start();
  f.plugins.plugins[0].off = true; await f.put('plugins.json', f.plugins); second.restoreIfInactive();
  assert.equal((await f.get('providers.json')).providers[0].gemini, 'https://new.invalid/v1beta');
});

test('多宿主排空时旧实例不能用过期原址抢先恢复新实例的地址', async t => {
  const f = await fixture(t), old = f.start();
  f.plugins.plugins[0].off = true; await f.put('plugins.json', f.plugins); old.restoreIfInactive();
  f.providers.providers[0].gemini = 'https://new.invalid/v1beta'; await f.put('providers.json', f.providers);
  delete f.plugins.plugins[0].off; await f.put('plugins.json', f.plugins); const current = f.start();
  f.plugins.plugins[0].off = true; await f.put('plugins.json', f.plugins);
  assert.equal(old.restoreIfInactive(), false);
  assert.equal((await f.get('providers.json')).providers[0].gemini, bridge);
  assert.equal(current.restoreIfInactive(), true);
  assert.equal((await f.get('providers.json')).providers[0].gemini, 'https://new.invalid/v1beta');
});

test('旧版回环地址缺少原址时不猜测，有明确原址才允许迁移', async t => {
  const f = await fixture(t, bridge), before = await readFile(join(f.configDir, 'providers.json'), 'utf8');
  assert.equal(f.start().status, 'original_endpoint_missing');
  assert.equal(await readFile(join(f.configDir, 'providers.json'), 'utf8'), before);
  const lease = f.start({ originalGeminiEndpoint: direct });
  f.plugins.plugins[0].off = true; await f.put('plugins.json', f.plugins); lease.restoreIfInactive();
  assert.equal((await f.get('providers.json')).providers[0].gemini, direct);
});

test('插件配置暂不可读或损坏不被当成停用，不写坏供应商配置', async t => {
  const f = await fixture(t), lease = f.start();
  await writeFile(join(f.configDir, 'plugins.json'), '{unfinished');
  assert.throws(() => lease.restoreIfInactive());
  assert.equal((await f.get('providers.json')).providers[0].gemini, bridge);
  f.lifecycle.emit('exit'); assert.equal(lease.status, 'restore_failed');
  f.plugins.plugins[0].off = true; await f.put('plugins.json', f.plugins);
  await writeFile(join(f.configDir, 'providers.json'), '{unfinished');
  assert.throws(() => lease.restoreIfInactive());
  assert.equal(await readFile(join(f.configDir, 'providers.json'), 'utf8'), '{unfinished');
});

test('未启用插件、错误来源和重复条目不能自动接管', async t => {
  const f = await fixture(t); f.plugins.plugins[0].off = true; await f.put('plugins.json', f.plugins);
  assert.equal(f.start().status, 'unmanaged'); assert.deepEqual(await f.get('providers.json'), f.providers);
  delete f.plugins.plugins[0].off; f.plugins.plugins[0].options.sourceProvider = 'elsewhere'; await f.put('plugins.json', f.plugins);
  assert.equal(f.start().status, 'unmanaged');
  f.plugins.plugins.push({ spec: PLUGIN_SPEC + '#old' }); await f.put('plugins.json', f.plugins);
  assert.throws(() => f.start()); assert.deepEqual(await f.get('providers.json'), f.providers);
});

test('非 Gemini 误用 Gemini 端点或缺少 Chat/密钥时不接管', async t => {
  const f = await fixture(t);
  await f.put('settings.json', { modelAPIs: { 'casa/gpt-test': 'gemini' } });
  assert.equal(f.start().status, 'non_gemini_scope_conflict');
  await writeFile(join(f.configDir, 'settings.json'), f.settings);
  delete f.providers.providers[0].chat; await f.put('providers.json', f.providers);
  assert.equal(f.start().status, 'upstream_not_configured');
  f.providers.providers[0].chat = 'https://example.invalid/v1'; f.providers.providers[0].keys[0].off = true;
  await f.put('providers.json', f.providers); assert.equal(f.start().status, 'upstream_not_configured');
  assert.deepEqual(await f.get('providers.json'), f.providers);
});

for (const bad of ['https://secret@example.invalid/v1beta', 'https://example.invalid/v1beta?key=secret', 'http://127.0.0.1:41328/v1beta']) test(`不自动接管携带凭据或其他本地桥的原址：${new URL(bad).host}`, async t => {
  const f = await fixture(t, bad); assert.notEqual(f.start().status, 'managed');
  assert.deepEqual(await f.get('providers.json'), f.providers);
});

test('真实子进程模拟 MagPie 关闭 stdin，exit 清理恢复地址', async t => {
  const f = await fixture(t), script = join(f.configDir, 'host.mjs');
  await writeFile(script, `import {EndpointLease} from ${JSON.stringify(new URL('../lib/endpoint-lease.mjs', import.meta.url).href)};\nimport {createInterface} from 'node:readline';\nnew EndpointLease({configDir:process.argv[2],logDir:process.argv[2]+'/runtime'}).start({watchChanges:false});\ncreateInterface({input:process.stdin}).on('close',()=>process.exit(0));\nconsole.log('ready');\n`);
  const child = spawn(process.execPath, [script, f.configDir], { stdio: ['pipe', 'pipe', 'pipe'] });
  t.after(() => child.kill());
  let error = ''; child.stderr.on('data', d => { error += d; });
  await once(child.stdout, 'data');
  const exit = once(child, 'exit');
  f.plugins.plugins[0].off = true; await f.put('plugins.json', f.plugins); child.stdin.end();
  const [code] = await exit; assert.equal(code, 0, error);
  assert.deepEqual(await f.get('providers.json'), f.providers);
});

async function recover(f, directory) {
  const child = spawn(process.execPath, [new URL('../scripts/configure-native.mjs', import.meta.url).pathname, 'restore-managed', directory], { env: { ...process.env, XDG_CONFIG_HOME: f.xdg }, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '', err = '';
  child.stdout.on('data', d => { out += d; }); child.stderr.on('data', d => { err += d; });
  const [code] = await once(child, 'exit'); return { code, out, err };
}

test('宿主不再运行时应急恢复可独立执行，同时关闭自动接管防止重新接回', async t => {
  const f = await fixture(t), lease = f.start(); lease.close();
  const result = await recover(f, join(f.configDir, 'runtime')); assert.equal(result.code, 0, result.err);
  assert.deepEqual(await f.get('providers.json'), f.providers);
  assert.equal((await f.get('plugins.json')).plugins[0].options.nativeBridge, false);
  assert.equal(result.out.includes('不应写入状态的密钥'), false);
  assert.equal(f.start().status, 'unmanaged');
});

test('应急恢复不能覆盖用户另改的端点', async t => {
  const f = await fixture(t), lease = f.start(); lease.close();
  f.providers.providers[0].gemini = 'https://new.invalid/v1beta'; await f.put('providers.json', f.providers);
  const before = await readFile(join(f.configDir, 'providers.json'), 'utf8');
  assert.notEqual((await recover(f, join(f.configDir, 'runtime'))).code, 0);
  assert.equal(await readFile(join(f.configDir, 'providers.json'), 'utf8'), before);
  assert.equal((await f.get('plugins.json')).plugins[0].options.nativeBridge, true);
});

test('实际 runtime 取得桥端口后接管地址，停用后恢复；不启动另一个 MagPie', async t => {
  const f = await fixture(t), listener = createServer();
  await new Promise(resolve => listener.listen(0, '127.0.0.1', resolve));
  const port = listener.address().port; await new Promise(resolve => listener.close(resolve));
  f.plugins.plugins[0].options.bridgePort = port; await f.put('plugins.json', f.plugins);
  const value = await runtime({ nativeBridge: true, bridgePort: port, magpieConfigDir: f.configDir, runtimeDir: join(f.configDir, 'runtime') });
  t.after(async () => { value.lease.close(); value.server.closeAllConnections(); await new Promise(resolve => value.server.close(resolve)); });
  assert.equal((await f.get('providers.json')).providers[0].gemini, `http://127.0.0.1:${port}/v1beta`);
  const health = await (await fetch(`http://127.0.0.1:${port}/health`)).json(); assert.equal(health.plugin, 'magpie-casa-gemini-compat');
  f.plugins.plugins[0].off = true; await f.put('plugins.json', f.plugins);
  assert.equal(value.lease.restoreIfInactive(), true);
  assert.deepEqual(await f.get('providers.json'), f.providers);
});
