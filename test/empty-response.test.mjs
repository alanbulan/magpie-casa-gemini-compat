import test from 'node:test';
import assert from 'node:assert/strict';
import { gateway, makeRequest, requestBody, frames, completion } from './helpers.mjs';
import { loadConfig } from '../lib/config.mjs';
import { sse } from '../lib/util.mjs';

function empty(track) {
  const usage = { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 };
  if (track === 'sync') return Response.json({ choices: [{ message: { role: 'assistant', content: '' }, finish_reason: 'stop' }], usage });
  return new Response(sse('', { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage }) + 'data: [DONE]\n\n');
}
for (const protocol of ['responses', 'chat', 'anthropic', 'gemini']) for (const track of ['sync', 'stream']) for (const stream of [false, true]) {
  test(`${protocol}/${track}/${stream ? 'SSE' : 'JSON'} 空答复不伪装完成、不写缓存或历史`, async () => {
    const cfg = await loadConfig(), logs = []; cfg.channels[0].track = track;
    const g = await gateway(async () => empty(track), cfg, row => logs.push(row));
    const b = { ...requestBody(protocol, stream), _stream: stream };
    const res = await g.handle(makeRequest(protocol, b)), raw = await res.text();
    if (stream) { const es = frames(raw); assert.equal(es.length, 1); assert.ok(es[0].error || es[0].type === 'error'); }
    else { assert.equal(res.status, 502); assert.ok(JSON.parse(raw).error); }
    assert.equal(g.store.slots.size, 0); assert.equal(g.store.responses.size, 0);
    assert.equal(logs.at(-1).error, 'empty_upstream_response');
    assert.equal(logs.some(e => e.cache_status), false);
  });
}
test('空答复在首业务帧前允许既有备用通道完成', async () => {
  const cfg = await loadConfig(); cfg.channels.push({ ...cfg.channels[0], id: '备用Gemini', track: 'sync' });
  let attempts = 0;
  const g = await gateway(async () => ++attempts === 1 ? empty('stream') : Response.json(completion()), cfg);
  const res = await g.handle(makeRequest('responses', requestBody('responses', true)));
  const es = frames(await res.text());
  assert.equal(attempts, 2); assert.equal(es.at(-1).type, 'response.completed');
  assert.equal(es.filter(e => e.type === 'response.created').length, 1);
  assert.equal(g.store.slots.size, 1);
});
