import { appendFile, mkdir } from 'node:fs/promises';
import { loadConfig, magpieConfigDir, makeCredentialResolver } from './config.mjs';
import { Gateway } from './engine.mjs';
import { startBridge } from './bridge.mjs';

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
        appendFile(`${logDir}/diagnostics.jsonl`, `${JSON.stringify({ time: new Date().toISOString(), ...entry })}\n`, { mode: 0o600 }).catch(() => {});
      } }).init();
      const server = options.nativeBridge ? await startBridge({ gateway, configDir, sourceId, port: options.bridgePort }) : null;
      return { gateway, server, config, configDir };
    })().catch(error => { runtimes.delete(key); throw error; });
    runtimes.set(key, pending);
  }
  return runtimes.get(key);
}
