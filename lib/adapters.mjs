import { GatewayError, argumentsString, callId, stable, stripCacheControl } from './util.mjs';
import { formatFor, maxOutputFor, reasoningFor } from './parameters.mjs';
import { chatMetadata, googleMetadata, signatureOf } from './provider-metadata.mjs';

const schema = { type: 'object', properties: {} };
const textPart = text => ({ type: 'text', text });
export function parts(value) {
  if (typeof value === 'string') return [textPart(value)];
  if (value == null) return [];
  if (!Array.isArray(value)) throw new GatewayError(400, '消息内容必须是文本或内容块数组');
  return value.flatMap(p => {
    if (['text', 'input_text', 'output_text'].includes(p.type)) return [{ ...textPart(p.text ?? ''), ...googleMetadata(p, 400) }];
    if (p.type === 'image_url') return [{ type: 'image_url', image_url: p.image_url }];
    if (p.type === 'input_image') return [{ type: 'image_url', image_url: { url: p.image_url, ...(p.detail ? { detail: p.detail } : {}) } }];
    if (p.type === 'image') {
      const s = p.source;
      if (s?.type === 'base64') return [{ type: 'image_url', image_url: { url: `data:${s.media_type};base64,${s.data}` } }];
      if (s?.type === 'url') return [{ type: 'image_url', image_url: { url: s.url } }];
    }
    if (p.type === 'input_audio') return [p];
    if (['thinking', 'redacted_thinking', 'tool_use', 'tool_result'].includes(p.type)) return [];
    throw new GatewayError(400, `不支持的内容块： ${p.type ?? 'unknown'}`, 'unsupported_content');
  });
}
const content = p => p.length === 0 ? null : p.every(x => x.type === 'text' && !signatureOf(x)) ? p.map(x => x.text).join('') : p.map(({ providerMetadata, thought, ...part }) => ({ ...part, ...chatMetadata({ providerMetadata, thought }) }));
export const toChatMessage = m => ({ role: m.role, content: content(m.isError ? [textPart('工具执行失败（is_error=true）：\n'), ...m.content] : m.content), ...chatMetadata(m), ...(m.toolCalls?.length ? { tool_calls: m.toolCalls.map(c => ({ id: c.id, type: 'function', function: { name: c.name, arguments: c.arguments }, ...chatMetadata(c) })) } : {}), ...(m.toolCallId ? { tool_call_id: m.toolCallId } : {}), ...(m.thinking ? { reasoning_content: m.thinking } : {}) });

function tool(t) {
  if (t.type === 'tool_search' && t.execution === 'client') return { name: 'tool_search', description: t.description ?? '', parameters: t.parameters ?? schema, search: true };
  if (t.type === 'function' || !t.type) { const f = t.function ?? t; return { name: f.name, description: f.description ?? '', parameters: f.parameters ?? f.input_schema ?? schema, ...(f.strict !== undefined ? { strict: f.strict } : {}) }; }
  if (t.type === 'custom') return { name: t.name, description: [t.description ?? '', '请把完整自由文本放入 input 字符串。', t.format?.definition ?? ''].join('\n'), parameters: { type: 'object', properties: { input: { type: 'string' } }, required: ['input'], additionalProperties: false }, custom: true };
  throw new GatewayError(400, `托管工具 ${t.type} 需要独立执行器，Chat 通道无法直接执行`, 'unsupported_hosted_tool');
}
function responseTools(tools, namespace = '') {
  return tools.flatMap(t => t.type === 'namespace' ? responseTools(t.tools ?? [], t.name) : [{ ...tool(t), ...(namespace ? { namespace, originalName: t.name, name: `${namespace}__${t.name}` } : {}) }]);
}
function addCalls(messages, c) {
  let m = messages.at(-1);
  if (!m || m.role !== 'assistant' || !m.toolCalls) { m = { role: 'assistant', content: [], toolCalls: [] }; messages.push(m); }
  m.toolCalls.push(c);
}
function chat(body) {
  const messages = (body.messages ?? []).map((m, i) => ({ role: m.role, content: parts(m.content), ...googleMetadata(m, 400), ...(m.reasoning_content ? { thinking: m.reasoning_content } : {}), ...(m.tool_call_id ? { toolCallId: m.tool_call_id } : {}), ...(m.tool_calls ? { toolCalls: m.tool_calls.map((c, j) => ({ name: c.function?.name, arguments: argumentsString(c.function?.arguments), id: c.id || callId([i, j], c.function?.name, c.function?.arguments), ...googleMetadata(c, 400) })) } : {}) }));
  return { messages, tools: (body.tools ?? []).map(tool), explicitKey: body.prompt_cache_key ?? body.user, toolChoice: body.tool_choice };
}
function responses(body) {
  const messages = [];
  const tools = responseTools(body.tools ?? []);
  if (body.instructions) messages.push({ role: 'system', content: parts(body.instructions) });
  const input = typeof body.input === 'string' ? [{ role: 'user', content: body.input }] : body.input ?? [];
  if (!Array.isArray(input)) throw new GatewayError(400, 'Responses 的 input 必须是文本或数组');
  for (const [i, m] of input.entries()) {
    if (!m.type || m.type === 'message') messages.push({ role: m.role ?? 'user', content: parts(m.content) });
    else if (m.type === 'function_call' || m.type === 'custom_tool_call' || m.type === 'tool_search_call') {
      const args = m.type === 'custom_tool_call' ? stable({ input: m.input ?? '' }) : argumentsString(m.arguments);
      const name = m.type === 'tool_search_call' ? 'tool_search' : m.namespace ? `${m.namespace}__${m.name}` : m.name;
      addCalls(messages, { id: m.call_id || callId(i, name, args), name, arguments: args });
    } else if (m.type === 'function_call_output' || m.type === 'custom_tool_call_output') messages.push({ role: 'tool', toolCallId: m.call_id, content: parts(m.output) });
    else if (m.type === 'tool_search_output') {
      const found = responseTools(m.tools ?? []); tools.push(...found.filter(t => !tools.some(x => x.name === t.name)));
      messages.push({ role: 'tool', toolCallId: m.call_id, content: [textPart(found.length ? `可用工具：${found.map(t => t.name).join(', ')}` : '没有匹配的工具。')] });
    }
    else if (m.type === 'reasoning') messages.push({ role: 'assistant', content: [], thinking: (m.summary ?? []).map(p => p.text ?? '').join(''), opaqueReasoning: true });
    else throw new GatewayError(400, `不支持的 Responses 历史项： ${m.type}`, 'unsupported_history');
  }
  const tc = body.tool_choice;
  return { messages, tools, explicitKey: body.prompt_cache_key, toolChoice: tc?.type === 'function' || tc?.type === 'custom' ? { type: 'function', function: { name: tc.namespace ? `${tc.namespace}__${tc.name}` : tc.name } } : tc, deltaHistory: typeof body.input === 'string' && !!body.previous_response_id, previousResponseId: body.previous_response_id };
}
function anthropic(body) {
  const messages = [];
  if (body.system) messages.push({ role: 'system', content: parts(body.system) });
  for (const [i, m] of (body.messages ?? []).entries()) {
    const blocks = typeof m.content === 'string' ? [{ type: 'text', text: m.content }] : m.content;
    let ordinary = [];
    const flush = () => { if (ordinary.length) { messages.push({ role: m.role, content: parts(ordinary) }); ordinary = []; } };
    for (const [j, b] of (blocks ?? []).entries()) {
      if (b.type === 'tool_use') { flush(); addCalls(messages, { id: b.id || callId([i, j], b.name, stable(b.input ?? {})), name: b.name, arguments: stable(b.input ?? {}) }); }
      else if (b.type === 'tool_result') { flush(); messages.push({ role: 'tool', toolCallId: b.tool_use_id, content: parts(b.content), isError: !!b.is_error }); }
      else if (b.type === 'thinking' || b.type === 'redacted_thinking') { flush(); messages.push({ role: 'assistant', content: [], thinking: b.thinking ?? '', opaqueReasoning: b.type === 'redacted_thinking', signature: b.signature }); }
      else ordinary.push(b);
    }
    flush();
  }
  const tc = body.tool_choice;
  return { messages, tools: (body.tools ?? []).map(t => tool({ ...t, type: 'function', parameters: t.input_schema })), explicitKey: body.metadata?.user_id, toolChoice: tc?.type === 'tool' ? { type: 'function', function: { name: tc.name } } : tc?.type === 'any' ? 'required' : tc?.type === 'none' ? 'none' : 'auto' };
}
function gemini(body) {
  const messages = [], outstanding = [];
  const convert = p => p.text !== undefined ? { ...textPart(p.text), ...googleMetadata(p, 400) } : p.inlineData ? { type: 'image_url', image_url: { url: `data:${p.inlineData.mimeType};base64,${p.inlineData.data}` }, ...googleMetadata(p, 400) } : p.fileData ? { type: 'image_url', image_url: { url: p.fileData.fileUri }, ...googleMetadata(p, 400) } : p.thoughtSignature ? { ...textPart(''), ...googleMetadata(p, 400) } : null;
  if (body.systemInstruction) messages.push({ role: 'system', content: (body.systemInstruction.parts ?? []).map(convert).filter(Boolean) });
  for (const [i, m] of (body.contents ?? []).entries()) {
    let ordinary = [];
    const flush = () => { if (ordinary.length) { messages.push({ role: m.role === 'model' ? 'assistant' : 'user', content: ordinary }); ordinary = []; } };
    for (const [j, p] of (m.parts ?? []).entries()) {
      if (p.functionCall) {
        flush(); const f = p.functionCall, args = stable(f.args ?? {}), id = f.id || callId([i, j], f.name, args);
        outstanding.push({ id, name: f.name }); addCalls(messages, { id, name: f.name, arguments: args, ...googleMetadata(p, 400) });
      } else if (p.functionResponse) {
        flush(); const f = p.functionResponse; const idx = outstanding.findIndex(c => f.id ? c.id === f.id : c.name === f.name);
        if (idx < 0 && !f.id) throw new GatewayError(400, 'Gemini 工具结果找不到匹配调用');
        const c = idx >= 0 ? outstanding.splice(idx, 1)[0] : { id: f.id };
        messages.push({ role: 'tool', toolCallId: c.id, content: [textPart(stable(f.response ?? {}))] });
      } else if (p.thought) { flush(); const metadata = googleMetadata(p, 400); messages.push({ role: 'assistant', content: signatureOf(metadata) ? [{ type: 'text', text: '', thought: true, ...metadata }] : [], thinking: p.text ?? '' }); }
      else { const c = convert(p); if (!c) throw new GatewayError(400, '不支持的 Gemini 内容块'); ordinary.push(c); }
    }
    flush();
  }
  const tools = (body.tools ?? []).flatMap(t => { if (!t.functionDeclarations) throw new GatewayError(400, 'Gemini 托管工具需要独立执行器'); return t.functionDeclarations.map(f => tool({ ...f, parameters: f.parametersJsonSchema ?? f.parameters })); });
  const mode = body.toolConfig?.functionCallingConfig;
  return { messages, tools, explicitKey: body.user, toolChoice: mode?.allowedFunctionNames?.length === 1 && mode.mode === 'ANY' ? { type: 'function', function: { name: mode.allowedFunctionNames[0] } } : mode?.mode === 'NONE' ? 'none' : mode?.mode === 'ANY' ? 'required' : 'auto' };
}
export function protocolOf(url) {
  const path = new URL(url).pathname;
  if (path.endsWith('/responses')) return 'responses';
  if (path.endsWith('/chat/completions')) return 'chat';
  if (path.endsWith('/messages')) return 'anthropic';
  if (/\/models\/.+:(streamGenerateContent|generateContent)$/.test(path)) return 'gemini';
  throw new GatewayError(404, '不支持的入口端点');
}
export function decodeRequest(body, protocol, headers = new Headers(), url = '') {
  const cacheBreakpoints = [];
  const clean = stripCacheControl(body, cacheBreakpoints);
  if (clean.continuationToken || clean.continuation_token || clean.generationConfig?.continuationToken) throw new GatewayError(400, '当前 Chat 上游通道不能执行 Gemini 原生续传，请使用支持 Long decode 的原生执行通道', 'unsupported_continuation');
  const decoded = { chat, responses, anthropic, gemini }[protocol](clean);
  const maxOutput = maxOutputFor(clean), responseFormat = formatFor(clean, protocol);
  const model = clean.model ?? decodeURIComponent(new URL(url).pathname.match(/\/models\/(.+):/)?.[1] ?? '');
  if (!model || !decoded.messages.length) throw new GatewayError(400, '必须提供模型和非空对话');
  return { version: 1, protocol, model, stream: protocol === 'gemini' ? url.includes(':streamGenerateContent') : !!clean.stream, ...decoded, reasoning: reasoningFor(clean, protocol), explicitKey: decoded.explicitKey ?? headers.get('x-session-id') ?? headers.get('x-magpie-session') ?? headers.get('x-magpie-conversation'), cacheBreakpoints, params: {
    ...(maxOutput !== undefined ? { max_tokens: maxOutput } : {}),
    ...(responseFormat ? { response_format: responseFormat } : {}),
    ...Object.fromEntries(['temperature', 'top_p', 'stop', 'seed', 'parallel_tool_calls'].filter(k => clean[k] !== undefined).map(k => [k, clean[k]])),
    ...(clean.stop_sequences ? { stop: clean.stop_sequences } : {}),
    ...(clean.generationConfig?.temperature !== undefined ? { temperature: clean.generationConfig.temperature } : {}),
    ...(clean.generationConfig?.topP !== undefined ? { top_p: clean.generationConfig.topP } : {}),
    ...(clean.generationConfig?.stopSequences ? { stop: clean.generationConfig.stopSequences } : {}),
  } };
}
