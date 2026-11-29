// 只读检查当前宿主配置与已有桥，不启动 MagPie、不修改模型或发送上游请求。
import { readFile } from 'node:fs/promises';
import { magpieConfigDir, loadConfig } from '../lib/config.mjs';
import { routeStatus } from '../lib/route-status.mjs';
import { DEFAULT_PORT, BRIDGE_VERSION } from '../lib/bridge.mjs';

const root = magpieConfigDir();
const plugins = JSON.parse(await readFile(`${root}/plugins.json`, 'utf8'));
const entry = plugins.plugins?.find(p => /^github:alanbulan\/magpie-casa-gemini-compat(?:#|$)/.test(p.spec));
if (!entry) throw Error('未找到从 GitHub 安装的 CASA Gemini 插件');
const options = entry.options ?? {}, config = await loadConfig(options.configPath ?? new URL('../config.json', import.meta.url));
const dir = options.magpieConfigDir ?? root, port = options.bridgePort ?? DEFAULT_PORT;
const [providers, settings] = await Promise.all(['providers.json', 'settings.json'].map(async name => JSON.parse(await readFile(`${dir}/${name}`, 'utf8'))));
const result = routeStatus(providers, settings, options.sourceProvider ?? config.sourceProvider, port);
const health = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(1500) }).then(r => r.ok ? r.json() : null).catch(() => null);
const healthy = health?.plugin === 'magpie-casa-gemini-compat' && health.version === BRIDGE_VERSION;
const reasons = { bridge_configured: '桥接配置就绪', api_bypasses_bridge: '当前 API 绕过插件，请将需要接管的模型设为 Gemini', endpoint_bypasses_bridge: 'Gemini 地址未指向当前插件桥' };
const enabled = !entry.off && options.nativeBridge === true;
console.log(JSON.stringify({ 插件启用: !entry.off, 同步桥选项启用: options.nativeBridge === true, 桥健康: healthy, 模型: result.models.map(m => ({ 模型: m.model, API: m.api, 状态: !enabled ? '插件或桥未启用' : !healthy ? '桥未就绪' : reasons[m.reason] })), 说明: '这是路由配置检查，不代表上游可用或缓存命中；不输出凭据或请求正文。' }, null, 2));
if (!enabled || !healthy || result.status !== 'ready') process.exitCode = 1;
