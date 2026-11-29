import { runtime } from './lib/runtime.mjs';
import { sourceProvider } from './lib/config.mjs';

const protocols = { responses: '@ai-sdk/openai', chat: '@ai-sdk/openai-compatible', anthropic: '@ai-sdk/anthropic', gemini: '@ai-sdk/google' };

export default async function CasaToolCompat(input, options = {}) {
  const { gateway, config: configuration, configDir, routes } = await runtime(options);
  if (routes) {
    if (typeof input?.client?.tui?.showToast === 'function') routes.notify = message => input.client.tui.showToast({ body: { title: 'CASA Gemini 兼容桥未接入', message, variant: 'warning' } });
    await routes.inspect();
  }
  // 原供应商模式不注册第二个厂商。旧入口仅供显式回滚或独立协议验收。
  if (!options.legacyProvider) return {};
  const sourceId = configuration.sourceProvider;
  const providerId = options.providerId ?? configuration.providerId;
  const source = await sourceProvider(sourceId, configDir);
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
