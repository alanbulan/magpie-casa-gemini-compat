import { runtime } from './lib/runtime.mjs';
import { modelRoute } from './lib/route-status.mjs';

// 网关钩子确保原 CASA 的请求到来前，插件宿主已经建立本地兼容传输。
// 不重写 model，也不拦截每个 SSE 事件；厂商、账户、模型由 MagPie 自己记账。
export async function onRequest(body, ctx) {
  const source = ctx.options?.sourceProvider ?? 'casa';
  const requested = [body.model, ctx.model].find(model => typeof model === 'string' && model.startsWith(`${source}/gemini-`));
  if (!ctx.options?.nativeBridge || !requested) return;
  const { routes } = await runtime(ctx.options);
  const status = await routes.inspect();
  const model = modelRoute(status, requested);
  ctx.report?.(model?.status ?? (status.status === 'unavailable' ? 'unavailable' : 'unbound'));
}
