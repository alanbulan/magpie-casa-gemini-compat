// 真实请求验收：合成工具的双轮闭环，不执行命令、不读取业务文件、不修改路由。
// 默认调用候选引擎；报告只保存字段名、签名长度与哈希，不保存签名原值或密钥。
import { mkdir, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
import { Gateway } from '../lib/engine.mjs';
import { loadConfig, makeCredentialResolver } from '../lib/config.mjs';
import { hash, readSSE } from '../lib/util.mjs';

const root = process.env.CASA_REPORT_DIR ?? `${homedir()}/Documents/Mac配置资料/Gemini签名验收/${new Date().toISOString().replaceAll(':', '-')}`;
const model = process.env.CASA_AUDIT_MODEL ?? 'gemini-4-carbon';
const protocols = process.env.CASA_PROTOCOLS?.split(',') ?? ['anthropic', 'responses', 'chat', 'gemini'];
if (!/^gemini-[\w.-]+$/.test(model) || protocols.some(p => !['anthropic','responses','chat','gemini'].includes(p))) throw Error('模型或协议无效');
await mkdir(root, { recursive: true, mode: 0o700 });
const config = await loadConfig(); config.channels[0].timeoutMs = 180000;
const schema = { type: 'object', properties: { payload: { type: 'string' } }, required: ['payload'], additionalProperties: false };
const fn = { name: 'echo', description: '合成协议测试，将 payload 原样返回。', parameters: schema };
const summary = [];
const redact = value => Array.isArray(value) ? value.map(redact) : value && typeof value === 'object' ? Object.fromEntries(Object.entries(value).map(([k,v]) => [k, /^(thoughtSignature|thought_signature|continuationToken|continuation_token)$/.test(k) ? { 长度: String(v).length, 哈希: hash(String(v)) } : redact(v)])) : value;

for (const protocol of protocols) {
  const session = randomUUID(), logs = [], upstream = [], observers = [];
  const g = await new Gateway({ config: structuredClone(config), credentialResolver: makeCredentialResolver(), logger: e => logs.push(e), fetchImpl: async (url, init) => {
    const start = Date.now(), body = JSON.parse(init.body);
    const row = { 请求: redact(body), 首帧毫秒: null, 首正文毫秒: null, 事件: [] }; upstream.push(row);
    const response = await fetch(url, init); row.HTTP = response.status;
    if (response.ok) {
      const copy = response.clone();
      observers.push((async () => {
        try {
          if (!body.stream) row.响应 = redact(await copy.json());
          else for await (const frame of readSSE(copy, init.signal)) {
            row.首帧毫秒 ??= Date.now() - start;
            if (frame.choices?.some(c => typeof c.delta?.content === 'string' && c.delta.content)) row.首正文毫秒 ??= Date.now() - start;
            row.事件.push(redact(frame));
          }
        } catch (error) { row.观察错误 = error.name; }
        finally { row.总毫秒 = Date.now() - start; }
      })());
    }
    return response;
  } }).init();
  const prompt = `工具协议验收 ${session}。${process.env.CASA_AUDIT_PREAMBLE === '0' ? '直接调用工具，不输出工具前说明。' : '先说“正在执行协议验证。”，随后调用工具。'}调用 echo，payload 必须是 AUDIT_METADATA_OK。收到工具结果后只回复 AUDIT_METADATA_OK。`;
  const common = { model, stream: true };
  let body;
  if (protocol === 'anthropic') body = { ...common, max_tokens:4096, output_config:{effort:'low'}, messages:[{role:'user',content:prompt}], tools:[{name:fn.name,description:fn.description,input_schema:schema}] };
  else if (protocol === 'responses') body = { ...common, max_output_tokens:4096, reasoning:{effort:'low'}, input:[{role:'user',content:prompt}], tools:[{type:'function',...fn}] };
  else if (protocol === 'chat') body = { ...common, max_tokens:4096, reasoning_effort:'low', messages:[{role:'user',content:prompt}], tools:[{type:'function',function:fn}] };
  else body = { contents:[{role:'user',parts:[{text:prompt}]}], tools:[{functionDeclarations:[fn]}], generationConfig:{maxOutputTokens:4096,thinkingConfig:{thinkingLevel:'low'}} };
  const path = { anthropic:'/v1/messages', responses:'/v1/responses', chat:'/v1/chat/completions', gemini:`/v1beta/models/${model}:streamGenerateContent` }[protocol];
  const row = { 协议:protocol, 模型:model, 结果:'未完成', 上游:upstream, 诊断:logs };
  const ask = async body => {
    const response = await g.handle(new Request(`http://offline${path}`, {method:'POST',headers:{'content-type':'application/json','x-session-id':session},body:JSON.stringify(body),signal:AbortSignal.timeout(210000)}));
    assert.equal(response.status, 200);
    const events=[]; for await(const e of readSSE(response)) events.push(e);
    assert.equal(events.some(e=>e.error||e.type==='error'),false, JSON.stringify(events.find(e=>e.error||e.type==='error')));
    const done=events.some(e=>protocol==='anthropic'?e.type==='message_stop':protocol==='responses'?e.type==='response.completed':protocol==='chat'?e.choices?.[0]?.finish_reason:e.candidates?.[0]?.finishReason);
    assert.ok(done,'缺少成功完成事件');return events;
  };
  try {
    const first = await ask(body); row.首轮事件 = redact(first);
    let calls=[];
    if(protocol==='responses') {
      const out=first.find(e=>e.type==='response.completed').response.output;
      calls=out.filter(c=>c.type==='function_call').map(c=>({id:c.call_id,name:c.name,args:JSON.parse(c.arguments)}));
      body.input.push(...out,...calls.map(c=>({type:'function_call_output',call_id:c.id,output:'AUDIT_METADATA_OK'})));body.tool_choice='none';
    } else if(protocol==='anthropic') {
      const blocks=[];
      for(const e of first.filter(e=>e.type==='content_block_start')) {
        if(e.content_block.type==='text') blocks.push({type:'text',text:first.filter(d=>d.index===e.index&&d.delta?.type==='text_delta').map(d=>d.delta.text).join('')});
        if(e.content_block.type==='tool_use') {const b={...e.content_block,input:JSON.parse(first.filter(d=>d.index===e.index&&d.delta?.type==='input_json_delta').map(d=>d.delta.partial_json).join(''))};blocks.push(b);calls.push({id:b.id,name:b.name,args:b.input});}
      }
      body.messages.push({role:'assistant',content:blocks},{role:'user',content:calls.map(c=>({type:'tool_result',tool_use_id:c.id,content:'AUDIT_METADATA_OK'}))});body.tool_choice={type:'none'};
    } else if(protocol==='chat') {
      const deltas=first.flatMap(e=>e.choices??[]).map(c=>c.delta);
      const tools=deltas.flatMap(d=>d.tool_calls??[]).map(({index,...c})=>c);
      calls=tools.map(c=>({id:c.id,name:c.function.name,args:JSON.parse(c.function.arguments)}));
      body.messages.push({role:'assistant',content:deltas.map(d=>d.content??'').join(''),tool_calls:tools},...calls.map(c=>({role:'tool',tool_call_id:c.id,content:'AUDIT_METADATA_OK'})));body.tool_choice='none';
    } else {
      const parts=first.flatMap(e=>e.candidates??[]).flatMap(c=>c.content?.parts??[]);
      calls=parts.filter(p=>p.functionCall).map(p=>({id:p.functionCall.id,name:p.functionCall.name,args:p.functionCall.args}));
      body.contents.push({role:'model',parts},{role:'user',parts:calls.map(c=>({functionResponse:{id:c.id,name:c.name,response:{result:'AUDIT_METADATA_OK'}}}))});body.toolConfig={functionCallingConfig:{mode:'NONE'}};
    }
    assert.equal(calls.length,1,'应有一个完整工具');assert.equal(calls[0].name,'echo');assert.equal(calls[0].args.payload,'AUDIT_METADATA_OK');
    const second=await ask(body); row.第二轮事件=redact(second);
    const text=second.map(e=>protocol==='anthropic'?e.delta?.text??'':protocol==='responses'?e.type==='response.output_text.delta'?e.delta:'':protocol==='chat'?e.choices?.[0]?.delta?.content??'':e.candidates?.[0]?.content?.parts?.filter(p=>!p.thought).map(p=>p.text??'').join('')??'').join('');
    assert.ok(text.includes('AUDIT_METADATA_OK'),'缺少回传答案');row.结果='通过';
  } catch(error) {row.结果='失败';row.错误=error.message;}
  await Promise.allSettled(observers);
  summary.push(row);
  await writeFile(`${root}/验收.json`,JSON.stringify(summary,null,2),{mode:0o600});
  console.log(JSON.stringify({协议:protocol,结果:row.结果,错误:row.错误,请求数:upstream.length,工具签名数:logs.filter(e=>e.cache_status).map(e=>e.google_tool_signature_count),文本签名数:logs.filter(e=>e.cache_status).map(e=>e.google_text_signature_count),毫秒:upstream.map(r=>r.总毫秒)}));
}
if(summary.some(r=>r.结果!=='通过'))process.exitCode=1;
