import { readFile, writeFile, rename } from 'node:fs/promises';
import { DEFAULT_PORT } from './bridge.mjs';

// 检查宿主实际配置，不把“监听器已启动”当成“模型已接入”。
// 结果只保留模型、协议与固定原因，不保存地址、密钥或请求正文。
export function routeStatus(providers, settings, sourceId = 'casa', port = DEFAULT_PORT) {
  const provider = providers.providers?.find(p => p.id === sourceId);
  if (!provider) return { status: 'unbound', reason: 'provider_missing', models: [] };
  let endpointMatches = false;
  try {
    const url = new URL(provider.gemini);
    endpointMatches = url.protocol === 'http:' && url.hostname === '127.0.0.1' && url.port === String(port)
      && url.pathname.replace(/\/$/, '') === '/v1beta' && !url.username && !url.password && !url.search && !url.hash;
  } catch {}
  const models = (provider.models ?? []).filter(m => m.startsWith('gemini-')).map(model => {
    const id = `${sourceId}/${model}`, api = settings.modelAPIs?.[id] ?? 'auto';
    const reason = api !== 'gemini' ? 'api_bypasses_bridge' : !endpointMatches ? 'endpoint_bypasses_bridge' : 'bridge_configured';
    return { model: id, api, status: reason === 'bridge_configured' ? 'ready' : 'unbound', reason };
  });
  return { status: models.length && models.every(m => m.status === 'ready') ? 'ready' : 'unbound', models };
}

export function modelRoute(status, model) {
  // 档位不是另一模型；不推断路由组、客户端别名或其他供应商的归属。
  const id = String(model).replace(/\[1m\]$/, '').replace(/:(?:none|minimal|low|medium|high|xhigh|max)$/, '');
  return status.models?.find(m => m.model === id);
}

export class RouteMonitor {
  constructor({ configDir, logDir, sourceId = 'casa', port = DEFAULT_PORT }) {
    Object.assign(this, { configDir, logDir, sourceId, port });
    this.saved = ''; this.notified = ''; this.notify = null; this.pending = null;
  }
  async inspect() {
    if (this.pending) return this.pending;
    this.pending = this.read().finally(() => { this.pending = null; });
    return this.pending;
  }
  async read() {
    let status;
    try {
      const [providers, settings] = await Promise.all(['providers.json', 'settings.json'].map(async name => JSON.parse(await readFile(`${this.configDir}/${name}`, 'utf8'))));
      status = routeStatus(providers, settings, this.sourceId, this.port);
    } catch { status = { status: 'unavailable', reason: 'configuration_unreadable', models: [] }; }
    const key = JSON.stringify(status);
    if (key !== this.saved) {
      // 原子替换避免状态读取器遇到半份 JSON；文件只在配置变化时写入。
      const file = `${this.logDir}/route-status.json`, temporary = `${file}.${process.pid}.tmp`;
      try { await writeFile(temporary, JSON.stringify({ time: new Date().toISOString(), ...status }) + '\n', { mode: 0o600 }); await rename(temporary, file); this.saved = key; } catch {}
    }
    if (this.notify && key !== this.notified) {
      if (status.status === 'ready') this.notified = key;
      else {
        const bypass = status.models.filter(m => m.status !== 'ready').map(m => `${m.model}（${m.api}）`).join('、');
        const message = bypass
          ? `${bypass} 未接入同步兼容桥。请将需要兼容的模型 API 设为 Gemini，并确认 CASA Gemini 地址指向本地桥；只启用插件不会接管 Chat。`
          : '无法确认模型是否接入同步兼容桥，请检查供应商与模型 API 配置。';
        try { await this.notify(message); this.notified = key; } catch {}
      }
    }
    return status;
  }
}
