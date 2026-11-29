// 真实同名工具复测：只发送合成资料和合成工具结果，不执行工具，不改变 MagPie 配置。
// 默认独立候选引擎；CASA_PARALLEL_GATEWAY=1 时经过已经运行的本机 MagPie。
import { mkdir, writeFile, readFile, stat, open } from 'node:fs/promises';
import { homedir } from 'node:os';
import { randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
import { Gateway } from '../lib/engine.mjs';
import { loadConfig, makeCredentialResolver } from '../lib/config.mjs';
import { readSSE, hash } from '../lib/util.mjs';
import { decodeRequest } from '../lib/adapters.mjs';
import { normalize, fingerprint } from '../lib/prefix.mjs';
const root = process.env.CASA_REPORT_DIR ?? `${homedir()}/Documents/Mac配置资料/CASA同名工具流式复测/${new Date().toISOString().replaceAll(':', '-')}`;
const throughMagpie = process.env.CASA_PARALLEL_GATEWAY === '1';
const configDir = `${process.env.XDG_CONFIG_HOME ?? `${homedir()}/.config`}/magpie`;
let host;
if (throughMagpie) {
  const settings = JSON.parse(await readFile(`${configDir}/settings.json`, 'utf8'));
  const gw = JSON.parse(await readFile(`${configDir}/gateway.json`, 'utf8'));
  const origin = new URL(gw.addr.startsWith('http') ? gw.addr : `http://${gw.addr}`);
  if (!['127.0.0.1', 'localhost'].includes(origin.hostname)) throw Error('只连接已有本机 MagPie');
  host = { origin, key: settings.lanKey };
}
const models = process.env.CASA_STREAM_MODELS?.split(',') ?? ['gemini-4-carbon'];
const protocols = process.env.CASA_PROTOCOLS?.split(',') ?? ['anthropic', 'responses', 'chat', 'gemini'];
if (models.some(m => !/^gemini-[\w.-]+$/.test(m))) throw Error('仅允许 Gemini 模型');
if (protocols.some(p => !['anthropic', 'responses', 'chat', 'gemini'].includes(p))) throw Error('入口协议无效');
async function newDiagnostics(offset, keys) {
  const f = await open(`${configDir}/plugin-work/casa-gemini-compat/diagnostics.jsonl`, 'r');
  try {
    const size = Math.max(0, (await f.stat()).size - offset), b = Buffer.alloc(size);
    await f.read(b, 0, size, offset);
    return b.toString().split('\n').flatMap(l => { try { return [JSON.parse(l)]; } catch { return []; } }).filter(e => keys.includes(e.session_fingerprint));
  } finally { await f.close(); }
}
await mkdir(root, { recursive: true, mode: 0o700 });
const config = await loadConfig();
config.channels[0].track = 'stream';
config.channels[0].streamVerified = true;
config.channels[0].timeoutMs = 90000;
const schema = { type: 'object', properties: { file_path: { type: 'string' } }, required: ['file_path'], additionalProperties: false };
const prompt = '仅进行工具协议测试。请在同一轮并行调用 Read 三次，分别读取 /tmp/audit-a.json、/tmp/audit-b.json、/tmp/audit-c.json。每次只提供一个 file_path。先在正文输出一句“正在检查三个测试文件。”，然后调用工具。收到三次工具结果后，只回复 PARALLEL_OK。';
const func = { name: 'Read', description: '读取合成测试文件；本实验不实际执行。', parameters: schema };
const summary = [];
for (const model of models) {
  let session;
  const rows = [];
  const logs = [];
  const upstream = [];
  const observers = [];
  const g = await new Gateway({ config: structuredClone(config), credentialResolver: makeCredentialResolver(), logger: x => logs.push(x), fetchImpl: async (url, init) => {
    const start = Date.now();
    const body = JSON.parse(init.body);
    const row = { 请求哈希: hash(init.body), 流式: body.stream, 推理档位: body.reasoning_effort, 工具片段: [] };
    upstream.push(row);
    const res = await fetch(url, init);
    row.HTTP状态 = res.status;
    if (!res.ok) return res;
    const copy = res.clone();
    observers.push((async () => {
      try {
        if (!body.stream) { const data = await copy.json(); row.结束原因 = data.choices?.[0]?.finish_reason; row.工具 = data.choices?.[0]?.message?.tool_calls; row.用量 = data.usage; return; }
        for await (const e of readSSE(copy, init.signal)) {
          if (e.usage) row.用量 = e.usage;
          const c = e.choices?.[0];
          if (c?.finish_reason) row.结束原因 = c.finish_reason;
          for (const t of c?.delta?.tool_calls ?? []) row.工具片段.push({ 毫秒: Date.now()-start, index:t.index, id:t.id, name:t.function?.name, arguments:t.function?.arguments });
        }
      } catch (e) { row.错误 = e.name; }
      finally { row.毫秒 = Date.now()-start; }
    })());
    return res;
  } }).init();
  function body(protocol) {
    const casePrompt = `${prompt}\n测试编号：${session}`;
    const common = { model, stream: true };
    if (protocol === 'responses') return { ...common, input: [{ role: 'user', content: casePrompt }], tools: [{ type:'function', ...func }], tool_choice: 'auto', parallel_tool_calls: true, max_output_tokens: 2048, reasoning: { effort: 'high' } };
    if (protocol === 'anthropic') return { ...common, max_tokens:2048, output_config:{effort:'high'}, thinking:{type:'adaptive'}, tools:[{name:func.name,description:func.description,input_schema:schema}],tool_choice:{type:'auto'},messages:[{role:'user',content:casePrompt}] };
    if (protocol === 'gemini') return { contents:[{role:'user',parts:[{text:casePrompt}]}],tools:[{functionDeclarations:[func]}],toolConfig:{functionCallingConfig:{mode:'AUTO'}},generationConfig:{maxOutputTokens:2048,thinkingConfig:{thinkingLevel:'high'}} };
    return { ...common, messages:[{role:'user',content:casePrompt}],tools:[{type:'function',function:func}],tool_choice:'auto',parallel_tool_calls:true,max_tokens:2048,reasoning_effort:'high'};
  }
  async function ask(protocol, b) {
    const path = { responses:'/v1/responses',anthropic:'/v1/messages',chat:'/v1/chat/completions',gemini:`/v1beta/models/${model}:streamGenerateContent?alt=sse` }[protocol];
    const start = Date.now(), first = upstream.length, diag = logs.length;
    const headers = { 'content-type': 'application/json', 'x-session-id': session, 'x-magpie-session': session };
    let res, offset, keys;
    if (throughMagpie) {
      offset = await stat(`${configDir}/plugin-work/casa-gemini-compat/diagnostics.jsonl`).then(s => s.size).catch(() => 0);
      // 新宿主不再向本地桥传会话头；合成正文带唯一编号，允许按对应隐式指纹匹配。
      const preview = normalize(decodeRequest(b, protocol, new Headers(), 'http://127.0.0.1' + path), config);
      keys = [hash([hash([config.sourceProvider, 'magpie-local', session]), model, ['explicit', session]]), fingerprint(preview, hash([config.sourceProvider, 'magpie-local', ''])).key];
      const payload = structuredClone(b); if (payload.model) payload.model = `casa/${model}`;
      res = await fetch(new URL(path.replace('/models/', '/models/casa/'), host.origin), { method: 'POST', headers: { ...headers, authorization: `Bearer ${host.key}` }, body: JSON.stringify(payload), signal: AbortSignal.timeout(185000) });
    } else res = await g.handle(new Request('http://127.0.0.1'+path,{method:'POST',headers,body:JSON.stringify(b),signal:AbortSignal.timeout(185000)}));
    const events = [];
    for await (const event of readSSE(res)) events.push(event);
    await Promise.all(observers);
    const diagnostics = throughMagpie ? await newDiagnostics(offset, keys) : logs.slice(diag);
    const sent = throughMagpie ? diagnostics.filter(e => e.finish_reason).flatMap(e => e.trace.filter(t => t.status !== undefined).map(t => ({ 流式: t.track === 'stream', HTTP状态: t.status }))) : upstream.slice(first);
    return { events, status:res.status, ms:Date.now()-start, upstream:sent, logs:diagnostics };
  }
  for (const protocol of protocols) {
    session = `casa-parallel-${randomUUID()}`;
    const b = body(protocol), row = { 模型:model, 协议:protocol, 档位:'high', 上游轨道:'stream', 路径:throughMagpie?'本机 MagPie':'独立候选引擎' };
    try {
      const r = await ask(protocol,b);
      row.HTTP状态 = r.status; row.毫秒 = r.ms; row.事件 = r.events; row.上游 = r.upstream; row.诊断 = r.logs;
      assert.equal(r.status,200,'首轮 HTTP 失败');
      const errors = r.events.filter(e=>e.type==='error'||e.error);
      row.协议错误 = errors;
      assert.equal(errors.length,0,'流式错误');
      let calls=[]; const next = structuredClone(b);
      if (protocol==='responses') {
        const completed = r.events.find(e=>e.type==='response.completed')?.response;
        assert.ok(completed,'缺少完成事件');
        calls=completed.output.filter(c=>c.type==='function_call').map(c=>({id:c.call_id,name:c.name,args:JSON.parse(c.arguments)}));
        next.input.push(...completed.output,...calls.map(c=>({type:'function_call_output',call_id:c.id,output:'合成读取成功'})));
        next.tool_choice='none';
      } else if(protocol==='anthropic') {
        assert.ok(r.events.some(e=>e.type==='message_stop'),'缺少完成事件');
        calls=r.events.filter(e=>e.content_block?.type==='tool_use').map(e=>({id:e.content_block.id,name:e.content_block.name,args:JSON.parse(r.events.filter(d=>d.index===e.index&&d.delta?.type==='input_json_delta').map(d=>d.delta.partial_json).join(''))}));
        next.messages.push({role:'assistant',content:calls.map(c=>({type:'tool_use',id:c.id,name:c.name,input:c.args}))},{role:'user',content:calls.map(c=>({type:'tool_result',tool_use_id:c.id,content:'合成读取成功'}))});
        next.tool_choice={type:'none'};
      } else if(protocol==='chat') {
        assert.ok(r.events.some(e=>e.choices?.[0]?.finish_reason),'缺少完成事件');
        const found=new Map();
        for(const e of r.events)for(const c of e.choices?.[0]?.delta?.tool_calls??[]){ const v=found.get(c.index)??{id:c.id,name:'',args:''};v.name+=c.function?.name??'';v.args+=c.function?.arguments??'';found.set(c.index,v); }
        calls=[...found.values()].map(c=>({...c,args:JSON.parse(c.args)}));
        next.messages.push({role:'assistant',content:null,tool_calls:calls.map(c=>({id:c.id,type:'function',function:{name:c.name,arguments:JSON.stringify(c.args)}}))},...calls.map(c=>({role:'tool',tool_call_id:c.id,content:'合成读取成功'})));
        next.tool_choice='none';
      } else {
        assert.ok(r.events.some(e=>e.candidates?.[0]?.finishReason),'缺少完成事件');
        calls=r.events.flatMap(e=>e.candidates?.[0]?.content?.parts??[]).filter(p=>p.functionCall).map(p=>({id:p.functionCall.id,name:p.functionCall.name,args:p.functionCall.args}));
        next.contents.push({role:'model',parts:calls.map(c=>({functionCall:{id:c.id,name:c.name,args:c.args}}))},{role:'user',parts:calls.map(c=>({functionResponse:{id:c.id,name:c.name,response:{result:'合成读取成功'}}}))});
        next.toolConfig.functionCallingConfig.mode='NONE';
      }
      row.客户端工具 = calls;
      assert.equal(calls.length,3,'需要三个独立调用');assert.equal(new Set(calls.map(c=>c.id)).size,3,'调用ID应不同');
      assert.ok(calls.every(c=>c.name==='Read'),'名称错误');
      assert.deepEqual(calls.map(c=>c.args.file_path).sort(),['a','b','c'].map(n=>`/tmp/audit-${n}.json`));
      const second=await ask(protocol,next);row.回传={HTTP状态:second.status,上游:second.upstream,诊断:second.logs};
      assert.equal(second.status,200,'回传 HTTP 失败');
      assert.equal(second.events.some(e=>e.type==='error'||e.error),false,'回传错误');
      assert.ok(second.events.some(e => protocol === 'responses' ? e.type === 'response.completed' : protocol === 'anthropic' ? e.type === 'message_stop' : protocol === 'chat' ? e.choices?.[0]?.finish_reason : e.candidates?.[0]?.finishReason),'缺少回传完成事件');
      const text=second.events.map(e=>protocol==='responses'?e.type==='response.output_text.delta'?e.delta:'':protocol==='anthropic'?e.delta?.text??'':protocol==='chat'?e.choices?.[0]?.delta?.content??'':e.candidates?.[0]?.content?.parts?.map(p=>p.text??'').join('')??'').join('');
      assert.ok(text.includes('PARALLEL_OK'),'缺少回传答案');
      const textIndex = r.events.findIndex(e => e.type === 'response.output_text.delta' || e.delta?.type === 'text_delta' || e.choices?.[0]?.delta?.content || e.candidates?.[0]?.content?.parts?.some(p => p.text));
      const toolIndex = r.events.findIndex(e => e.type === 'response.output_item.added' && e.item?.type === 'function_call' || e.content_block?.type === 'tool_use' || e.choices?.[0]?.delta?.tool_calls?.length || e.candidates?.[0]?.content?.parts?.some(p => p.functionCall));
      row.正文先于工具 = textIndex >= 0 && textIndex < toolIndex;
      assert.ok(row.正文先于工具, '必须复现先正文再同名工具场景');
      assert.equal(r.upstream.length,1,'应一次流式请求恢复，不能借同步重试；宿主模式需匹配本次会话诊断');
      assert.ok(r.upstream[0].流式,'需真流式');
      row.结果='通过';
    } catch(e) {
      row.结果='失败';row.错误=e.message;
    }
    rows.push(row);summary.push(row);
    await writeFile(`${root}/${model}.json`,JSON.stringify(rows,null,2),{mode:0o600});
    console.log(JSON.stringify({模型:model,协议:protocol,结果:row.结果,错误:row.错误,上游次数:row.上游?.length,工具数:row.客户端工具?.length,正文先于工具:row.正文先于工具,恢复:row.诊断?.filter(l=>l.event==='tool_stream_normalized').map(l=>l.repairs),重试:row.诊断?.filter(l=>l.event==='tool_call_rejected').map(l=>({问题:l.tool_issue,动作:l.action}))}));
  }
}
await writeFile(`${root}/汇总.json`,JSON.stringify(summary,null,2),{mode:0o600});

if (summary.some(row => row.结果 !== '通过')) process.exitCode = 1;
