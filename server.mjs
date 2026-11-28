import http from 'node:http';
import { Readable } from 'node:stream';
import { once } from 'node:events';
import { appendFile, mkdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { Gateway } from './lib/engine.mjs';
import { loadConfig, makeCredentialResolver } from './lib/config.mjs';
import { hash } from './lib/util.mjs';

const token = process.env.CASA_COMPAT_LOCAL_KEY;
if (!token || token.length < 16) throw new Error('请把 CASA_COMPAT_LOCAL_KEY 设置为至少 16 个字符的本地客户端密钥');
const config = await loadConfig(process.env.CASA_COMPAT_CONFIG);
const dir = `${homedir()}/.config/magpie/plugin-work/casa-tool-compat`;
await mkdir(dir, { recursive: true, mode: 0o700 });
const gateway = await new Gateway({ config, credentialResolver: makeCredentialResolver(), logger: e => appendFile(`${dir}/diagnostics.jsonl`, JSON.stringify(e) + '\n', { mode: 0o600 }).catch(() => {}) }).init();
const server = http.createServer(async (req, res) => {
  const authorization = req.headers.authorization?.replace(/^Bearer /, '') ?? req.headers['x-api-key'] ?? req.headers['x-goog-api-key'];
  if (authorization !== token) { res.writeHead(401, { 'content-type': 'application/json' }); res.end('{"error":{"message":"本地客户端密钥无效"}}'); return; }
  const abort = new AbortController();
  res.on('close', () => { if (!res.writableEnded) abort.abort(); });
  try {
    let bytes = 0; const chunks = [];
    for await (const chunk of req) { bytes += chunk.length; if (bytes > config.maxRequestBytes) { res.writeHead(413); res.end(); return; } chunks.push(chunk); }
    const headers = new Headers();
    for (const [key, value] of Object.entries(req.headers)) if (value !== undefined) headers.set(key, Array.isArray(value) ? value.join(',') : value);
    headers.set('x-compat-owner', hash(token));
    const response = await gateway.handle(new Request(`http://127.0.0.1${req.url}`, { method: req.method, headers, body: Buffer.concat(chunks), signal: abort.signal }));
    res.writeHead(response.status, Object.fromEntries(response.headers));
    for await (const chunk of Readable.fromWeb(response.body)) { if (!res.write(chunk)) await once(res, 'drain', { signal: abort.signal }); }
    res.end();
  } catch { if (!res.headersSent) res.writeHead(500); res.end(); }
});
server.listen(Number(process.env.CASA_COMPAT_PORT ?? 3436), '127.0.0.1', () => console.log(`CASA Gemini 兼容代理： http://127.0.0.1:${server.address().port}/v1`));
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => server.close(() => process.exit(0)));
