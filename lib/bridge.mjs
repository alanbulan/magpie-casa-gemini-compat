import { createServer } from 'node:http';
import { Readable } from 'node:stream';
import { timingSafeEqual } from 'node:crypto';
import { sourceProvider } from './config.mjs';
import { magpieModelAlias } from './magpie-models.mjs';
import { PLUGIN_VERSION } from './package-info.mjs';

// 传输协议版本，兼容补丁升级不改变它；用于平滑接管旧宿主。
export const BRIDGE_VERSION = '0.2.0';
export const DEFAULT_PORT = 41327;
const same = (a, b) => Buffer.byteLength(a) === Buffer.byteLength(b) && timingSafeEqual(Buffer.from(a), Buffer.from(b));

// 监听器由 MagPie 的插件宿主持有，随宿主退出释放；不会启动第二个 MagPie 或后台守护进程。
export async function startBridge({ gateway, configDir, sourceId = 'casa', port = DEFAULT_PORT }) {
  if (!Number.isSafeInteger(port) || port < 1024 || port > 65535) throw new Error('兼容桥端口必须在 1024 到 65535 之间');
  const server = createServer(async (req, res) => {
    const abort = new AbortController();
    req.on('aborted', () => abort.abort()); res.on('close', () => { if (!res.writableFinished) abort.abort(); });
    try {
      if (req.method === 'GET' && req.url === '/health') { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ plugin: 'magpie-casa-gemini-compat', version: BRIDGE_VERSION, packageVersion: PLUGIN_VERSION })); return; }
      const match = /^\/v1beta\/models\/(gemini-[^/:?]+):(generateContent|streamGenerateContent)(?:\?[^]*)?$/.exec(req.url ?? '');
      if (req.method !== 'POST' || !match) { res.writeHead(404); res.end(); return; }
      const source = await sourceProvider(sourceId, configDir);
      const incoming = String(req.headers['x-goog-api-key'] ?? String(req.headers.authorization ?? '').replace(/^Bearer /i, ''));
      const keys = [{ key: source.key, name: source.keyName }, ...(source.keys ?? [])].filter(k => !k.off && k.name === 'gemini' && typeof k.key === 'string' && k.key);
      if (!incoming || !keys.some(k => same(k.key, incoming))) { res.writeHead(401); res.end(); return; }
      const headers = new Headers();
      for (const name of ['content-type', 'x-session-id', 'x-magpie-session', 'x-magpie-conversation']) if (req.headers[name]) headers.set(name, String(req.headers[name]));
      const request = new Request(`http://127.0.0.1:${port}${req.url}`, { method: 'POST', headers, body: Readable.toWeb(req), duplex: 'half', signal: abort.signal });
      const modelAlias = magpieModelAlias(decodeURIComponent(match[1]), source.models);
      const response = await gateway.handle(request, { sourceId, key: incoming, ...(modelAlias ? { modelAlias } : {}) });
      res.writeHead(response.status, Object.fromEntries(response.headers));
      // 先写出 SSE 响应头，再由引擎发注释心跳。
      res.flushHeaders();
      if (response.body) {
        const reader = response.body.getReader();
        try {
          for (;;) {
            const { done, value } = await reader.read(); if (done) break;
            if (abort.signal.aborted) break;
            if (!res.write(value)) await new Promise(resolve => { const done = () => { res.off('drain', done); res.off('close', done); resolve(); }; res.once('drain', done); res.once('close', done); });
          }
        } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
      }
      res.end();
    } catch {
      if (!res.headersSent) { res.writeHead(502, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: { code: 502, status: 'UNAVAILABLE', message: 'CASA Gemini 兼容桥暂不可用' } })); }
      else res.destroy();
    }
  });
  server.requestTimeout = 0; server.headersTimeout = 15000;
  try {
    await new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, '127.0.0.1', () => { server.off('error', reject); resolve(); }); });
    server.unref(); return server;
  } catch (error) {
    if (error.code !== 'EADDRINUSE') throw error;
    // CLI 的临时插件宿主可与现有宿主共存；绝不抢占无关端口。
    const health = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(1000) }).then(r => r.json()).catch(() => null);
    if (health?.plugin !== 'magpie-casa-gemini-compat' || health.version !== BRIDGE_VERSION) throw new Error('兼容桥端口被其他服务或旧版本占用');
    return null;
  }
}
