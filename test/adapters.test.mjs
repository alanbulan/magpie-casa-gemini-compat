import test from 'node:test';
import assert from 'node:assert/strict';
import { decodeRequest, protocolOf } from '../lib/adapters.mjs';
import { responseObject, newResult, usageFor } from '../lib/encoders.mjs';
import { normalize, finalBody, validateCalls } from '../lib/prefix.mjs';
import { loadConfig } from '../lib/config.mjs';
import { requestBody, params } from './helpers.mjs';

const config = await loadConfig();
for (const protocol of ['responses', 'chat', 'anthropic', 'gemini']) {
  test(`${protocol}: 工具与文本进入统一 IR`, () => {
    const ir = decodeRequest(requestBody(protocol), protocol, new Headers(), 'http://localhost/v1/models/gemini-test:generateContent');
    assert.equal(ir.messages[0].role, 'system'); assert.equal(ir.tools[0].name, 'echo');
    assert.equal(finalBody(normalize(ir, config), config.channels[0], 'session', false).tools[0].function.parameters.required[0], 'payload');
  });
  test(`${protocol}: 完整工具调用按目标协议编码`, () => {
    const r = newResult('model'); Object.assign(r, { text: 'hello', toolCalls: [{ id: 'call-1', name: 'echo', arguments: '{"payload":"hello"}' }], usage: { cached: 900, tail: 100, output: 10 } });
    const out = responseObject(protocol, r);
    assert.equal(protocol === 'responses' ? out.output[1].call_id : protocol === 'chat' ? out.choices[0].message.tool_calls[0].id : protocol === 'anthropic' ? out.content[1].id : out.candidates[0].content.parts[1].functionCall.id, 'call-1');
  });
}
test('OpenAI 包含式与 Anthropic 分离式用量不重复相加', () => {
  const u = { cached: 900, tail: 100, output: 20 };
  assert.equal(usageFor('responses', u).input_tokens, 1000);
  assert.equal(usageFor('chat', u).prompt_tokens, 1000);
  assert.equal(usageFor('anthropic', u).input_tokens, 100);
  assert.equal(usageFor('anthropic', u).cache_read_input_tokens, 900);
  assert.equal(usageFor('gemini', u).promptTokenCount, 1000);
  assert.deepEqual(usageFor('anthropic', { tail: 100, output: 5 }, 'creation'), { input_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 100, output_tokens: 5 });
});
test('Responses 全量数组忽略 previous_response_id，仅字符串增量拼接历史', () => {
  const full = decodeRequest({ model: 'm', input: [{ role: 'user', content: 'full' }], previous_response_id: 'prior' }, 'responses');
  assert.equal(full.deltaHistory, false); assert.equal(full.messages.length, 1);
  assert.equal(decodeRequest({ model: 'm', input: 'delta', previous_response_id: 'prior' }, 'responses').deltaHistory, true);
});
test('OpenAI 参数字符串保留原始空格与键顺序', () => {
  const literal = '{ "z": 1, "a": 2 }';
  const ir = decodeRequest({ model: 'm', input: [{ type: 'function_call', name: 'f', call_id: 'c', arguments: literal }, { type: 'function_call_output', call_id: 'c', output: 'ok' }] }, 'responses');
  assert.equal(ir.messages[0].toolCalls[0].arguments, literal);
  assert.equal(finalBody(normalize(ir, config), config.channels[0], 's', false).messages[0].tool_calls[0].function.arguments, literal);
});
test('Anthropic 并行调用与混合结果保持顺序和确定性 ID', () => {
  const body = { model: 'm', messages: [{ role: 'assistant', content: [{ type: 'text', text: 'checking' }, { type: 'tool_use', name: 'b', input: { z: 1, a: { y: 2, b: 3 } } }, { type: 'tool_use', name: 'a', input: {} }] }] };
  const one = decodeRequest(body, 'anthropic'), two = decodeRequest(body, 'anthropic');
  assert.deepEqual(one, two); assert.equal(one.messages[1].toolCalls[0].arguments, '{"a":{"b":3,"y":2},"z":1}');
  assert.deepEqual(one.messages[1].toolCalls.map(c => c.name), ['b', 'a']);
});
test('Anthropic 递归剥离 cache_control 并记录断点', () => {
  const ir = decodeRequest(requestBody('anthropic'), 'anthropic');
  assert.equal(ir.cacheBreakpoints.length, 1); assert.equal(JSON.stringify(ir.messages).includes('cache_control'), false);
});
test('图片、工具结果与思考块不注入动态占位符', () => {
  const ir = decodeRequest({ model: 'm', messages: [{ role: 'assistant', content: [{ type: 'thinking', thinking: 'reason', signature: 'sig' }, { type: 'tool_use', id: 'c', name: 'f', input: {} }] }, { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'c', is_error: true, content: [{ type: 'text', text: 'error' }, { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } }] }] }] }, 'anthropic');
  assert.equal(ir.messages[0].thinking, 'reason'); assert.equal(ir.messages[2].content[1].type, 'image_url');
  assert.equal(normalize(ir, config).messages.some(m => m.thinking), false);
});
test('Gemini 无显式 ID 的并行工具结果按稳定顺序匹配', () => {
  const body = { contents: [{ role: 'model', parts: [{ functionCall: { name: 'f', args: {} } }, { functionCall: { name: 'f', args: {} } }] }, { role: 'user', parts: [{ functionResponse: { name: 'f', response: { a: 1 } } }, { functionResponse: { name: 'f', response: { a: 2 } } }] }] };
  const ir = decodeRequest(body, 'gemini', new Headers(), 'http://localhost/models/m:generateContent');
  assert.equal(ir.messages[1].toolCallId, ir.messages[0].toolCalls[0].id); assert.equal(ir.messages[2].toolCallId, ir.messages[0].toolCalls[1].id);
});
test('自由文本工具包装参数并还原 custom_tool_call', () => {
  const ir = decodeRequest({ model: 'm', input: 'edit', tools: [{ type: 'custom', name: 'patch' }] }, 'responses');
  const calls = [{ id: 'c', name: 'patch', arguments: '{"input":"*** Begin Patch"}' }]; validateCalls(calls, ir.tools);
  const r = newResult('m'); r.toolCalls = calls; assert.equal(responseObject('responses', r).output[0].input, '*** Begin Patch');
});
test('无效托管工具及未知内容块明确报错', () => {
  assert.throws(() => decodeRequest({ model: 'm', input: 'hi', tools: [{ type: 'web_search' }] }, 'responses'), /执行器/);
  assert.throws(() => decodeRequest({ model: 'm', messages: [{ role: 'user', content: [{ type: 'document' }] }] }, 'chat'), /不支持/);
});
test('不完整、未声明或不符合 Schema 的工具调用不产生可执行事件', () => {
  for (const c of [{ name: 'echo', arguments: '{}' }, { name: '', arguments: '{"payload":"hi"}' }, { name: 'echo', arguments: '{' }]) assert.throws(() => validateCalls([c], [{ name: 'echo', parameters: params }]), /上游/);
});
test('端点识别覆盖四种协议', () => {
  assert.equal(protocolOf('http://localhost/v1/messages'), 'anthropic'); assert.equal(protocolOf('http://localhost/v1beta/models/m:streamGenerateContent'), 'gemini'); assert.throws(() => protocolOf('http://localhost/x'), /不支持/);
});
