import { appendFile, mkdir } from 'node:fs/promises';
import { loadConfig, magpieConfigDir, makeCredentialResolver, sourceProvider } from './lib/config.mjs';
import { Gateway } from './lib/engine.mjs';

const protocols = { responses: '@ai-sdk/openai', chat: '@ai-sdk/openai-compatible', anthropic: '@ai-sdk/anthropic', gemini: '@ai-sdk/google' };

export default async function CasaToolCompat(_input, options = {}) {
  const configuration = await loadConfig(options.configPath ?? new URL('./config.json', import.meta.url));
  const sourceId = options.sourceProvider ?? configuration.sourceProvider;
  const providerId = options.providerId ?? configuration.providerId;
  configuration.sourceProvider = sourceId;
  for (const channel of configuration.channels) if (!channel.sourceProvider || channel.sourceProvider === 'casa') channel.sourceProvider = sourceId;
  const configDir = options.magpieConfigDir ?? magpieConfigDir();
  const source = await sourceProvider(sourceId, configDir);
  const logDir = options.runtimeDir ?? `${configDir}/plugin-work/${providerId}`;
  await mkdir(logDir, { recursive: true, mode: 0o700 });
  const gateway = await new Gateway({ config: configuration, credentialResolver: makeCredentialResolver(configDir), logger: entry => {
    // 日志仅含哈希、计数和脱敏片段；日志失败不影响工具调用。
    appendFile(`${logDir}/diagnostics.jsonl`, `${JSON.stringify({ time: new Date().toISOString(), ...entry })}\n`, { mode: 0o600 }).catch(() => {});
  } }).init();
  const models = {};
  for (const model of source.models ?? []) {
    if (!model.startsWith('gemini-')) continue;
    for (const [protocol, npm] of Object.entries(protocols)) models[`${model}__${protocol}`] = {
      id: model, name: `${model} · CASA Gemini 兼容 · ${protocol}`,
      provider: { npm, api: 'https://casa-tool-compat.invalid/v1' },
      limit: { context: source.contexts?.[model] ?? source.contexts?.['*'] ?? 200000, output: 32000 },
      tool_call: true, reasoning: true, modalities: { input: ['text', 'image'], output: ['text'] },
    };
  }
  return {
    config: async cfg => { cfg.provider ??= {}; cfg.provider[providerId] ??= { name: 'CASA Gemini 工具与缓存兼容', npm: '@ai-sdk/openai-compatible', api: 'https://casa-tool-compat.invalid/v1', models }; },
    auth: {
      provider: providerId,
      methods: [{ type: 'api', keyless: true, label: '引用现有 CASA 配置', placeholder: 'existing-casa', authorize: async () => { await sourceProvider(sourceId, configDir); return { type: 'success', key: `local-reference:${sourceId}`, metadata: { sourceProvider: sourceId } }; } }],
      loader: async getAuth => {
        if (getAuth) {
          const auth = await getAuth();
          if (auth?.type !== 'api' || auth.key !== `local-reference:${sourceId}`) throw Object.assign(new Error('请先登录插件的“引用现有 CASA 配置”方式'), { signIn: 'expired' });
        }
        return { apiKey: `local-reference:${sourceId}`, fetch: async (url, init = {}) => gateway.handle(new Request(url, init)) };
      },
    },
  };
}
