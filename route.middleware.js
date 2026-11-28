// MagPie 在 moejs 中执行此文件；只重定向 CASA 的 Gemini 系列。
const allowed = ['responses', 'chat', 'anthropic', 'gemini'];
export function onRequest(body, ctx) {
  const source = ctx.options?.sourceProvider || 'casa';
  const target = ctx.options?.providerId || 'casa-gemini-compat';
  if (!allowed.includes(ctx.protocol) || typeof body.model !== 'string') return;
  if (!body.model.startsWith(source + '/')) return;
  const model = body.model.slice(source.length + 1);
  if (!model.startsWith('gemini-')) return;
  ctx.state.originalModel = body.model;
  body.model = target + '/' + model + '__' + ctx.protocol;
  return body;
}
export function onEvent(event, ctx) {
  if (!ctx.state.originalModel) return;
  if (event.model) event.model = ctx.state.originalModel;
  if (event.modelVersion) event.modelVersion = ctx.state.originalModel;
  if (event.response && event.response.model) event.response.model = ctx.state.originalModel;
  if (event.message && event.message.model) event.message.model = ctx.state.originalModel;
  return event;
}
export function onResponse(body, ctx) {
  if (ctx.state.originalModel && body.model) body.model = ctx.state.originalModel;
  if (ctx.state.originalModel && body.modelVersion) body.modelVersion = ctx.state.originalModel;
  return body;
}
