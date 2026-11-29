import { randomUUID } from 'node:crypto';
import { sse } from './util.mjs';
import { chatMetadata, nativeMetadata, signatureOf, signedTextParts } from './provider-metadata.mjs';

export function usageFor(protocol, usage, coldMode = 'input') {
  const { cached = 0, tail = 0, output = 0, reasoning = 0, cacheUnknown = false } = usage;
  const unknown = cacheUnknown ? { magpie_cache_unknown: true } : {};
  if (protocol === 'anthropic') return { input_tokens: !cached && coldMode === 'creation' ? 0 : tail, cache_read_input_tokens: cached, cache_creation_input_tokens: !cached && coldMode === 'creation' ? tail : 0, output_tokens: output, ...unknown };
  if (protocol === 'chat') return { prompt_tokens: cached + tail, prompt_tokens_details: { cached_tokens: cached }, completion_tokens: output, completion_tokens_details: { reasoning_tokens: reasoning }, total_tokens: cached + tail + output, ...unknown };
  if (protocol === 'gemini') return { promptTokenCount: cached + tail, cachedContentTokenCount: cached, candidatesTokenCount: output - reasoning, thoughtsTokenCount: reasoning, totalTokenCount: cached + tail + output };
  return { input_tokens: cached + tail, input_tokens_details: { cached_tokens: cached }, output_tokens: output, output_tokens_details: { reasoning_tokens: reasoning }, total_tokens: cached + tail + output };
}
const finish = (protocol, stop, tools) => protocol === 'anthropic' ? stop === 'length' ? 'max_tokens' : tools ? 'tool_use' : 'end_turn' : protocol === 'gemini' ? stop === 'length' ? 'MAX_TOKENS' : 'STOP' : stop === 'length' ? 'length' : tools ? 'tool_calls' : 'stop';
const responseStatus = r => r.stop === 'length' ? 'incomplete' : 'completed';
function callsFor(result, protocol) {
  return result.toolCalls.map(c => {
    const fields = { name: c.originalName ?? c.name, ...(c.namespace ? { namespace: c.namespace } : {}) };
    if (protocol === 'chat') return { id: c.id, type: 'function', function: { name: c.name, arguments: c.arguments }, ...chatMetadata(c) };
    if (protocol === 'anthropic') return { type: 'tool_use', id: c.id, name: c.name, input: JSON.parse(c.arguments) };
    if (protocol === 'gemini') return { functionCall: { id: c.id, name: c.name, args: JSON.parse(c.arguments) }, ...nativeMetadata(c) };
    if (c.search) return { type: 'tool_search_call', execution: 'client', id: `ts_${c.id}`, call_id: c.id, arguments: JSON.parse(c.arguments), status: 'completed' };
    if (c.custom) return { type: 'custom_tool_call', id: `ctc_${c.id}`, call_id: c.id, ...fields, input: JSON.parse(c.arguments).input, status: 'completed' };
    return { type: 'function_call', id: `fc_${c.id}`, call_id: c.id, ...fields, arguments: c.arguments, status: 'completed' };
  });
}
export function responseObject(protocol, result, coldMode) {
  const usage = usageFor(protocol, result.usage, coldMode);
  const textParts = signedTextParts(result);
  // Chat 响应的 content 保持标准字符串。仅一个末尾文本签名可映射至消息扩展，
  // 多个签名的原始位置由会话状态保存，不要求客户端支持数组式文本增量。
  const signed = textParts.filter(signatureOf);
  const chatSignature = signatureOf(result) ? result : signed.length === 1 && !signed[0].thought && signed[0] === textParts.at(-1) ? signed[0] : undefined;
  if (protocol === 'chat') return { id: result.id, object: 'chat.completion', created: result.created, model: result.model, choices: [{ index: 0, message: { role: 'assistant', content: result.text || null, ...chatMetadata(chatSignature), ...(result.reasoning ? { reasoning_content: result.reasoning } : {}), ...(result.toolCalls.length ? { tool_calls: callsFor(result, protocol) } : {}) }, finish_reason: finish(protocol, result.stop, result.toolCalls.length) }], usage };
  if (protocol === 'anthropic') return { id: result.id, type: 'message', role: 'assistant', model: result.model, content: [...(result.reasoning ? [{ type: 'thinking', thinking: result.reasoning }] : []), ...(result.text ? [{ type: 'text', text: result.text }] : []), ...callsFor(result, protocol)], stop_reason: finish(protocol, result.stop, result.toolCalls.length), stop_sequence: null, usage };
  if (protocol === 'gemini') return { responseId: result.id, modelVersion: result.model, candidates: [{ index: 0, content: { role: 'model', parts: [...(result.reasoning ? [{ thought: true, text: result.reasoning }] : []), ...textParts.map(p => ({ text: p.text, ...(p.thought ? { thought: true } : {}), ...nativeMetadata(p) })), ...(signatureOf(result) ? [{ text: '', ...nativeMetadata(result) }] : []), ...callsFor(result, protocol)] }, finishReason: finish(protocol, result.stop, result.toolCalls.length) }], usageMetadata: usage };
  return { id: result.id, object: 'response', created_at: result.created, status: responseStatus(result), model: result.model, output: [...(result.reasoning ? [{ id: `rs_${result.id}`, type: 'reasoning', summary: [{ type: 'summary_text', text: result.reasoning }] }] : []), ...(result.text ? [{ id: `msg_${result.id}`, type: 'message', role: 'assistant', status: responseStatus(result), content: [{ type: 'output_text', text: result.text, annotations: [], logprobs: [] }] }] : []), ...callsFor(result, protocol)], error: null, incomplete_details: result.stop === 'length' ? { reason: 'max_output_tokens' } : null, usage, parallel_tool_calls: true, tool_choice: 'auto', tools: [] };
}
export function newResult(model) { return { id: `resp_${randomUUID().replaceAll('-', '')}`, model, created: Math.floor(Date.now() / 1000), text: '', reasoning: '', toolCalls: [], stop: 'stop', usage: { cached: 0, tail: 0, output: 0 } }; }
export function errorObject(protocol, error) {
  const message = error.message ?? '上游请求失败', code = error.code ?? 'upstream_error';
  if (protocol === 'anthropic') return { type: 'error', error: { type: 'api_error', message } };
  if (protocol === 'gemini') return { error: { code: error.status ?? 502, message, status: 'UNAVAILABLE' } };
  return { error: { type: 'upstream_error', code, message } };
}
export function errorFrame(protocol, error) { const obj = errorObject(protocol, error); return sse(protocol === 'gemini' ? '' : 'error', protocol === 'responses' ? { type: 'error', code: error.code ?? 'upstream_error', message: error.message, param: null } : obj); }

// 两种轨道共用编码器；工具调用通过完整参数校验后才发出。
export class StreamEncoder {
  constructor(protocol, result, send, coldMode = 'input') { this.protocol = protocol; this.result = result; this.send = send; this.coldMode = coldMode; this.started = false; this.textOpen = false; this.index = 0; this.toolIndex = 0; this.sequence = 0; this.output = []; this.pendingSignatures = []; this.messageSignature = ''; }
  frame(type, data) { if (this.protocol === 'responses') data = { ...data, sequence_number: this.sequence++ }; this.send(sse(type, data)); }
  chat(delta, finishReason = null, usage) { this.frame('', { id: this.result.id, object: 'chat.completion.chunk', created: this.result.created, model: this.result.model, choices: [{ index: 0, delta, finish_reason: finishReason }], ...(usage ? { usage } : {}) }); }
  begin() {
    if (this.started) return;
    this.started = true;
    const r = this.result;
    if (this.protocol === 'responses') this.frame('response.created', { type: 'response.created', response: { ...responseObject('responses', r, this.coldMode), status: 'in_progress', incomplete_details: null, output: [], usage: null } });
    else if (this.protocol === 'anthropic') this.frame('message_start', { type: 'message_start', message: { ...responseObject('anthropic', r, this.coldMode), content: [], stop_reason: null, usage: usageFor('anthropic', r.usage, this.coldMode) } });
    else if (this.protocol === 'chat') this.chat({ role: 'assistant', content: '' });
    this.flushSignatures();
  }
  text(delta, metadata) {
    if (!delta) { if (metadata) this.signature(metadata); return; }
    this.begin();
    const r = this.result;
    if (this.protocol === 'chat') this.chat({ content: delta, ...chatMetadata(metadata) });
    else if (this.protocol === 'gemini') this.frame('', { candidates: [{ index: 0, content: { role: 'model', parts: [{ text: delta, ...nativeMetadata(metadata) }] } }], responseId: r.id });
    else if (this.protocol === 'anthropic') {
      if (!this.textOpen) this.frame('content_block_start', { type: 'content_block_start', index: this.index, content_block: { type: 'text', text: '' } });
      this.frame('content_block_delta', { type: 'content_block_delta', index: this.index, delta: { type: 'text_delta', text: delta } });
    } else {
      if (!this.textOpen) {
        this.frame('response.output_item.added', { type: 'response.output_item.added', output_index: this.index, item: { type: 'message', id: `msg_${r.id}`, role: 'assistant', status: 'in_progress', content: [] } });
        this.frame('response.content_part.added', { type: 'response.content_part.added', item_id: `msg_${r.id}`, output_index: this.index, content_index: 0, part: { type: 'output_text', text: '', annotations: [], logprobs: [] } });
      }
      this.frame('response.output_text.delta', { type: 'response.output_text.delta', item_id: `msg_${r.id}`, output_index: this.index, content_index: 0, delta, logprobs: [] });
    }
    this.textOpen = true;
  }
  reasoning(text) {
    if (!text) return;
    this.begin(); this.closeText();
    if (this.protocol === 'chat') this.chat({ reasoning_content: text });
    else if (this.protocol === 'gemini') this.frame('', { candidates: [{ index: 0, content: { role: 'model', parts: [{ thought: true, text }] } }], responseId: this.result.id });
    else if (this.protocol === 'anthropic') {
      this.frame('content_block_start', { type: 'content_block_start', index: this.index, content_block: { type: 'thinking', thinking: '' } });
      this.frame('content_block_delta', { type: 'content_block_delta', index: this.index, delta: { type: 'thinking_delta', thinking: text } });
      this.frame('content_block_stop', { type: 'content_block_stop', index: this.index });
    } else {
      const item = { type: 'reasoning', id: `rs_${this.result.id}`, summary: [{ type: 'summary_text', text }] };
      this.frame('response.output_item.added', { type: 'response.output_item.added', output_index: this.index, item: { ...item, summary: [] } });
      this.frame('response.reasoning_summary_part.added', { type: 'response.reasoning_summary_part.added', item_id: item.id, output_index: this.index, summary_index: 0, part: { type: 'summary_text', text: '' } });
      this.frame('response.reasoning_summary_text.delta', { type: 'response.reasoning_summary_text.delta', item_id: item.id, output_index: this.index, summary_index: 0, delta: text });
      this.frame('response.reasoning_summary_text.done', { type: 'response.reasoning_summary_text.done', item_id: item.id, output_index: this.index, summary_index: 0, text });
      this.frame('response.reasoning_summary_part.done', { type: 'response.reasoning_summary_part.done', item_id: item.id, output_index: this.index, summary_index: 0, part: item.summary[0] });
      this.frame('response.output_item.done', { type: 'response.output_item.done', output_index: this.index, item }); this.output.push(item);
    }
    this.index++;
  }
  signature(part, messageLevel = false) {
    const signature = signatureOf(part);
    if (!signature || !['chat', 'gemini'].includes(this.protocol)) return;
    if (messageLevel && this.messageSignature === signature) return;
    if (messageLevel) this.messageSignature = signature;
    // 纯签名不能打开首业务帧门控；拿到有效正文/工具后才发送。
    if (!this.started) { this.pendingSignatures.push({ part, messageLevel }); return; }
    if (this.protocol === 'gemini') this.frame('', { candidates: [{ index: 0, content: { role: 'model', parts: [{ text: '', ...(part.thought ? { thought: true } : {}), ...nativeMetadata(part) }] } }], responseId: this.result.id });
    else this.chat({ content: '', ...chatMetadata(part) });
  }
  flushSignatures() {
    for (const { part, messageLevel } of this.pendingSignatures.splice(0)) {
      if (messageLevel) this.messageSignature = '';
      this.signature(part, messageLevel);
    }
  }
  resultText() {
    for (const part of signedTextParts(this.result)) this.text(part.text, part);
    this.signature(this.result, true);
  }
  closeText() {
    if (!this.textOpen) return;
    const r = this.result;
    if (this.protocol === 'anthropic') this.frame('content_block_stop', { type: 'content_block_stop', index: this.index });
    else if (this.protocol === 'responses') {
      const part = { type: 'output_text', text: r.text, annotations: [], logprobs: [] }, item = { type: 'message', id: `msg_${r.id}`, role: 'assistant', status: responseStatus(r), content: [part] };
      this.frame('response.output_text.done', { type: 'response.output_text.done', item_id: item.id, output_index: this.index, content_index: 0, text: r.text, logprobs: [] });
      this.frame('response.content_part.done', { type: 'response.content_part.done', item_id: item.id, output_index: this.index, content_index: 0, part });
      this.frame('response.output_item.done', { type: 'response.output_item.done', output_index: this.index, item }); this.output.push(item);
    }
    this.textOpen = false; this.index++;
  }
  tool(c) {
    this.begin(); this.closeText();
    const item = callsFor({ toolCalls: [c] }, this.protocol)[0];
    if (this.protocol === 'chat') this.chat({ tool_calls: [{ index: this.toolIndex++, ...item }] });
    else if (this.protocol === 'gemini') this.frame('', { candidates: [{ index: 0, content: { role: 'model', parts: [item] } }], responseId: this.result.id });
    else if (this.protocol === 'anthropic') {
      this.frame('content_block_start', { type: 'content_block_start', index: this.index, content_block: { ...item, input: {} } });
      this.frame('content_block_delta', { type: 'content_block_delta', index: this.index, delta: { type: 'input_json_delta', partial_json: c.arguments } });
      this.frame('content_block_stop', { type: 'content_block_stop', index: this.index });
    } else {
      if (c.search) {
        this.frame('response.output_item.added', { type: 'response.output_item.added', output_index: this.index, item: { ...item, status: 'in_progress' } });
        this.frame('response.output_item.done', { type: 'response.output_item.done', output_index: this.index, item }); this.output.push(item); this.index++; return;
      }
      const custom = !!c.custom, field = custom ? 'input' : 'arguments', input = item[field];
      this.frame('response.output_item.added', { type: 'response.output_item.added', output_index: this.index, item: { ...item, status: 'in_progress', [field]: '' } });
      const name = custom ? 'response.custom_tool_call_input' : 'response.function_call_arguments';
      this.frame(`${name}.delta`, { type: `${name}.delta`, item_id: item.id, output_index: this.index, delta: input });
      this.frame(`${name}.done`, { type: `${name}.done`, item_id: item.id, output_index: this.index, [field]: input });
      this.frame('response.output_item.done', { type: 'response.output_item.done', output_index: this.index, item }); this.output.push(item);
    }
    this.index++;
  }
  end() {
    this.begin(); this.closeText();
    this.flushSignatures();
    const r = this.result, usage = usageFor(this.protocol, r.usage, this.coldMode);
    if (this.protocol === 'responses') { const type = `response.${responseStatus(r)}`; this.frame(type, { type, response: { ...responseObject('responses', r, this.coldMode), output: this.output } }); }
    else if (this.protocol === 'anthropic') { this.frame('message_delta', { type: 'message_delta', delta: { stop_reason: finish(this.protocol, r.stop, r.toolCalls.length), stop_sequence: null }, usage }); this.frame('message_stop', { type: 'message_stop' }); }
    else if (this.protocol === 'gemini') this.frame('', { candidates: [{ index: 0, content: { role: 'model', parts: [] }, finishReason: finish(this.protocol, r.stop, r.toolCalls.length) }], responseId: r.id, usageMetadata: usage });
    else { this.chat({}, finish(this.protocol, r.stop, r.toolCalls.length)); this.frame('', { id: r.id, object: 'chat.completion.chunk', created: r.created, model: r.model, choices: [], usage }); this.send('data: [DONE]\n\n'); }
  }
}
