import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, stat, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { routeStatus, modelRoute, RouteMonitor } from '../lib/route-status.mjs';

const provider = (gemini = 'http://127.0.0.1:41327/v1beta') => ({ providers: [{ id: 'casa', gemini, key: '不能出现在报告中的密钥', models: ['gemini-carbon', 'gemini-neon', 'gpt-test', 'claude-test'] }] });
const settings = () => ({ modelAPIs: { 'casa/gemini-carbon': 'gemini', 'casa/gemini-neon': 'chat', 'casa/gpt-test': 'responses' } });

test('逐模型识别桥接与旁路，启用桥不等于 Chat 已接入', () => {
  const p = provider(), s = settings(), before = JSON.stringify([p, s]);
  const result = routeStatus(p, s);
  assert.equal(result.status, 'unbound'); assert.equal(result.models.length, 2);
  assert.equal(modelRoute(result, 'casa/gemini-carbon:high[1m]').status, 'ready');
  assert.equal(modelRoute(result, 'casa/gemini-neon').reason, 'api_bypasses_bridge');
  assert.equal(modelRoute(result, 'other/gemini-carbon'), undefined);
  assert.equal(modelRoute(result, 'group/carbon'), undefined);
  assert.equal(JSON.stringify([p, s]), before);
  assert.equal(JSON.stringify(result).includes('密钥'), false);
});

test('原站、错误端口、伪装本地地址和自动协议均不能误报桥接就绪', () => {
  for (const url of ['https://apikey.casa/v1beta', 'http://127.0.0.1:41328/v1beta', 'http://127.0.0.1:41327/other', 'http://127.0.0.1.evil.test:41327/v1beta', 'http://secret@127.0.0.1:41327/v1beta', 'http://127.0.0.1:41327/v1beta?key=secret', 'not-a-url']) {
    assert.equal(modelRoute(routeStatus(provider(url), settings()), 'casa/gemini-carbon').reason, 'endpoint_bypasses_bridge');
  }
  assert.equal(routeStatus(provider(), {}).models[0].status, 'unbound');
  assert.equal(routeStatus({ providers: [] }, {}).reason, 'provider_missing');
  const p = provider('http://127.0.0.1:42101/v1beta/'); p.providers[0].id = 'custom';
  const r = routeStatus(p, { modelAPIs: { 'custom/gemini-carbon': 'gemini', 'custom/gemini-neon': 'gemini' } }, 'custom', 42101);
  assert.equal(r.status, 'ready');
});

test('状态刷新、中文提醒去重与只读检查不改变宿主配置', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'casa-routes-')); t.after(() => rm(dir, { recursive: true, force: true }));
  const logDir = join(dir, 'logs'); await mkdir(logDir);
  const p = JSON.stringify(provider()), s = settings();
  await writeFile(join(dir, 'providers.json'), p); await writeFile(join(dir, 'settings.json'), JSON.stringify(s));
  const monitor = new RouteMonitor({ configDir: dir, logDir }), warnings = [];
  monitor.notify = async message => warnings.push(message);
  const results = await Promise.all([monitor.inspect(), monitor.inspect()]);
  assert.equal(results[0].status, 'unbound'); assert.equal(warnings.length, 1);
  assert.match(warnings[0], /gemini-neon（chat）.*未接入/);
  await monitor.inspect(); assert.equal(warnings.length, 1);
  assert.equal(await readFile(join(dir, 'providers.json'), 'utf8'), p);
  assert.equal(await readFile(join(dir, 'settings.json'), 'utf8'), JSON.stringify(s));
  s.modelAPIs['casa/gemini-neon'] = 'gemini'; await writeFile(join(dir, 'settings.json'), JSON.stringify(s));
  assert.equal((await monitor.inspect()).status, 'ready'); assert.equal(warnings.length, 1);
  s.modelAPIs['casa/gemini-carbon'] = 'chat'; await writeFile(join(dir, 'settings.json'), JSON.stringify(s));
  assert.equal((await monitor.inspect()).status, 'unbound'); assert.equal(warnings.length, 2);
  const report = await readFile(join(logDir, 'route-status.json'), 'utf8');
  assert.equal(JSON.parse(report).models[0].reason, 'api_bypasses_bridge'); assert.equal(report.includes('密钥'), false);
  assert.equal((await stat(join(logDir, 'route-status.json'))).mode & 0o777, 0o600);
  await writeFile(join(dir, 'settings.json'), '{broken');
  assert.equal((await monitor.inspect()).status, 'unavailable');
});
