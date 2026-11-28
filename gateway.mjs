import { runtime } from './lib/runtime.mjs';

// 网关钩子确保原 CASA 的请求到来前，插件宿主已经建立本地兼容传输。
// 不重写 model，也不拦截每个 SSE 事件；厂商、账户、模型由 MagPie 自己记账。
export async function onRequest(body, ctx) {
  const source = ctx.options?.sourceProvider ?? 'casa';
  if (!ctx.options?.nativeBridge || !String(body.model ?? ctx.model ?? '').startsWith(`${source}/gemini-`)) return;
  await runtime(ctx.options);
  ctx.report?.('ready');
}
