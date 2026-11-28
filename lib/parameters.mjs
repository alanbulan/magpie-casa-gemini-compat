import { GatewayError } from './util.mjs';

// 请求的推理预算与历史/答复中的思考文本是两件事；thinking:drop 不关闭模型推理。
export function reasoningFor(body, protocol) {
  let effort, budget;
  if (protocol === 'gemini') {
    const t = (body.generationConfig ?? body.generation_config)?.thinkingConfig ?? (body.generationConfig ?? body.generation_config)?.thinking_config;
    effort = t?.thinkingLevel ?? t?.thinking_level;
    budget = t?.thinkingBudget ?? t?.thinking_budget;
  } else if (protocol === 'anthropic') {
    effort = body.output_config?.effort;
    if (body.thinking?.type === 'disabled') effort = 'none';
    else if (body.thinking?.type === 'enabled') budget = body.thinking.budget_tokens;
  } else {
    effort = body.reasoning?.effort ?? body.reasoning_effort;
    const t = body.extra_body?.google?.thinking_config ?? body.extra_body?.google?.thinkingConfig;
    effort ??= t?.thinking_level ?? t?.thinkingLevel;
    budget = t?.thinking_budget ?? t?.thinkingBudget;
  }
  if (effort !== undefined && (typeof effort !== 'string' || !/^(none|minimal|low|medium|high|xhigh|max|ultra)$/i.test(effort))) throw new GatewayError(400, '推理强度无效');
  if (budget !== undefined && (!Number.isSafeInteger(budget) || budget < -1)) throw new GatewayError(400, '推理预算无效');
  return effort !== undefined || budget !== undefined ? { ...(effort !== undefined ? { effort: effort.toLowerCase() } : {}), ...(budget !== undefined ? { budget_tokens: budget } : {}) } : undefined;
}

export function reasoningPayload(reasoning, model) {
  if (reasoning?.effort) return { reasoning_effort: reasoning.effort };
  const budget = reasoning?.budget_tokens;
  if (budget === undefined || budget === -1) return {};
  if (Number(model.match(/gemini-(\d+)/)?.[1]) >= 3) {
    // Gemini 3/4 使用档位，不能发送已不支持的 thinkingBudget；映射只用于预算式客户端。
    return { reasoning_effort: budget <= 1024 ? 'low' : budget <= 8192 ? 'medium' : 'high' };
  }
  return { extra_body: { google: { thinking_config: { thinking_budget: budget } } } };
}

export function maxOutputFor(body) {
  const g = body.generationConfig ?? body.generation_config;
  const n = body.max_completion_tokens ?? body.max_tokens ?? body.max_output_tokens ?? g?.maxOutputTokens ?? g?.max_output_tokens;
  if (n !== undefined && (!Number.isSafeInteger(n) || n < 1)) throw new GatewayError(400, '最大输出 token 必须是正整数');
  return n;
}

export function formatFor(body, protocol) {
  if (protocol === 'chat') return body.response_format;
  if (protocol === 'responses') {
    const f = body.text?.format;
    if (!f || f.type === 'text') return undefined;
    if (f.type === 'json_object') return { type: 'json_object' };
    if (f.type === 'json_schema') return { type: 'json_schema', json_schema: { name: f.name ?? 'structured_output', schema: f.schema, ...(f.description !== undefined ? { description: f.description } : {}), ...(f.strict !== undefined ? { strict: f.strict } : {}) } };
    throw new GatewayError(400, '不支持的结构化输出格式');
  }
  if (protocol === 'anthropic') {
    const f = body.output_config?.format ?? body.output_format;
    return f?.type === 'json_schema' ? { type: 'json_schema', json_schema: { name: 'structured_output', schema: f.schema } } : undefined;
  }
  const g = body.generationConfig ?? body.generation_config;
  if (!(g?.responseMimeType ?? g?.response_mime_type)?.startsWith('application/json')) return undefined;
  const schema = g.responseJsonSchema ?? g.response_json_schema ?? g.responseSchema ?? g.response_schema;
  return schema ? { type: 'json_schema', json_schema: { name: 'structured_output', schema } } : { type: 'json_object' };
}
