import test from 'node:test';
import assert from 'node:assert/strict';
import { compileSchema, normalizeSchema } from '../lib/schema.mjs';
import { completion, frames, gateway, makeRequest, requestBody } from './helpers.mjs';
import { checkStructured, instructFormat } from '../lib/structured.mjs';

const modern = 'https://json-schema.org/draft/2020-12/schema';
const shape = { $schema: modern, type: 'object', properties: { payload: { $ref: '#/$defs/text' } }, $defs: { text: { type: 'string' } }, required: ['payload'], unevaluatedProperties: false };

for (const dialect of ['http://json-schema.org/draft-06/schema#', 'http://json-schema.org/draft-07/schema#', 'https://json-schema.org/draft-07/schema', 'https://json-schema.org/draft/2019-09/schema', modern]) test(`${dialect} 按声明版本校验必填和字段类型`, () => {
  const schema = { $schema: dialect, type: 'object', properties: { payload: { type: 'string' } }, required: ['payload'], additionalProperties: false };
  const validate = compileSchema(schema);
  assert.equal(validate({ payload: 'hello' }), true);
  for (const args of [{}, { payload: 123 }, { payload: 'hello', other: true }]) assert.equal(validate(args), false);
});

test('混合草案保留 tuple、prefixItems、dependentRequired 和 unevaluatedProperties 的各自语义', () => {
  const old = compileSchema({ type: 'array', items: [{ type: 'string' }, { type: 'number' }], additionalItems: false });
  const current = compileSchema({ $schema: modern, type: 'array', prefixItems: [{ type: 'string' }, { type: 'number' }], items: false });
  for (const validate of [old, current]) {
    assert.equal(validate(['a', 1]), true); assert.equal(validate(['a', 'wrong']), false); assert.equal(validate(['a', 1, 2]), false);
  }
  const v = compileSchema({ $schema: modern, type: 'object', allOf: [{ properties: { a: { type: 'string' }, b: { type: 'number' } } }], dependentRequired: { a: ['b'] }, unevaluatedProperties: false });
  assert.equal(v({ a: 'x', b: 1 }), true);
  assert.equal(v({ a: 'x' }), false); assert.equal(v({ a: 'x', b: 1, c: 2 }), false);
});

test('不同工具和不同请求复用 $id 不产生冲突或复用错误验证器', () => {
  const first = { $schema: modern, $id: 'https://example.invalid/input', type: 'object', $defs: { arg: { type: 'string' } }, properties: { x: { $ref: '#/$defs/arg' } }, required: ['x'] };
  const second = { ...first, $defs: { arg: { type: 'number' } } };
  const a = compileSchema(first), b = compileSchema(second);
  assert.equal(a({ x: 'ok' }), true); assert.equal(a({ x: 1 }), false);
  assert.equal(b({ x: 1 }), true); assert.equal(b({ x: 'wrong' }), false);
  assert.equal(compileSchema(structuredClone(first)), a);
});

test('Gemini 类型转换只遍历 Schema 位置，属性名和业务示例保持原值', () => {
  const data = { type: 'BusinessType', nested: { type: 'DoNotChange' } };
  const schema = { type: 'OBJECT', properties: { type: { type: ['STRING', 'NULL'] }, const: { type: 'STRING' }, payload: { type: 'OBJECT', const: data, default: data, examples: [data], enum: [data] } }, 'x-extension': data };
  const out = normalizeSchema(schema);
  assert.deepEqual(out.properties.type.type, ['string', 'null']); assert.equal(out.properties.const.type, 'string');
  assert.deepEqual(out.properties.payload.const, data); assert.deepEqual(out.properties.payload.enum, [data]);
  assert.deepEqual(out['x-extension'], data); assert.equal(schema.type, 'OBJECT');
  assert.deepEqual(normalizeSchema(out), out);
});

test('不关闭 Schema 校验；无效草案、远程引用和异步校验明确报错且不暴露定义内容', () => {
  for (const schema of [null, [], { type: 'wrong-secret' }, { $schema: 'https://private.invalid/schema' }, { $ref: 'https://private.invalid/ref' }, { $async: true, type: 'object' }]) {
    assert.throws(() => compileSchema(schema), e => {
      assert.equal(e.status, 400); assert.equal(JSON.stringify(e).includes('private.invalid'), false); assert.equal(e.message.includes('wrong-secret'), false);
      return !!e.schemaDiagnostic;
    });
  }
  assert.equal(compileSchema(false)({}), false); assert.equal(compileSchema(true)({}), true);
});

for (const protocol of ['responses', 'chat', 'anthropic', 'gemini']) for (const stream of [false, true]) test(`${protocol} ${stream ? 'SSE' : 'JSON'} 可执行 2020-12 工具且拦截非法参数`, async () => {
  const body = { ...requestBody(protocol, stream), _stream: stream };
  if (protocol === 'responses') body.tools[0].parameters = shape;
  else if (protocol === 'chat') body.tools[0].function.parameters = shape;
  else if (protocol === 'anthropic') body.tools[0].input_schema = shape;
  else body.tools[0].functionDeclarations[0] = { name: 'echo', parametersJsonSchema: shape };
  for (const ok of [true, false]) {
    const data = completion(); if (!ok) data.choices[0].message.tool_calls[0].function.arguments = '{"payload":"hello","extra":true}';
    const g = await gateway(async (_url, init) => {
      assert.deepEqual(JSON.parse(init.body).tools[0].function.parameters, shape);
      return Response.json(data);
    });
    const res = await g.handle(makeRequest(protocol, body)), text = await res.text(), out = stream ? frames(text) : JSON.parse(text);
    if (ok) {
      assert.equal(res.status, 200);
      const result = stream ? out : [out];
      assert.equal(result.some(x => x.error || x.type === 'error'), false);
      assert.match(text, /echo/);
      if (protocol === 'anthropic') {
        assert.equal(stream ? out.at(-2).delta.stop_reason : out.stop_reason, 'tool_use');
        assert.equal(stream ? out.at(-2).usage.input_tokens : out.usage.input_tokens, 1000);
      }
    } else {
      assert.equal(stream ? out.at(-1).error?.code ?? out.at(-1).code ?? out.at(-1).error?.type : out.error?.code ?? out.error?.type, protocol === 'gemini' ? 502 : protocol === 'anthropic' ? 'api_error' : 'invalid_tool_call');
      assert.equal(stream && out.some(x => x.type === 'content_block_start' && x.content_block?.type === 'tool_use'), false);
    }
  }
});

test('结构化标题也使用正确草案，格式约束和工具约束一致', () => {
  const format = { type: 'json_schema', json_schema: { name: 'title', schema: { ...shape, properties: { title: { type: 'string' } }, required: ['title'] } } };
  assert.doesNotThrow(() => instructFormat({ messages: [], response_format: format }));
  assert.equal(checkStructured('{"title":"标题"}', format), '{"title":"标题"}');
  assert.throws(() => checkStructured('{"title":"标题","extra":1}', format), /不符合/);
});

test('校验错误的脱敏日志包含草案与工具哈希，不记录正文和 Schema 业务内容', async () => {
  for (const stream of [false, true]) {
    const logs = [], g = await gateway(() => { throw Error('不应调用上游'); }, {}, e => logs.push(e));
    const body = { ...requestBody('anthropic', stream), messages: [{ role: 'user', content: '私密正文' }], tools: [{ name: '私密工具', input_schema: { type: '私密类型' } }] };
    await (await g.handle(makeRequest('anthropic', body))).text();
    assert.equal(logs.length, 1); assert.equal(logs[0].schema_dialect, 'draft-07'); assert.equal(logs[0].schema_issue, 'invalid_definition');
    assert.equal(logs[0].tool_name_hash.length, 64); assert.equal(JSON.stringify(logs).includes('私密'), false);
  }
});
