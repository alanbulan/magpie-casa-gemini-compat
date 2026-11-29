import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { gateway, completion, requestBody, makeRequest, frames, params } from './helpers.mjs';
import { loadConfig, validateConfig } from '../lib/config.mjs';
import { validateCalls } from '../lib/prefix.mjs';
import { hash, sse } from '../lib/util.mjs';

const protocols = ['responses', 'chat', 'anthropic', 'gemini'];
const broken = () => {
  const data = completion({ prompt_tokens: 90000, completion_tokens: 17 });
  data.choices[0].message.content = '失败尝试正文不应输出';
  data.choices[0].message.tool_calls[0].function.name = '未声明私密工具';
  return data;
};
function upstream(data, track) {
  if (track === 'sync') return Response.json(data);
  const c = data.choices[0], calls = c.message.tool_calls;
  return new Response(sse('', { choices: [{ index: 0, delta: { tool_calls: calls.map((x, index) => ({ index, ...x })) } }] })
    + sse('', { choices: [{ index: 0, delta: {}, finish_reason: c.finish_reason }], usage: data.usage }) + 'data: [DONE]\n\n');
}
function resultCalls(value, protocol, stream) {
  const events = stream ? frames(value) : [JSON.parse(value)];
  if (protocol === 'responses') return (stream ? events.find(e => e.type === 'response.completed')?.response : events[0])?.output.filter(x => x.type === 'function_call') ?? [];
  if (protocol === 'chat') return events.flatMap(e => e.choices ?? []).flatMap(c => (stream ? c.delta : c.message)?.tool_calls ?? []);
  if (protocol === 'anthropic') return stream ? events.filter(e => e.content_block?.type === 'tool_use') : events[0].content.filter(c => c.type === 'tool_use');
  return events.flatMap(e => e.candidates ?? []).flatMap(c => c.content?.parts ?? []).filter(p => p.functionCall);
}
async function config(track = 'sync') {
  const c = await loadConfig(); c.channels[0].track = track; c.channels[0].streamVerified = true; c.channels[0].toolRetryTrack = 'same'; return c;
}

for (const protocol of protocols) for (const track of ['sync', 'stream']) for (const stream of [false, true]) {
  test(`${protocol} 上游${track} 客户端${stream ? 'SSE' : 'JSON'}：工具异常只重试一次且仅交付成功调用`, async () => {
    const sent = [], logs = [];
    const g = await gateway(async (_url, init) => { sent.push({ body: init.body, key: init.headers.authorization }); return upstream(sent.length === 1 ? broken() : completion(), track); }, await config(track), e => logs.push(e));
    const body = { ...requestBody(protocol, stream), _stream: stream };
    const res = await g.handle(makeRequest(protocol, body)); assert.equal(res.status, 200);
    const text = await res.text();
    assert.equal(sent.length, 2); assert.deepEqual(sent[0], sent[1]);
    assert.equal(resultCalls(text, protocol, stream).length, 1);
    assert.equal(text.includes('失败尝试'), false); assert.equal(text.includes('未声明私密工具'), false);
    assert.equal(logs.length, 2);
    const rejection = logs[0], success = logs[1];
    assert.equal(rejection.tool_issue, 'undeclared_name'); assert.equal(rejection.declared_tool_index, -1);
    assert.equal(rejection.tool_name_hash, hash('未声明私密工具'));
    assert.equal(rejection.declared_names_hash, hash(['echo'])); assert.equal(rejection.declared_tool_count, 1);
    assert.equal(rejection.action, 'retry_tool_call'); assert.equal(rejection.business_frame_emitted, false);
    assert.equal(rejection.discarded_usage.raw_prompt_tokens, 90000);
    assert.equal(success.raw_prompt_tokens, 1000); assert.equal(success.cache_status, 'COLD_START');
    assert.equal(success.total_input_tokens, 1000); assert.equal(success.output_tokens, 10);
    assert.equal(success.trace.filter(e => e.status === 200).length, 2);
    assert.equal(JSON.stringify(logs).includes('私密'), false);
    assert.equal(JSON.stringify(logs).includes('test-secret'), false);
  });
}

test('名称、JSON、Schema、重复 ID 的错误类别独立且诊断不含业务数据', () => {
  const tools = [{ name: '私密声明', parameters: { ...params, properties: { payload: { type: 'string', const: '私密值' } } } }];
  const call = { id: '私密调用', name: '私密声明', arguments: '{"payload":"私密值"}' };
  const cases = [
    [[{ ...call, name: '' }], 'missing_name'],
    [[{ ...call, name: undefined }], 'missing_name'],
    [[{ ...call, name: 12 }], 'missing_name'],
    [[{ ...call, name: '私密未知' }], 'undeclared_name'],
    [[{ ...call, arguments: '{"私密内容":' }], 'invalid_arguments_json'],
    [[{ ...call, arguments: '{"payload":"私密错误值"}' }], 'schema_mismatch'],
    [[{ ...call }, { ...call }], 'duplicate_id'],
  ];
  for (const [calls, issue] of cases) assert.throws(() => validateCalls(calls, tools), e => {
    assert.equal(e.code, 'invalid_tool_call'); assert.equal(e.toolDiagnostic.tool_issue, issue);
    assert.equal(JSON.stringify(e).includes('私密'), false); assert.equal(e.message.includes('私密'), false);
    if (issue === 'schema_mismatch') { assert.equal(e.toolDiagnostic.schema_keyword, 'const'); assert.equal(e.toolDiagnostic.argument_path_hash, hash('/payload')); }
    return true;
  });
});

for (const protocol of protocols) test(`${protocol} 连续失败只有两次尝试、无业务输出、无会话写入`, async () => {
  let count = 0; const logs = [], g = await gateway(async () => { count++; return Response.json(broken()); }, {}, e => logs.push(e));
  const b = { ...requestBody(protocol, true), _stream: true };
  const es = frames(await (await g.handle(makeRequest(protocol, b))).text());
  assert.equal(count, 2); assert.equal(es.length, 1); assert.ok(es[0].error || es[0].type === 'error');
  assert.equal(g.store.slots.size, 0); assert.equal(g.store.responses.size, 0);
  assert.equal(logs[1].action, 'tool_retry_exhausted'); assert.equal(logs.at(-1).error, 'invalid_tool_call');
});

test('关闭重试后只尝试一次；旧配置省略时默认重试一次；边界受 Schema 限制', async () => {
  for (const n of [0, undefined]) {
    const cfg = await config(); if (n === undefined) delete cfg.channels[0].toolCallRetries; else cfg.channels[0].toolCallRetries = n;
    let count = 0; const g = await gateway(async () => { count++; return Response.json(broken()); }, cfg);
    assert.equal((await g.handle(makeRequest('chat', requestBody('chat')))).status, 502);
    assert.equal(count, n === 0 ? 1 : 2);
  }
  for (const n of [-1, 2, 1.5, '1']) { const cfg = await config(); cfg.channels[0].toolCallRetries = n; assert.throws(() => validateConfig(cfg), /配置无效/); }
});

test('重试期间只有注释心跳，开始事件与工具调用只发送一次', async () => {
  let attempts = 0; const g = await gateway(async () => { attempts++; await delay(35); return Response.json(attempts === 1 ? broken() : completion()); }, { ...await config(), heartbeatMs: 10 });
  const text = await (await g.handle(makeRequest('anthropic', requestBody('anthropic', true)))).text();
  assert.equal(attempts, 2); assert.ok(text.startsWith(': keep-alive\n\n'));
  assert.ok(text.lastIndexOf(': keep-alive') < text.indexOf('event: message_start'));
  const es = frames(text); assert.equal(es.filter(e => e.type === 'message_start').length, 1);
  assert.equal(es.filter(e => e.content_block?.type === 'tool_use').length, 1);
  assert.equal(es.at(-1).type, 'message_stop');
});

test('已经发出流式正文时禁止重试或切通道，并记录明确原因', async () => {
  const cfg = await config('stream'); cfg.channels.push({ ...cfg.channels[0], id: '备用' });
  let count = 0; const logs = [];
  const wire = sse('', { choices: [{ index: 0, delta: { content: '已经输出的正文' } }] });
  const g = await gateway(async () => { count++; const r = upstream(broken(), 'stream'); return new Response(wire + await r.text()); }, cfg, e => logs.push(e));
  const es = frames(await (await g.handle(makeRequest('responses', requestBody('responses', true)))).text());
  assert.equal(count, 1); assert.ok(es.some(e => e.type === 'response.output_text.delta'));
  assert.equal(es.at(-1).type, 'error'); assert.equal(es.some(e => e.type === 'response.completed'), false);
  assert.equal(logs[0].action, 'stop_after_output'); assert.equal(logs[0].business_frame_emitted, true);
});

test('工具重试耗尽后按已有备用通道降级，不无限重试', async () => {
  const cfg = await config(); cfg.channels.push({ ...cfg.channels[0], id: '备用' });
  const sent = []; const g = await gateway(async (_url, init) => { sent.push(init.headers.authorization); return Response.json(sent.length <= 2 ? broken() : completion()); }, cfg);
  g.credentials = async c => ({ key: c.id, identity: c.id, baseURL: 'https://example.invalid/v1' });
  assert.equal((await g.handle(makeRequest('chat', requestBody('chat')))).status, 200);
  assert.deepEqual(sent, ['Bearer casa-cache', 'Bearer casa-cache', 'Bearer 备用']);
  let count = 0;
  const allFail = await gateway(async () => { count++; return Response.json(broken()); }, cfg);
  assert.equal((await allFail.handle(makeRequest('chat', requestBody('chat')))).status, 502);
  assert.equal(count, 3);
});

test('400 尾部裁剪与工具重试互不消耗预算，重试保持裁剪后的字节', async () => {
  for (const order of ['trim-first', 'tool-first']) {
    const bodies = [], logs = [];
    const g = await gateway(async (_url, init) => {
      bodies.push(init.body);
      if (bodies.length === 3) return Response.json(completion());
      const trim = order === 'trim-first' ? bodies.length === 1 : bodies.length === 2;
      return trim ? new Response('', { status: 400 }) : Response.json(broken());
    }, {}, e => logs.push(e));
    const b = requestBody('chat'); b.messages.at(-1).content = '正文\n<codex_goal>尾部辅助</codex_goal>';
    assert.equal((await g.handle(makeRequest('chat', b))).status, 200); assert.equal(bodies.length, 3);
    assert.equal(bodies[order === 'trim-first' ? 1 : 0], bodies[order === 'trim-first' ? 2 : 1]);
    assert.equal(JSON.parse(bodies.at(-1)).messages.at(-1).content, '正文');
    assert.equal(logs.at(-1).trace.filter(x => x.action === 'trim_tail').length, 1);
  }
});

test('取消在重试前生效，不再请求上游', async () => {
  const abort = new AbortController(); let count = 0;
  const g = await gateway(async () => { count++; return Response.json(broken()); }, {}, e => { if (e.event === 'tool_call_rejected') abort.abort(); });
  await (await g.handle(makeRequest('responses', requestBody('responses', true), abort.signal))).text();
  assert.equal(count, 1); assert.equal(g.store.slots.size, 0);
});

test('输出预算耗尽不重试、不交付截断工具', async () => {
  let count = 0; const g = await gateway(async () => { count++; const d = broken(); d.choices[0].finish_reason = 'length'; return Response.json(d); });
  const data = await (await g.handle(makeRequest('responses', requestBody('responses')))).json();
  assert.equal(count, 1); assert.equal(data.status, 'incomplete'); assert.equal(data.output.some(x => x.type === 'function_call'), false);
});

test('非法调用容器与流式 ID 变化也有可定位诊断', async () => {
  for (const kind of ['shape', 'id', 'index']) {
    let count = 0; const logs = [];
    const g = await gateway(async () => {
      count++;
      if (kind === 'shape') { const d = broken(); d.choices[0].message.tool_calls = {}; return Response.json(d); }
      if (kind === 'index') return new Response(sse('', { choices: [{ delta: { tool_calls: [{ index: '私密索引', function: { name: 'echo' } }] } }] }));
      return new Response([{ id: 'a', name: 'echo' }, { id: 'b' }].map(c => sse('', { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: c.id, function: { name: c.name, arguments: '' } }] } }] })).join(''));
    }, await config(kind === 'shape' ? 'sync' : 'stream'), e => logs.push(e));
    assert.equal((await g.handle(makeRequest('chat', requestBody('chat')))).status, 502); assert.equal(count, 2);
    assert.equal(logs[0].tool_issue, kind === 'id' ? 'stream_id_changed' : 'invalid_call_shape');
    assert.equal(JSON.stringify(logs).includes('私密'), false);
  }
});
