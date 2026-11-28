import test from 'node:test';
import assert from 'node:assert/strict';
import { decodeRequest } from '../lib/adapters.mjs';
import { finalBody, normalize } from '../lib/prefix.mjs';
import { loadConfig } from '../lib/config.mjs';
import { completion, frames, gateway, makeRequest } from './helpers.mjs';

const config = await loadConfig();
const shape = { type: 'object', properties: { title: { type: 'string' }, description: { type: 'string' } }, required: ['title', 'description'], additionalProperties: false };
const base = p => p === 'responses' ? { model: 'gemini-4-neon', input: '测试内容' } : p === 'gemini' ? { model: 'gemini-4-neon', contents: [{ role: 'user', parts: [{ text: '测试内容' }] }] } : { model: 'gemini-4-neon', messages: [{ role: 'user', content: '测试内容' }] };
const wire = (p, extra = {}, channel = config.channels[0]) => finalBody(normalize(decodeRequest({ ...base(p), ...extra }, p), config), channel, 'session', false);

test('四协议只在未指定输出预算时补默认值，显式大小都不覆盖', () => {
  for (const p of ['responses', 'chat', 'anthropic', 'gemini']) {
    assert.equal(wire(p).max_tokens, 65536);
    for (const n of [256, 32768, 100000]) {
      const extra = p === 'gemini' ? { generationConfig: { maxOutputTokens: n } } : { [p === 'responses' ? 'max_output_tokens' : p === 'chat' ? 'max_completion_tokens' : 'max_tokens']: n };
      assert.equal(wire(p, extra).max_tokens, n);
    }
    const channel = { ...config.channels[0] }; delete channel.defaultMaxOutputTokens;
    assert.equal(Object.hasOwn(wire(p, {}, channel), 'max_tokens'), false);
  }
  for (const n of [0, -1, 1.5, '8192', null]) {
    if (n === null) continue;
    assert.throws(() => wire('responses', { max_output_tokens: n }), /正整数/);
  }
});

test('Responses、Chat、Anthropic、Gemini 的明确推理档位完整映射', () => {
  for (const effort of ['low', 'medium', 'high', 'xhigh']) {
    assert.equal(wire('responses', { reasoning: { effort } }).reasoning_effort, effort);
    assert.equal(wire('chat', { reasoning_effort: effort }).reasoning_effort, effort);
    assert.equal(wire('anthropic', { thinking: { type: 'adaptive' }, output_config: { effort } }).reasoning_effort, effort);
    assert.equal(wire('gemini', { generationConfig: { thinkingConfig: { thinkingLevel: effort.toUpperCase(), includeThoughts: false } } }).reasoning_effort, effort);
  }
  assert.equal(wire('gemini', { generation_config: { thinking_config: { thinking_level: 'high' } } }).reasoning_effort, 'high');
  assert.equal(wire('gemini', { generationConfig: { thinkingConfig: { includeThoughts: true } } }).reasoning_effort, undefined);
  assert.equal(wire('anthropic', { thinking: { type: 'disabled' } }).reasoning_effort, 'none');
});

test('预算式推理映射不会发送 Gemini 4 不支持的预算字段，自动预算保持自动', () => {
  for (const [budget, effort] of [[0, 'low'], [1024, 'low'], [8192, 'medium'], [32768, 'high'], [-1, undefined]]) {
    const a = wire('anthropic', { thinking: { type: 'enabled', budget_tokens: budget } });
    const g = wire('gemini', { generationConfig: { thinkingConfig: { thinkingBudget: budget } } });
    assert.equal(a.reasoning_effort, effort); assert.equal(g.reasoning_effort, effort);
    assert.equal(g.extra_body, undefined);
  }
  const older = wire('gemini', { model: 'gemini-2.5-flash', generationConfig: { thinkingConfig: { thinkingBudget: 0 } } });
  assert.equal(older.extra_body.google.thinking_config.thinking_budget, 0);
});

test('标题等结构化输出约束在四协议中保留，普通正文不按关键词改写', () => {
  const cases = {
    responses: { input: '只写纯文本标题', text: { format: { type: 'json_schema', name: 'title_schema', strict: true, schema: shape } } },
    chat: { response_format: { type: 'json_schema', json_schema: { name: 'title_schema', strict: true, schema: shape } } },
    anthropic: { output_config: { format: { type: 'json_schema', schema: shape } } },
    gemini: { generationConfig: { responseMimeType: 'application/json', responseJsonSchema: shape } },
  };
  for (const [p, extra] of Object.entries(cases)) {
    const before = JSON.stringify(extra), out = wire(p, extra);
    assert.deepEqual(out.response_format.json_schema.schema, shape);
    assert.equal(out.response_format.type, 'json_schema');
    assert.equal(JSON.stringify(extra), before);
  }
  assert.equal(wire('responses', cases.responses).messages.at(-1).content, '只写纯文本标题');
  assert.deepEqual(wire('gemini', { generationConfig: { responseMimeType: 'application/json' } }).response_format, { type: 'json_object' });
  assert.equal(wire('responses', { text: { format: { type: 'text' } } }).response_format, undefined);
  const legacy = wire('gemini', { generationConfig: { responseMimeType: 'application/json', responseSchema: { type: 'OBJECT', properties: { title: { type: 'STRING', enum: ['UPPER_CASE'] } } } } });
  assert.equal(legacy.response_format.json_schema.schema.properties.title.type, 'string');
  assert.deepEqual(legacy.response_format.json_schema.schema.properties.title.enum, ['UPPER_CASE']);
});

for (const p of ['responses', 'chat', 'anthropic', 'gemini']) for (const stream of [false, true]) test(`${p} ${stream ? 'SSE' : 'JSON'} 保留预算耗尽状态及用量`, async () => {
  const data = completion({ prompt_tokens: 100, completion_tokens: 256 }, false); data.choices[0].finish_reason = 'length';
  const logs = [], g = await gateway(async () => Response.json(data), {}, e => logs.push(e));
  const body = { ...base(p), stream, _stream: stream };
  const res = await g.handle(makeRequest(p, body)), text = await res.text();
  const out = stream ? frames(text) : JSON.parse(text);
  if (p === 'responses') {
    const r = stream ? out.at(-1).response : out;
    if (stream) { assert.equal(out.at(-1).type, 'response.incomplete'); assert.equal(out[0].response.incomplete_details, null); }
    assert.equal(r.status, 'incomplete'); assert.equal(r.output[0].status, 'incomplete'); assert.equal(r.incomplete_details.reason, 'max_output_tokens'); assert.equal(r.usage.output_tokens, 256);
  } else if (p === 'chat') assert.equal(stream ? out.findLast(e => e.choices?.length).choices[0].finish_reason : out.choices[0].finish_reason, 'length');
  else if (p === 'anthropic') assert.equal(stream ? out.find(e => e.type === 'message_delta').delta.stop_reason : out.stop_reason, 'max_tokens');
  else assert.equal((stream ? out.at(-1) : out).candidates[0].finishReason, 'MAX_TOKENS');
  assert.equal(logs[0].finish_reason, 'length'); assert.equal(logs[0].upstream_max_tokens, 65536); assert.equal(logs[0].max_output_source, 'channel_default');
});

test('被截断的工具参数和只有思考的短响应保留 incomplete，不发工具或正文泄漏', async () => {
  for (const content of ['partial', '<think>unfinished', '']) {
    const data = completion({ prompt_tokens: 100, completion_tokens: 256 }, true);
    Object.assign(data.choices[0].message, { content, reasoning_content: '隐藏思考' });
    data.choices[0].message.tool_calls[0].function.arguments = '{'; data.choices[0].finish_reason = 'length';
    const logs = [], g = await gateway(async () => Response.json(data), {}, e => logs.push(e));
    const events = frames(await (await g.handle(makeRequest('responses', { ...base('responses'), stream: true }))).text());
    assert.equal(events.at(-1).type, 'response.incomplete');
    assert.equal(events.some(e => e.item?.type === 'function_call'), false);
    assert.equal(JSON.stringify(events).includes('隐藏思考'), false);
    assert.equal(logs[0].withheld_tool_calls, 1);
  }
});

test('标题请求真实转发并返回结构化结果，参数诊断不记录正文', async () => {
  const sent = [], logs = [], title = { title: '深海动画', description: '编写 HTML 动画' };
  const data = completion(undefined, false); data.choices[0].message.content = JSON.stringify(title);
  const g = await gateway(async (_url, init) => { sent.push(JSON.parse(init.body)); return Response.json(data); }, {}, x => logs.push(x));
  const request = makeRequest('responses', { ...base('responses'), stream: true, max_output_tokens: 256, reasoning: { effort: 'low' }, text: { format: { type: 'json_schema', name: 'title', schema: shape } } });
  request.headers.set('x-openai-subagent', 'thread_title');
  const events = frames(await (await g.handle(request)).text());
  assert.equal(sent.length, 1); assert.equal(sent[0].max_tokens, 256); assert.equal(sent[0].reasoning_effort, 'low');
  assert.deepEqual(JSON.parse(events.at(-1).response.output[0].content[0].text), title);
  assert.equal(logs[0].structured_output, 'json_schema'); assert.equal(logs[0].max_output_source, 'client');
  assert.equal(JSON.stringify(logs).includes('测试内容'), false);
});

test('明确 JSON 格式才去除完整围栏，拒绝无效或缺字段的伪成功', async () => {
  const answer = { title: '深海动画', description: '编写动画' };
  for (const [text, ok] of [[JSON.stringify(answer), true], ['```json\n'+JSON.stringify(answer)+'\n```', true], ['{"title":"缺少描述"}', false], ['解释\n'+JSON.stringify(answer), false]]) {
    const data=completion(undefined,false); data.choices[0].message.content=text;
    const g=await gateway(async()=>Response.json(data));
    const body={...base('responses'),stream:true,text:{format:{type:'json_schema',name:'title',schema:shape}}};
    const events=frames(await (await g.handle(makeRequest('responses',body))).text());
    if(ok) assert.deepEqual(JSON.parse(events.at(-1).response.output[0].content[0].text),answer);
    else {assert.equal(events.length,1); assert.equal(events[0].type,'error');assert.equal(events[0].code,'invalid_structured_output');}
  }
});

test('轨道 B 的 JSON 输出校验前不发送正文业务帧', async () => {
  const cfg=await loadConfig();cfg.channels[0].track='stream';cfg.channels[0].streamVerified=true;
  for(const [text,ok] of [['```json\n{"title":"动画","description":"制作网页"}\n```',true],['无效 JSON',false]]) {
    const payload=[{choices:[{index:0,delta:{content:text}}]},{choices:[{index:0,delta:{},finish_reason:'stop'}],usage:{prompt_tokens:100,completion_tokens:50}}].map(e=>'data: '+JSON.stringify(e)+'\n\n').join('');
    const g=await gateway(async()=>new Response(payload),cfg);
    const events=frames(await(await g.handle(makeRequest('responses',{...base('responses'),stream:true,text:{format:{type:'json_schema',schema:shape}}}))).text());
    assert.equal(events.at(-1).type,ok?'response.completed':'error');
    if(!ok)assert.equal(events.length,1);
    else assert.equal(JSON.parse(events.at(-1).response.output[0].content[0].text).title,'动画');
  }
});
