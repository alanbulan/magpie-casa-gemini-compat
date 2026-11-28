// MagPie 0.1.5037 会把中转站目录里的档位家族折叠，再以模型后缀发送。
// CASA 的 Chat 通道需要基础模型名和 reasoning_effort；仅转换用户配置中的家族。
// 已明确配置的完整模型名优先，不猜测 -max / -none 等可能属于模型本名的词。
export function magpieModelAlias(model, configuredModels = []) {
  if (!Array.isArray(configuredModels) || configuredModels.includes(model)) return undefined;
  const match = /^(gemini-[^/]+)-(minimal|low|medium|high|xhigh)$/i.exec(model);
  if (!match || !configuredModels.includes(match[1])) return undefined;
  return { transportModel: model, model: match[1], effort: match[2].toLowerCase() };
}
