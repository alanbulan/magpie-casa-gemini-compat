import Ajv from 'ajv';
import { clone, GatewayError, hash, lcp, maskedSnippet, sorted, stable, callId } from './util.mjs';
import { toChatMessage } from './adapters.mjs';
import { reasoningPayload } from './parameters.mjs';
import { instructFormat } from './structured.mjs';

const ajv = new Ajv({ strict: false, allErrors: true, validateFormats: false });
const validators = new Map();
function validator(parameters) {
  const key = stable(parameters);
  let validate = validators.get(key);
  if (!validate) {
    if (validators.size >= 512) { validators.clear(); ajv.removeSchema(); }
    validate = ajv.compile(parameters); validators.set(key, validate);
  }
  return validate;
}
export function validateCalls(calls, tools) {
  const ids = new Set();
  for (const c of calls) {
    if (ids.has(c.id)) throw new GatewayError(502, '上游重复使用了工具调用 ID', 'invalid_tool_call');
    ids.add(c.id);
    const t = tools.find(t => t.name === c.name);
    if (!t) throw new GatewayError(502, '上游返回了未声明或缺少名称的工具', 'invalid_tool_call');
    let args;
    try { args = JSON.parse(c.arguments); } catch { throw new GatewayError(502, '上游返回的工具参数不是完整 JSON', 'invalid_tool_call'); }
    const validate = validator(t.parameters);
    if (!validate(args)) throw new GatewayError(502, '上游工具参数不符合声明的结构', 'invalid_tool_call');
    c.custom = !!t.custom;
    c.namespace = t.namespace;
    c.originalName = t.originalName;
    c.search = !!t.search;
  }
}
function normalizeSchema(s) {
  if (Array.isArray(s)) return s.map(normalizeSchema);
  if (!s || typeof s !== 'object') return s;
  // Gemini 的大写类型枚举映射到 JSON Schema 的小写枚举。
  return sorted(Object.fromEntries(Object.entries(s).map(([k, v]) => [k, ['const', 'enum', 'default', 'examples'].includes(k) ? v : k === 'type' && typeof v === 'string' ? v.toLowerCase() : normalizeSchema(v)])));
}
export function normalize(ir, config, slot) {
  const messages = clone(ir.messages), tools = ir.tools.map(t => ({ ...t, parameters: normalizeSchema(t.parameters) })).sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
  const names = new Set();
  for (const t of tools) {
    if (!t.name || names.has(t.name)) throw new GatewayError(400, '工具名称必须非空且唯一');
    names.add(t.name);
    try { validator(t.parameters); } catch { throw new GatewayError(400, '工具 JSON Schema 无效'); }
  }
  const frozen = slot?.frozen ?? [], dynamic = { ...(slot?.dynamic ?? {}) };
  const rawHashes = messages.map(hash);
  const firstSystem = messages.findIndex(m => m.role === 'system');
  const newDynamic = {};
  for (let i = 0; i < messages.length; i++) {
    let m = messages[i];
    if (frozen[i]?.rawHash === rawHashes[i] && i !== firstSystem) { messages[i] = clone(frozen[i].message); continue; }
    if (m.role === 'system' && i !== firstSystem || m.role === 'developer') m.role = 'user';
    if (config.thinking === 'drop') { delete m.thinking; delete m.signature; }
    delete m.opaqueReasoning;
    // 仅处理配置指定的头部位置，不重新改写已冻结的历史轮次。
    for (const rule of config.toolProfiles ?? []) {
      const eligible = i === firstSystem || rule.headMessageIndices?.includes(i);
      if (!eligible || frozen[i] && i !== firstSystem) continue;
      for (const p of m.content) {
        if (p.type !== 'text') continue;
        const re = new RegExp(rule.pattern, rule.flags ?? 'g');
        if (rule.action === 'move') {
          const found = [...p.text.matchAll(new RegExp(rule.pattern, (rule.flags ?? 'g').includes('g') ? rule.flags ?? 'g' : `${rule.flags ?? ''}g`))].map(x => x[0]);
          if (found.length) {
            newDynamic[rule.id] = found.join('\n');
            p.text = p.text.replace(re, '');
          }
        } else p.text = p.text.replace(re, rule.replacement ?? '');
      }
    }
  }
  const anchorMessages = messages.map((m, i) => ({ ...clone(m), content: frozen[i]?.rawHash === rawHashes[i] && frozen[i].anchorContent ? clone(frozen[i].anchorContent) : clone(m.content) }));
  const pending = { ...(slot?.pendingDynamic ?? {}) };
  for (const [id, text] of Object.entries(newDynamic)) {
    if (dynamic[id] !== text) { pending[id] = text; dynamic[id] = text; }
  }
  let latestNewUser = -1;
  for (let i = messages.length - 1; i >= 0; i--) if (messages[i].role === 'user' && !(frozen[i]?.rawHash === rawHashes[i])) { latestNewUser = i; break; }
  if (latestNewUser >= 0 && Object.keys(pending).length) {
    messages[latestNewUser].content.push({ type: 'text', text: `\n\n${Object.keys(pending).sort().map(id => pending[id]).join('\n')}` });
    for (const id of Object.keys(pending)) delete pending[id];
  }
  // 缺失的结果 ID 只在待响应调用可唯一匹配时补齐。
  const outstanding = [];
  for (const [i, m] of messages.entries()) {
    for (const [j, c] of (m.toolCalls ?? []).entries()) { c.id ||= callId([i, j], c.name, c.arguments); outstanding.push(c.id); }
    if (m.role === 'tool') {
      if (!m.toolCallId) { if (outstanding.length !== 1) throw new GatewayError(400, '缺少 tool_call_id 且无法唯一匹配'); m.toolCallId = outstanding[0]; }
      const index = outstanding.indexOf(m.toolCallId);
      if (index < 0) throw new GatewayError(400, '工具结果找不到对应的历史调用');
      outstanding.splice(index, 1);
    }
  }
  const newFrozen = messages.map((message, i) => ({ rawHash: rawHashes[i], message: clone(message), anchorContent: clone(anchorMessages[i].content) }));
  const ordered = firstSystem > 0 ? [messages[firstSystem], ...messages.filter((_, i) => i !== firstSystem)] : messages;
  return { ...ir, messages: ordered.filter(m => m.content.length || m.toolCalls?.length || m.thinking || m.role === 'tool'), anchorMessages, tools, normalizedState: { frozen: newFrozen, dynamic, pendingDynamic: pending } };
}
export function fingerprint(ir, channelScope) {
  const system = (ir.anchorMessages ?? ir.messages).find(m => m.role === 'system')?.content ?? [];
  const firstUser = (ir.anchorMessages ?? ir.messages).find(m => m.role === 'user')?.content ?? [];
  const anchor = hash([system, ir.tools, firstUser]);
  return { key: hash([channelScope, ir.model, ir.explicitKey ? ['explicit', ir.explicitKey] : ['implicit', anchor]]), anchor };
}
export function isolate(finger, ir, previous) {
  if (!previous) return finger.key;
  const shrunk = ir.messages.length < previous.messageCount || Buffer.byteLength(stable(ir.messages)) < previous.messageBytes * 0.7;
  if (finger.anchor !== previous.anchor || shrunk) return `${finger.key}:side:${hash([finger.anchor, ir.messages.length]).slice(0, 16)}`;
  return finger.key;
}
export function finalBody(ir, channel, sessionKey, stream) {
  const model = channel.model ?? ir.model.replace(/^casa\//, '');
  const maxOutput = ir.params.max_tokens ?? channel.defaultMaxOutputTokens;
  const body = {
    model,
    ...(ir.tools.length ? { tools: ir.tools.map(t => ({ type: 'function', function: { name: t.name, description: t.description, parameters: sorted(t.parameters), ...(t.strict !== undefined ? { strict: t.strict } : {}) } })) } : {}),
    messages: ir.messages.map(toChatMessage),
    ...(channel.stickyUser !== false ? { user: sessionKey } : {}),
    ...ir.params,
    ...(maxOutput !== undefined ? { max_tokens: maxOutput } : {}),
    ...(ir.params.response_format ? { response_format: { ...ir.params.response_format, ...(ir.params.response_format.json_schema ? { json_schema: { ...ir.params.response_format.json_schema, schema: normalizeSchema(ir.params.response_format.json_schema.schema) } } : {}) } } : {}),
    ...(ir.tools.length && ir.toolChoice ? { tool_choice: ir.toolChoice } : {}),
    ...reasoningPayload(ir.reasoning, model),
    stream,
    ...(stream ? { stream_options: { include_usage: true } } : {}),
  };
  instructFormat(body);
  for (const m of body.messages) {
    const clean = value => {
      let result = value;
      for (const rule of channel.bodyRules ?? []) result = result.replace(new RegExp(rule.pattern, rule.flags ?? 'g'), rule.replacement);
      let again = result;
      for (const rule of channel.bodyRules ?? []) again = again.replace(new RegExp(rule.pattern, rule.flags ?? 'g'), rule.replacement);
      if (again !== result) throw new GatewayError(400, '正文兼容规则不是幂等规则');
      return result;
    };
    if (typeof m.content === 'string') m.content = clean(m.content);
    else for (const p of m.content ?? []) if (p.type === 'text') p.text = clean(p.text);
  }
  return body;
}
export function trimTail(body, rules) {
  const next = clone(body), message = next.messages.at(-1);
  if (message?.role !== 'user') return null;
  const trim = text => {
    for (const rule of rules ?? []) {
      const re = new RegExp(rule.pattern, rule.flags ?? '');
      const matches = [...text.matchAll(new RegExp(re.source, re.flags.includes('g') ? re.flags : `${re.flags}g`))];
      const match = matches.at(-1);
      if (match && match.index + match[0].length === text.length) return text.slice(0, match.index);
    }
    return text;
  };
  if (typeof message.content === 'string') { const text = trim(message.content); if (text === message.content) return null; message.content = text; }
  else {
    const part = message.content?.at(-1);
    if (part?.type !== 'text') return null;
    const text = trim(part.text); if (text === part.text) return null; part.text = text;
  }
  return next;
}
export function calibrate(previous, bytes, raw, reportedCached, identity, config) {
  if (!Number.isSafeInteger(raw) || raw < 0 || reportedCached !== undefined && (!Number.isSafeInteger(reportedCached) || reportedCached < 0 || reportedCached > raw)) throw new GatewayError(502, '上游输入或缓存 token 用量无效', 'invalid_usage');
  const diff = lcp(previous?.bytes, bytes), estimateBytes = Buffer.byteLength(bytes);
  const clamp = k => Math.min(config.maxK, Math.max(config.minK, k));
  const sameChannel = previous?.identity === identity;
  let k = sameChannel ? previous.k : undefined;
  const expected = k ? Math.round(estimateBytes * k) : raw;
  let cached = 0, status;
  if (reportedCached !== undefined) { cached = Math.min(raw, Math.max(0, reportedCached)); status = cached ? 'HIT' : !previous || !sameChannel ? 'COLD_START' : diff.lcpRatio < config.lcpThreshold ? 'MISS_PREFIX_MUTATED' : 'MISS_UPSTREAM_OR_TTL'; }
  else if (!previous || !sameChannel) status = 'COLD_START';
  else if (config.usageMode === 'tail' && expected >= (config.minEstimateTokens ?? 8192) && diff.lcpRatio >= config.lcpThreshold && raw < expected * config.hitThreshold) { cached = Math.max(0, expected - raw); status = 'HIT'; }
  else status = diff.lcpRatio < config.lcpThreshold ? 'MISS_PREFIX_MUTATED' : 'MISS_UPSTREAM_OR_TTL';
  const tail = reportedCached !== undefined ? Math.max(0, raw - cached) : raw;
  if (k === undefined && reportedCached !== undefined) k = clamp(raw / Math.max(1, estimateBytes));
  if (status !== 'HIT') {
    const measured = clamp(raw / Math.max(1, estimateBytes));
    k = k === undefined ? measured : clamp(config.alpha * measured + (1 - config.alpha) * k);
  }
  return { cached, tail, total: cached + tail, expected, k, status, estimated: reportedCached === undefined && cached > 0, diff, snippets: { before: maskedSnippet(previous?.bytes, diff.firstDiffPos), after: maskedSnippet(bytes, diff.firstDiffPos) } };
}
