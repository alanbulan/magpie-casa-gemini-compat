import test from 'node:test';
import assert from 'node:assert/strict';
import { onRequest, onEvent, onResponse } from '../route.middleware.js';

function context(protocol = 'responses') {
  const value = { protocol, state: {}, options: { sourceProvider: 'casa-gemini', providerId: 'casa-gemini-compat' } };
  onRequest({ model: 'casa-gemini/gemini-4-carbon' }, value);
  return value;
}

test('onResponse 合并 Responses 输出并完整丢弃 tool carrier', () => {
  const ctx = context();
  const body = {
    output: [
      { type: 'function_call', id: 'fc-real', call_id: 'real', name: 'exec_command', arguments: '{}' },
      { type: 'function_call', id: 'fc-tool', call_id: 'carrier', name: 'tool', arguments: '{"cmd":"git status"}' },
    ],
  };
  assert.equal(onResponse(body, ctx), body);
  assert.deepEqual(body.output.map(item => [item.id, item.call_id, item.name, item.arguments]), [['fc-real', 'real', 'exec_command', '{"cmd":"git status"}']]);
});

test('onResponse 合并 Chat tool_calls 并保持普通完整调用', () => {
  const ctx = context('chat');
  const body = { choices: [{ message: { tool_calls: [
    { id: 'complete', function: { name: 'read', arguments: '{"path":"a"}' } },
    { id: 'real', function: { name: 'read', arguments: '{}' } },
    { id: 'carrier', function: { name: 'tool', arguments: '{"path":"b"}' } },
  ] } }] };
  onResponse(body, ctx);
  assert.deepEqual(body.choices[0].message.tool_calls.map(call => [call.id, call.function.name, call.function.arguments]), [
    ['complete', 'read', '{"path":"a"}'],
    ['real', 'read', '{"path":"b"}'],
  ]);
});

test('Responses SSE 缓存真实空参 done，映射多组 carrier 生命周期并归一索引', () => {
  const ctx = context();
  const emit = event => onEvent(event, ctx);
  const realOne = { type: 'function_call', id: 'fc-one', call_id: 'one', name: 'exec_command', arguments: '{}' };
  const toolOne = { type: 'function_call', id: 'fc-tool-one', call_id: 'tool-one', name: 'tool', arguments: '' };
  const realTwo = { type: 'function_call', id: 'fc-two', call_id: 'two', name: 'apply_patch', arguments: '{}' };
  const toolTwo = { type: 'function_call', id: 'fc-tool-two', call_id: 'tool-two', name: 'tool', arguments: '' };

  const addedOne = emit({ type: 'response.output_item.added', output_index: 0, item: { ...realOne } });
  assert.equal(addedOne.item.arguments, '');
  assert.equal(emit({ type: 'response.function_call_arguments.delta', output_index: 0, item_id: realOne.id, delta: '{}' }), null);
  assert.equal(emit({ type: 'response.function_call_arguments.done', output_index: 0, item_id: realOne.id, arguments: '{}' }), null);
  assert.equal(emit({ type: 'response.output_item.done', output_index: 0, item: { ...realOne } }), null);
  assert.equal(emit({ type: 'response.output_item.added', output_index: 1, item: { ...toolOne } }), null);
  assert.equal(emit({ type: 'response.function_call_arguments.delta', output_index: 1, item_id: toolOne.id, delta: '{"cmd":' }), null);
  const doneOne = emit({ type: 'response.function_call_arguments.done', output_index: 1, item_id: toolOne.id, arguments: '{"cmd":"git status"}' });
  assert.deepEqual([doneOne.item_id, doneOne.output_index, doneOne.arguments], [realOne.id, 0, '{"cmd":"git status"}']);
  const itemOne = emit({ type: 'response.output_item.done', output_index: 1, item: { ...toolOne, arguments: '{"cmd":"git status"}' } });
  assert.deepEqual([itemOne.output_index, itemOne.item.id, itemOne.item.name, itemOne.item.arguments], [0, realOne.id, realOne.name, '{"cmd":"git status"}']);

  const addedTwo = emit({ type: 'response.output_item.added', output_index: 2, item: { ...realTwo } });
  assert.equal(addedTwo.output_index, 1);
  assert.equal(emit({ type: 'response.function_call_arguments.delta', output_index: 2, item_id: realTwo.id, delta: '{}' }), null);
  assert.equal(emit({ type: 'response.function_call_arguments.done', output_index: 2, item_id: realTwo.id, arguments: '{}' }), null);
  assert.equal(emit({ type: 'response.output_item.done', output_index: 2, item: { ...realTwo } }), null);
  assert.equal(emit({ type: 'response.output_item.added', output_index: 3, item: { ...toolTwo } }), null);
  const doneTwo = emit({ type: 'response.function_call_arguments.done', output_index: 3, item_id: toolTwo.id, arguments: '{"patch":"diff"}' });
  assert.deepEqual([doneTwo.item_id, doneTwo.output_index, doneTwo.arguments], [realTwo.id, 1, '{"patch":"diff"}']);
  const itemTwo = emit({ type: 'response.output_item.done', output_index: 3, item: { ...toolTwo, arguments: '{"patch":"diff"}' } });
  assert.deepEqual([itemTwo.output_index, itemTwo.item.id, itemTwo.item.name, itemTwo.item.arguments], [1, realTwo.id, realTwo.name, '{"patch":"diff"}']);

  const complete = emit({ type: 'response.completed', response: { output: [realOne, toolOne, realTwo, toolTwo] } });
  assert.deepEqual(complete.response.output.map(item => [item.id, item.call_id, item.name, item.arguments]), [
    ['fc-one', 'one', 'exec_command', '{"cmd":"git status"}'],
    ['fc-two', 'two', 'apply_patch', '{"patch":"diff"}'],
  ]);
});

test('Chat SSE 将 carrier delta 归并到原 index，零参无 carrier 在结束帧恢复 {}', () => {
  const ctx = context('chat');
  const merged = onEvent({ choices: [{ index: 0, delta: { tool_calls: [
    { index: 0, id: 'real', function: { name: 'exec_command', arguments: '{}' } },
    { index: 1, id: 'carrier', function: { name: 'tool', arguments: '{"cmd":"git branch"}' } },
    { index: 2, id: 'zero', function: { name: 'get_goal', arguments: '{}' } },
  ] } }] }, ctx);
  const calls = merged.choices[0].delta.tool_calls;
  assert.deepEqual(calls.map(call => [call.index, call.id, call.function.name, call.function.arguments]), [
    [0, 'real', 'exec_command', ''],
    [0, undefined, undefined, '{"cmd":"git branch"}'],
    [1, 'zero', 'get_goal', ''],
  ]);
  const finish = onEvent({ choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] }, ctx);
  assert.deepEqual(finish.choices[0].delta.tool_calls, [{ index: 1, function: { arguments: '{}' } }]);
});

test('onResponse 保留完整调用，非目标请求不启用工具过滤', () => {
  const ctx = context();
  const full = { output: [{ type: 'function_call', name: 'exec_command', arguments: '{"cmd":"git status"}' }] };
  onResponse(full, ctx);
  assert.equal(full.output.length, 1);
  const other = { protocol: 'responses', state: {}, options: {}, };
  const body = { model: 'openai/gpt-test', output: [{ type: 'function_call', name: 'tool', arguments: '{}' }] };
  onRequest(body, other);
  assert.equal(onResponse(body, other).output.length, 1);
});

test('Responses JSON 不会把 message 当作 tool carrier 的真实调用', () => {
  const ctx = context();
  const body = { output: [
    { type: 'message', id: 'message', role: 'assistant', content: [] },
    { type: 'function_call', id: 'carrier', call_id: 'carrier', name: 'tool', arguments: '{"cmd":"ignored"}' },
  ] };
  onResponse(body, ctx);
  assert.deepEqual(body.output, [{ type: 'message', id: 'message', role: 'assistant', content: [] }]);
});

test('Responses SSE 普通分片参数原样递增，零参无 carrier 保留 completed 输出', () => {
  const ctx = context();
  const emit = event => onEvent(event, ctx);
  const normal = { type: 'function_call', id: 'fc-normal', call_id: 'normal', name: 'exec_command', arguments: '{}' };
  assert.equal(emit({ type: 'response.output_item.added', output_index: 0, item: { ...normal } }).item.arguments, '');
  assert.equal(emit({ type: 'response.function_call_arguments.delta', output_index: 0, item_id: normal.id, delta: '{"cmd":' }).delta, '{"cmd":');
  assert.equal(emit({ type: 'response.function_call_arguments.delta', output_index: 0, item_id: normal.id, delta: '"git status"}' }).delta, '"git status"}');
  assert.equal(emit({ type: 'response.function_call_arguments.done', output_index: 0, item_id: normal.id, arguments: '{"cmd":"git status"}' }).arguments, '{"cmd":"git status"}');
  assert.equal(emit({ type: 'response.output_item.done', output_index: 0, item: { ...normal, arguments: '{"cmd":"git status"}' } }).item.arguments, '{"cmd":"git status"}');

  const zero = { type: 'function_call', id: 'fc-zero', call_id: 'zero', name: 'get_goal', arguments: '{}' };
  emit({ type: 'response.output_item.added', output_index: 1, item: { ...zero } });
  assert.equal(emit({ type: 'response.function_call_arguments.delta', output_index: 1, item_id: zero.id, delta: '{}' }), null);
  assert.equal(emit({ type: 'response.function_call_arguments.done', output_index: 1, item_id: zero.id, arguments: '{}' }), null);
  assert.equal(emit({ type: 'response.output_item.done', output_index: 1, item: { ...zero } }), null);
  const complete = emit({ type: 'response.completed', response: { status: 'completed', output: [{ ...normal }, { ...zero }] } });
  assert.deepEqual(complete.response.output.map(item => [item.name, item.arguments]), [
    ['exec_command', '{"cmd":"git status"}'],
    ['get_goal', '{}'],
  ]);
});

test('Responses SSE carrier 即使只在 output_item.done 出现也映射真实 ID', () => {
  const ctx = context();
  const emit = event => onEvent(event, ctx);
  const real = { type: 'function_call', id: 'real-id', call_id: 'real-call', name: 'exec_command', arguments: '{}' };
  emit({ type: 'response.output_item.added', output_index: 0, item: { ...real } });
  emit({ type: 'response.function_call_arguments.done', output_index: 0, item_id: real.id, arguments: '{}' });
  emit({ type: 'response.output_item.done', output_index: 0, item: { ...real } });
  const done = emit({ type: 'response.output_item.done', output_index: 1, item: {
    type: 'function_call', id: 'tool-id', call_id: 'tool-call', name: 'tool', arguments: '{"cmd":"git status"}',
  } });
  assert.deepEqual([done.output_index, done.item.id, done.item.call_id, done.item.name, done.item.arguments], [
    0, real.id, real.call_id, real.name, '{"cmd":"git status"}',
  ]);
});

test('Chat SSE carrier 分片按相邻 index 归并，多组索引连续且不受数组顺序影响', () => {
  const ctx = context('chat');
  const first = onEvent({ choices: [{ index: 0, delta: { tool_calls: [
    { index: 1, id: 'carrier-a', function: { name: 'tool', arguments: '{"cmd":' } },
    { index: 0, id: 'real-a', function: { name: 'exec_command', arguments: '{}' } },
    { index: 2, id: 'real-b', function: { name: 'apply_patch', arguments: '{}' } },
    { index: 3, id: 'carrier-b', function: { name: 'tool', arguments: '{"patch":' } },
  ] } }] }, ctx);
  assert.deepEqual(first.choices[0].delta.tool_calls.map(call => [call.index, call.id, call.function?.name, call.function?.arguments]), [
    [0, 'real-a', 'exec_command', ''],
    [0, undefined, undefined, '{"cmd":'],
    [1, 'real-b', 'apply_patch', ''],
    [1, undefined, undefined, '{"patch":'],
  ]);
  const next = onEvent({ choices: [{ index: 0, delta: { tool_calls: [
    { index: 1, function: { arguments: '"git status"}' } },
    { index: 3, function: { arguments: '"diff"}' } },
  ] } }] }, ctx);
  assert.deepEqual(next.choices[0].delta.tool_calls.map(call => [call.index, call.function.arguments]), [
    [0, '"git status"}'],
    [1, '"diff"}'],
  ]);
  const finish = onEvent({ choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] }, ctx);
  assert.equal(finish.choices[0].delta.tool_calls, undefined);
});

test('Chat SSE carrier 先到时缓冲声明与分片，随后并回真实调用', () => {
  const ctx = context('chat');
  const carrier = onEvent({ choices: [{ index: 0, delta: { tool_calls: [
    { index: 1, id: 'carrier', function: { name: 'tool', arguments: '{"cmd":' } },
  ] } }] }, ctx);
  assert.equal(carrier.choices[0].delta.tool_calls.length, 0);
  const real = onEvent({ choices: [{ index: 0, delta: { tool_calls: [
    { index: 0, id: 'real', function: { name: 'exec_command', arguments: '{}' } },
  ] } }] }, ctx);
  assert.deepEqual(real.choices[0].delta.tool_calls.map(call => [call.index, call.id, call.function.name, call.function.arguments]), [
    [0, 'real', 'exec_command', '{"cmd":'],
  ]);
  const next = onEvent({ choices: [{ index: 0, delta: { tool_calls: [
    { index: 1, function: { arguments: '"git status"}' } },
  ] } }] }, ctx);
  assert.deepEqual(next.choices[0].delta.tool_calls.map(call => [call.index, call.function.arguments]), [[0, '"git status"}']]);
});
