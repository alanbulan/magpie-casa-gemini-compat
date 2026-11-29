import { appendFile, mkdir } from 'node:fs/promises';
import { loadConfig, magpieConfigDir, makeCredentialResolver } from './config.mjs';
import { Gateway } from './engine.mjs';
import { startBridge } from './bridge.mjs';
import { RouteMonitor } from './route-status.mjs';
import { PLUGIN_VERSION } from './package-info.mjs';

const runtimes = new Map();
export async function runtime(options = {}) {
  const key = JSON.stringify(options);
  if (!runtimes.has(key)) {
    const pending = (async () => {
      const config = await loadConfig(options.configPath ?? new URL('../config.json', import.meta.url));
      const sourceId = options.sourceProvider ?? config.sourceProvider;
      config.sourceProvider = sourceId;
      for (const c of config.channels) if (!c.sourceProvider || c.sourceProvider === 'casa') c.sourceProvider = sourceId;
      const configDir = options.magpieConfigDir ?? magpieConfigDir();
      const logDir = options.runtimeDir ?? `${configDir}/plugin-work/${config.providerId}`;
      await mkdir(logDir, { recursive: true, mode: 0o700 });
      const gateway = await new Gateway({ config, credentialResolver: makeCredentialResolver(configDir), logger: entry => {
        appendFile(`${logDir}/diagnostics.jsonl`, `${JSON.stringify({ time: new Date().toISOString(), plugin_version: PLUGIN_VERSION, ...entry })}\n`, { mode: 0o600 }).catch(() => {});
      } }).init();
      const server = options.nativeBridge ? await startBridge({ gateway, configDir, sourceId, port: options.bridgePort }) : null;
      const routes = options.nativeBridge ? new RouteMonitor({ configDir, logDir, sourceId, port: options.bridgePort }) : null;
      return { gateway, server, config, configDir, sourceId, routes };
    })().catch(error => { runtimes.delete(key); throw error; });
    runtimes.set(key, pending);
  }
  const value = await runtimes.get(key);
  // 更新期间可能暂时复用还在排空请求的旧宿主；它退出后，新宿主必须接管监听。
  if (options.nativeBridge && !value.server) {
    value.starting ??= startBridge({ gateway: value.gateway, configDir: value.configDir, sourceId: value.sourceId, port: options.bridgePort })
      .then(server => { value.server = server; }).finally(() => { value.starting = null; });
    await value.starting;
  }
  return value;
}
