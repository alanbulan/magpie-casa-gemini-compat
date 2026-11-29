import test from 'node:test';
import assert from 'node:assert/strict';
import { gateway, completion, requestBody, makeRequest, frames } from './helpers.mjs';
import { loadConfig } from '../lib/config.mjs';
import { contentParts, OutputFilter } from '../lib/output.mjs';
import { readSSE, sse } from '../lib/util.mjs';

for (const protocol of ['responses', 'chat', 'anthropic', 'gemini']) for (const track of ['sync', 'stream']) for (const streaming of [false, true]) {
  test(`${protocol}/${track}/${streaming ? 'SSE' : 'JSON'} 续传状态不误报完成、不记缓存、不泄露 token`, async () => {
    const cfg = await loadConfig(); cfg.channels[0].track = track;
    const token = 'private-continuation-state', logs = [];
    const g = await gateway(async () => {
      const choice = { index: 0, [track === 'sync' ? 'message' : 'delta']: { content: '...' }, finish_reason: 'CONTINUATION', continuationToken: token };
      return track === 'sync' ? Response.json({ choices: [choice] }) : new Response(sse('', { choices: [choice] }));
    }, cfg, e => logs.push(e));
    const res = await g.handle(makeRequest(protocol, { ...requestBody(protocol, streaming), _stream: streaming })), raw = await res.text();
    assert.equal(raw.includes(token), false);
    if (streaming) { const es = frames(raw); assert.equal(es.length, 1); assert.ok(es[0].error || es[0].type === 'error'); }
    else assert.equal(res.status, 502);
    assert.equal(g.store.slots.size, 0); assert.equal(g.store.responses.size, 0); assert.equal(g.store.providerStates.size, 0);
    assert.equal(logs.at(-1).error, 'unsupported_continuation'); assert.equal(JSON.stringify(logs).includes(token), false);
  });
}

test('业务帧后遇到续传明确终止，不重放正文或调用备用模型', async () => {
  const cfg = await loadConfig(); cfg.channels.push({ ...cfg.channels[0], id: '备用' });
  let calls = 0; const logs = [];
  const g = await gateway(async () => { calls++; return new Response(sse('', { choices: [{ delta: { content: '已生成的正文' } }] }) + sse('', { choices: [{ delta: {}, finish_reason: 'CONTINUATION' }], continuationToken: 'private' })); }, cfg, x => logs.push(x));
  const raw = await (await g.handle(makeRequest('responses', requestBody('responses', true)))).text();
  assert.equal(calls, 1); assert.equal(raw.match(/已生成的正文/g).length, 1);
  assert.equal(frames(raw).at(-1).code, 'unsupported_continuation');
  assert.equal(raw.includes('response.completed'), false); assert.equal(g.store.responses.size, 0);
  assert.equal(logs.at(-1).business_frame_emitted, true);
});

test('原生续传入口显式拒绝，不把 token 丢弃后重新生成', async () => {
  let calls = 0; const g = await gateway(async () => { calls++; return Response.json(completion()); });
  const response = await g.handle(makeRequest('gemini', { ...requestBody('gemini'), continuationToken: 'private' }));
  assert.equal(response.status, 400); assert.equal(calls, 0);
});

test('错误的原生/Interactions 响应、未知结束状态和缺结束字段均不静默成功', async () => {
  for (const sample of [
    { candidates: [{ content: { parts: [{ text: '答案' }] }, finishReason: 'STOP' }] },
    { event_type: 'step.delta', delta: { type: 'text', text: '答案' } },
    { choices: [{ message: { content: '答案' }, finish_reason: 'unknown' }] },
    { choices: [{ message: { content: '答案' } }] },
  ]) {
    const g = await gateway(async () => Response.json(sample));
    assert.equal((await g.handle(makeRequest('chat', requestBody('chat')))).status, 502);
    assert.equal(g.store.slots.size, 0);
  }
  assert.throws(() => contentParts({ content: [{ type: 'unknown_encoded_payload', data: 'hidden' }] }), e => e.code === 'unsupported_upstream_content');
});

test('点号前言不会抢先打开门控，工具缺参仍可走一次既有同步兜底', async () => {
  const cfg = await loadConfig(); let attempts = 0;
  const g = await gateway(async () => {
    if (++attempts > 1) return Response.json(completion());
    return new Response(sse('', { choices: [{ delta: { content: '...\n\n' } }] }) + sse('', { choices: [{ delta: { tool_calls: [{ index: 0, id: 'bad', function: { name: 'echo', arguments: '{}' } }] }, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 100, completion_tokens: 10 } }));
  }, cfg);
  const es = frames(await (await g.handle(makeRequest('responses', requestBody('responses', true)))).text());
  assert.equal(attempts, 2); assert.equal(es.at(-1).type, 'response.completed');
  assert.equal(es.filter(e => e.type === 'response.created').length, 1);
  assert.equal(es.filter(e => e.type === 'response.output_text.delta').map(e => e.delta).join(''), 'hello');
});

test('合法省略号、代码中的点和后续正文原样保留，不凭点号编造错误', () => {
  for (const text of ['...', '…', '...\n正文', 'const x = {...value};']) {
    let sent = ''; const f = new OutputFilter(s => sent += s);
    for (const char of text) f.push(char);
    if (/^[.\u2026]+$/.test(text)) assert.equal(sent, '');
    f.finish(); assert.equal(sent, text);
  }
});

test('UTF-8 逐字节、JSON Unicode 转义和 SSE 注释只按协议解码一次', async () => {
  const wire = ': keep-alive\n\ndata: {"choices":[{"delta":{"content":"\\u4f60\\u597d😀"}}]}\n\ndata: [DONE]\n\n';
  const bytes = Buffer.from(wire); let offset = 0;
  const body = new ReadableStream({ pull(c) { if (offset === bytes.length) c.close(); else c.enqueue(bytes.subarray(offset, ++offset)); } });
  const out = []; for await (const frame of readSSE(new Response(body))) out.push(frame);
  assert.equal(out.length, 1); assert.equal(contentParts(out[0].choices[0].delta).text, '你好😀');
  assert.equal(contentParts({ content: String.raw`\u4f60` }).text, String.raw`\u4f60`);
});
