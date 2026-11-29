import test from 'node:test';
import assert from 'node:assert/strict';
import { StreamToolCollector } from '../lib/stream-tools.mjs';
import { loadConfig, validateConfig } from '../lib/config.mjs';
import { validateCalls } from '../lib/prefix.mjs';
import { gateway, requestBody, makeRequest, frames } from './helpers.mjs';
import { sse } from '../lib/util.mjs';

const schema = { type: 'object', properties: { cmd: { type: 'string' }, workdir: { type: 'string' } }, required: ['cmd', 'workdir'], additionalProperties: false };
const tools = [{ name: 'exec_command', parameters: schema }];
const args = [
  '{ "cmd": "cat /tmp/audit-a.json", "workdir": "/tmp" }',
  JSON.stringify({ cmd: "python3 - <<'PY'\nprint('中文 }{ \\\" $HOME')\nPY", workdir: '/tmp/工具 参数' }),
  JSON.stringify({ cmd: "printf '%s\\n' '==='", workdir: '/tmp' }),
];
const header = { index: 0, id: 'source-call', type: 'function', function: { name: 'exec_command', arguments: '' } };
function collector(fragments = args, mode = 'json_sequence') {
  const c = new StreamToolCollector(mode); c.push([header]);
  for (const fragment of fragments) c.push([{ index: 0, function: { arguments: fragment } }]);
  return c;
}
function wire(fragments = args, stop = 'tool_calls') {
  return [sse('', { choices: [{ index: 0, delta: { content: '先检查，再执行。' } }] }),
    ...[header, ...fragments.map(argumentsValue => ({ index: 0, function: { arguments: argumentsValue } }))].map(c => sse('', { choices: [{ index: 0, delta: { tool_calls: [c] } }] })),
    sse('', { choices: [{ index: 0, delta: {}, finish_reason: stop }], usage: { prompt_tokens: 12000, completion_tokens: 70, prompt_tokens_details: { cached_tokens: 8000 } } }), 'data: [DONE]\n\n'].join('');
}
function body(protocol, stream) {
  const b = { ...requestBody(protocol, stream), _stream: stream };
  if (protocol === 'responses') b.tools = [{ type: 'function', ...tools[0] }];
  else if (protocol === 'chat') b.tools = [{ type: 'function', function: tools[0] }];
  else if (protocol === 'anthropic') b.tools = [{ name: 'exec_command', input_schema: schema }];
  else b.tools = [{ functionDeclarations: tools }];
  return b;
}
function decoded(text, protocol, stream) {
  const es = stream ? frames(text) : [JSON.parse(text)]; let calls, textValue;
  if (protocol === 'responses') {
    const r = stream ? es.find(e => e.type === 'response.completed')?.response : es[0];
    calls = r.output.filter(x => x.type === 'function_call').map(x => ({ id: x.call_id, name: x.name, raw: x.arguments }));
    textValue = stream ? es.filter(e => e.type === 'response.output_text.delta').map(e => e.delta).join('') : r.output.filter(x => x.type === 'message').flatMap(x => x.content).map(x => x.text).join('');
  } else if (protocol === 'anthropic') {
    calls = stream ? es.filter(e => e.content_block?.type === 'tool_use').map(e => ({ id: e.content_block.id, name: e.content_block.name, raw: es.filter(d => d.index === e.index && d.delta?.type === 'input_json_delta').map(d => d.delta.partial_json).join('') })) : es[0].content.filter(x => x.type === 'tool_use').map(x => ({ id: x.id, name: x.name, raw: JSON.stringify(x.input) }));
    textValue = stream ? es.filter(e => e.delta?.type === 'text_delta').map(e => e.delta.text).join('') : es[0].content.filter(x => x.type === 'text').map(x => x.text).join('');
  } else if (protocol === 'chat') {
    calls = es.flatMap(e => e.choices ?? []).flatMap(x => (stream ? x.delta : x.message)?.tool_calls ?? []).map(x => ({ id: x.id, name: x.function.name, raw: x.function.arguments }));
    textValue = es.flatMap(e => e.choices ?? []).map(x => (stream ? x.delta : x.message)?.content ?? '').join('');
  } else {
    const parts = es.flatMap(e => e.candidates ?? []).flatMap(c => c.content?.parts ?? []);
    calls = parts.filter(p => p.functionCall).map(p => ({ id: p.functionCall.id, name: p.functionCall.name, raw: JSON.stringify(p.functionCall.args) }));
    textValue = parts.map(p => p.text ?? '').join('');
  }
  return { calls, text: textValue };
}

test('同名完整对象在 SSE 参数片段边界恢复，原串、顺序及派生 ID 稳定', () => {
  const one = collector().finish('tool_calls', tools), two = collector().finish('tool_calls', tools);
  assert.deepEqual(one, two); assert.deepEqual(one.calls.map(c => c.arguments), args);
  assert.equal(one.calls[0].id, 'source-call'); assert.equal(new Set(one.calls.map(c => c.id)).size, 3);
  assert.deepEqual(one.repairs, [{ tool_index: 0, restored_calls: 3 }]);
  validateCalls(one.calls, tools);
});
test('单个对象可跨多个参数分片；字符串中的括号、转义和换行不作为调用边界', () => {
  const fragments = args.flatMap(raw => [raw.slice(0, 6), raw.slice(6, -2), raw.slice(-2)]);
  const result = collector(fragments).finish('tool_calls', tools);
  assert.deepEqual(result.calls.map(c => c.arguments), args);
  const single = collector([args[1].slice(0, 18), args[1].slice(18)]).finish('tool_calls', tools);
  assert.equal(single.calls.length, 1); assert.equal(single.calls[0].arguments, args[1]); assert.equal(single.repairs.length, 0);
});
test('交错的不同 index 保持索引顺序，修复只作用于自己的分片', () => {
  const c = collector([args[0]]);
  c.push([{ index: 2, id: 'independent', function: { name: 'exec_command', arguments: args[2] } }]);
  c.push([{ index: 0, function: { arguments: args[1] } }]);
  const result = c.finish('tool_calls', tools);
  assert.deepEqual(result.calls.map(c => c.arguments), [args[0], args[1], args[2]]);
  assert.equal(result.calls.at(-1).id, 'independent'); validateCalls(result.calls, tools);
});
test('截断、错误尾巴、数组、标量、无片段边界和重复对象保持拒绝', () => {
  const reordered = JSON.stringify({ workdir: '/tmp', cmd: 'cat /tmp/audit-a.json' });
  for (const bad of [[args[0], '{"cmd":'], [args[0], 'garbage'], [args.join('')], ['[]', args[0]], ['null', args[0]], ['1', args[0]], [args[0], args[0]], [args[0], reordered]]) {
    const result = collector(bad).finish('tool_calls', tools);
    assert.equal(result.repairs.length, 0);
    assert.throws(() => validateCalls(result.calls, tools), e => e.code === 'invalid_tool_call');
  }
});
test('未知工具、Schema 错误、ID 改变、缺索引、重复 ID 均不放宽校验', () => {
  assert.throws(() => collector([args[0], '{}']).finish('tool_calls', tools), e => e.toolDiagnostic.tool_issue === 'schema_mismatch');
  assert.throws(() => collector().finish('tool_calls', []), e => e.toolDiagnostic.tool_issue === 'undeclared_name');
  const changed = collector([args[0]]);
  assert.throws(() => changed.push([{ index: 0, id: 'different', function: { arguments: args[1] } }]), e => e.toolDiagnostic.tool_issue === 'stream_id_changed');
  const noIndex = new StreamToolCollector('json_sequence'); noIndex.push([{ ...header, index: undefined }]);
  noIndex.push([{ function: { arguments: args[0] } }]); noIndex.push([{ function: { arguments: args[1] } }]);
  assert.equal(noIndex.finish('tool_calls', tools).repairs.length, 0);
  const duplicate = collector(); duplicate.push([{ index: 1, id: 'source-call', function: { name: 'exec_command', arguments: args[0] } }]);
  assert.throws(() => validateCalls(duplicate.finish('tool_calls', tools).calls, tools), e => e.toolDiagnostic.tool_issue === 'duplicate_id');
});
test('关闭兼容、非工具结束或预算截断不恢复对象序列', async () => {
  for (const [mode, stop] of [['strict','tool_calls'], [undefined,'tool_calls'], ['json_sequence','stop'], ['json_sequence','length']]) {
    const c = new StreamToolCollector(mode); c.push([header]); for (const raw of args) c.push([{ index: 0, function: { arguments: raw } }]);
    assert.equal(c.finish(stop, tools).repairs.length, 0);
  }
  const cfg = await loadConfig(); cfg.channels[0].streamToolMode = 'guess'; assert.throws(() => validateConfig(cfg), /配置无效/);
});

for (const protocol of ['responses', 'chat', 'anthropic', 'gemini']) for (const stream of [false, true]) {
  test(`${protocol}/${stream ? 'SSE' : 'JSON'} 已有正文时仍恢复三个工具，仅一次请求、不重复正文、不丢用量`, async () => {
    const cfg = await loadConfig(), logs = []; let attempts = 0;
    const g = await gateway(async () => { attempts++; return new Response(wire()); }, cfg, e => logs.push(e));
    const response = await g.handle(makeRequest(protocol, body(protocol, stream))), text = await response.text();
    assert.equal(response.status, 200); assert.equal(attempts, 1);
    if (stream) assert.equal(frames(text).some(e => e.error || e.type === 'error'), false);
    const result = decoded(text, protocol, stream);
    assert.equal(result.text, '先检查，再执行。'); assert.equal(result.calls.length, 3);
    assert.equal(new Set(result.calls.map(c => c.id)).size, 3);
    assert.deepEqual(result.calls.map(c => JSON.parse(c.raw)), args.map(JSON.parse));
    if (protocol === 'responses' || protocol === 'chat') assert.deepEqual(result.calls.map(c => c.raw), args);
    assert.equal(logs[0].event, 'tool_stream_normalized'); assert.equal(logs[0].business_frame_emitted, stream);
    assert.equal(logs.at(-1).track, 'stream'); assert.equal(logs.at(-1).total_input_tokens, 12000); assert.equal(logs.at(-1).cached_tokens, 8000);
    assert.equal(logs.at(-1).trace.filter(t => t.status === 200).length, 1);
    const logged = JSON.stringify(logs); for (const secret of ['exec_command','/tmp/audit','python3','test-secret']) assert.equal(logged.includes(secret), false);
  });
}

test('正文在模型结束前到达，工具在全部校验后一次性出现', async () => {
  let release;
  const gate = new Promise(r => { release = r; }), cfg = await loadConfig();
  const g = await gateway(async () => new Response(new ReadableStream({ async start(c) {
    c.enqueue(new TextEncoder().encode(sse('', { choices: [{ delta: { content: '即时正文' } }] })));
    await gate;
    c.enqueue(new TextEncoder().encode(wire().replace(sse('', { choices: [{ index: 0, delta: { content: '先检查，再执行。' } }] }), ''))); c.close();
  } })), cfg);
  const res = await g.handle(makeRequest('responses', body('responses', true))), reader = res.body.getReader(), decoder = new TextDecoder(); let text = '';
  try {
    while (!text.includes('即时正文')) { const r = await reader.read(); assert.equal(r.done, false); text += decoder.decode(r.value); }
    assert.equal(text.includes('function_call'), false); assert.equal(text.includes('response.completed'), false);
    release(); for (;;) { const r = await reader.read(); if (r.done) break; text += decoder.decode(r.value); }
    assert.equal(decoded(text,'responses',true).calls.length,3);
  } finally { release(); await reader.cancel(); }
});

test('预算耗尽不发恢复后的可执行工具；取消后不发送更多业务内容', async () => {
  const cfg = await loadConfig(), logs = [], abort = new AbortController();
  const g = await gateway(async () => new Response(wire(args, 'length')), cfg, e => logs.push(e));
  const es = frames(await (await g.handle(makeRequest('responses', body('responses', true)))).text());
  assert.equal(es.at(-1).type,'response.incomplete'); assert.equal(es.some(e => e.type.includes('function_call')),false); assert.equal(logs.some(e=>e.event==='tool_stream_normalized'),false);
  const cancelled = await gateway(async () => new Response(wire()), cfg, e => { if(e.event==='tool_stream_normalized')abort.abort(); });
  const text = await (await cancelled.handle(makeRequest('responses', body('responses',true),abort.signal))).text();
  assert.equal(text.includes('function_call'),false);
  assert.equal(cancelled.store.slots.size,0); assert.equal(cancelled.store.responses.size,0);
});
