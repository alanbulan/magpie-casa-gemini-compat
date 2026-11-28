import { GatewayError } from './util.mjs';

function count(value, name) {
  if (!Number.isSafeInteger(value) || value < 0) throw new GatewayError(502, `上游 ${name} token 用量无效`, 'invalid_usage');
  return value;
}
// 上游 Chat 的输入、输出均为包含式；thinking 文本策略不影响真实计费 token。
export function readUsage(raw) {
  if (!raw || raw.prompt_tokens === undefined) throw new GatewayError(502, '上游没有提供输入 token 用量', 'missing_usage');
  const prompt = count(raw.prompt_tokens, '输入'), output = count(raw.completion_tokens ?? 0, '输出');
  const reasoning = count(raw.completion_tokens_details?.reasoning_tokens ?? raw.reasoning_tokens ?? 0, '推理');
  if (reasoning > output) throw new GatewayError(502, '上游推理 token 超过总输出 token', 'invalid_usage');
  const fields = [raw.prompt_tokens_details?.cached_tokens, raw.prompt_cache_hit_tokens, raw.cached_tokens, raw.num_cached_tokens];
  for (const value of fields) if (value !== undefined) count(value, '缓存');
  const cached = fields.find(v => v > 0) ?? fields.find(v => v !== undefined);
  if (cached > prompt) throw new GatewayError(502, '上游缓存 token 超过总输入 token', 'invalid_usage');
  return { prompt, output, reasoning, reportedCached: cached };
}
