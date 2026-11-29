// 四协议、Write/同名并行/异名工具的真实双轮验收；只发合成资料，不执行工具。
// 只有用户授权后运行：会向配置的 CASA Gemini 通道发送付费请求。
import {mkdir,writeFile} from 'node:fs/promises';
import {homedir} from 'node:os';
import {randomUUID} from 'node:crypto';
import assert from 'node:assert/strict';
import {Gateway} from '../lib/engine.mjs';
import {loadConfig,makeCredentialResolver} from '../lib/config.mjs';
import {readSSE,stable,hash} from '../lib/util.mjs';

const protocols=(process.env.CASA_PROTOCOLS??'responses,chat,anthropic,gemini').split(',');
const models=(process.env.CASA_STREAM_MODELS??'gemini-4-carbon').split(',');
const samples=Number(process.env.CASA_SAMPLES??2),concurrency=Number(process.env.CASA_CONCURRENCY??2);
if(protocols.some(p=>!['responses','chat','anthropic','gemini'].includes(p))||models.some(m=>!/^gemini-[\w.-]+$/.test(m)))throw Error('模型或协议无效');
if(!Number.isInteger(samples)||samples<1||samples>10||!Number.isInteger(concurrency)||concurrency<1||concurrency>4)throw Error('样本数限 1～10，并发限 1～4');
const root=process.env.CASA_REPORT_DIR??`${homedir()}/Documents/Mac配置资料/CASA流式工具验收/${new Date().toISOString().replaceAll(':','-')}`;
await mkdir(root,{recursive:true,mode:0o700});
const config=await loadConfig();config.channels[0].timeoutMs=120000;
const schema={type:'object',properties:{file_path:{type:'string'},content:{type:'string'}},required:['file_path','content'],additionalProperties:false};
const write={name:'Write',description:'写入合成文件；此次只验证协议，不执行。',parameters:schema};
const bash={name:'Bash',description:'运行合成命令；此次只验证协议，不执行。',parameters:{type:'object',properties:{command:{type:'string'}},required:['command'],additionalProperties:false}};
const content='第一行\n第二行 😀\nconst literal = "${value}";';
const largeContent=Array.from({length:80},(_,i)=>`第 ${i} 行 const data = { quote: '\"', literal: '\\n', emoji: '😀', text: '\u4f60\u597d' };`).join('\n');
const cases=[
 {name:'Write缺参',tools:[write],expected:[{name:'Write',args:{file_path:'/tmp/casa-audit-a.txt',content}}]},
 {name:'同名并行',tools:[write],expected:['a','b','c'].map(x=>({name:'Write',args:{file_path:`/tmp/casa-audit-${x}.txt`,content:`合成 ${x}`}}))},
 {name:'异名并行',tools:[write,bash],expected:[{name:'Write',args:{file_path:'/tmp/casa-audit-a.txt',content}},{name:'Bash',args:{command:"printf '%s\\n' 'SYNTHETIC_ONLY'"}}]},
 {name:'长Write',tools:[write],expected:[{name:'Write',args:{file_path:'/tmp/casa-audit-large.txt',content:largeContent}}],maxTokens:8192},
].filter(c=>process.env.CASA_CASES?process.env.CASA_CASES.split(',').includes(c.name):c.name!=='长Write');
if(!cases.length)throw Error('场景为空');
const jobs=models.flatMap(model=>protocols.flatMap(protocol=>cases.flatMap(c=>Array.from({length:samples},(_,sample)=>({model,protocol,c,sample:sample+1})))));
const rows=[];
function makeBody(protocol,model,prompt,tools){
 const common={model,stream:true};
 if(protocol==='responses')return {...common,max_output_tokens:4096,reasoning:{effort:'low'},input:[{role:'user',content:prompt}],tools:tools.map(t=>({type:'function',...t})),parallel_tool_calls:true};
 if(protocol==='chat')return {...common,max_tokens:4096,reasoning_effort:'low',messages:[{role:'user',content:prompt}],tools:tools.map(t=>({type:'function',function:t})),parallel_tool_calls:true};
 if(protocol==='anthropic')return {...common,max_tokens:4096,output_config:{effort:'low'},messages:[{role:'user',content:prompt}],tools:tools.map(t=>({name:t.name,description:t.description,input_schema:t.parameters}))};
 return {generationConfig:{maxOutputTokens:4096,thinkingConfig:{thinkingLevel:'low'}},contents:[{role:'user',parts:[{text:prompt}]}],tools:[{functionDeclarations:tools}]};
}
function unpack(protocol,es,b){
 const errors=es.filter(e=>e.error||e.type==='error');assert.equal(errors.length,0,'入口返回协议错误');
 let calls=[],text='',usage;
 if(protocol==='responses'){
  const d=es.find(e=>e.type==='response.completed')?.response;assert.ok(d,'缺少 response.completed');usage=d.usage;
  calls=d.output.filter(x=>x.type==='function_call').map(x=>({id:x.call_id,name:x.name,args:JSON.parse(x.arguments)}));text=d.output.filter(x=>x.type==='message').flatMap(x=>x.content).map(x=>x.text).join('');
  b.input.push(...d.output,...calls.map(c=>({type:'function_call_output',call_id:c.id,output:'合成成功'})));b.tool_choice='none';
 }else if(protocol==='chat'){
  assert.ok(es.some(e=>e.choices?.[0]?.finish_reason),'缺少 Chat 完成');usage=es.findLast(e=>e.usage)?.usage;
  const ds=es.flatMap(e=>e.choices??[]).map(c=>c.delta);text=ds.map(d=>d.content??'').join('');const tc=ds.flatMap(d=>d.tool_calls??[]).map(({index,...c})=>c);
  calls=tc.map(c=>({id:c.id,name:c.function.name,args:JSON.parse(c.function.arguments)}));b.messages.push({role:'assistant',content:text,tool_calls:tc},...calls.map(c=>({role:'tool',tool_call_id:c.id,content:'合成成功'})));b.tool_choice='none';
 }else if(protocol==='anthropic'){
  assert.ok(es.some(e=>e.type==='message_stop'),'缺少 message_stop');usage=Object.assign({},...es.flatMap(e=>[e.message?.usage??{},e.usage??{}]));
  const blocks=es.filter(e=>e.type==='content_block_start').map(e=>e.content_block.type==='tool_use'?{...e.content_block,input:JSON.parse(es.filter(x=>x.index===e.index&&x.delta?.type==='input_json_delta').map(x=>x.delta.partial_json).join(''))}:{type:'text',text:es.filter(x=>x.index===e.index&&x.delta?.type==='text_delta').map(x=>x.delta.text).join('')});
  calls=blocks.filter(x=>x.type==='tool_use').map(x=>({id:x.id,name:x.name,args:x.input}));text=blocks.filter(x=>x.type==='text').map(x=>x.text).join('');b.messages.push({role:'assistant',content:blocks},{role:'user',content:calls.map(c=>({type:'tool_result',tool_use_id:c.id,content:'合成成功'}))});b.tool_choice={type:'none'};
 }else{
  assert.ok(es.some(e=>e.candidates?.[0]?.finishReason),'缺少 Gemini 完成');usage=es.findLast(e=>e.usageMetadata)?.usageMetadata;
  const parts=es.flatMap(e=>e.candidates??[]).flatMap(c=>c.content?.parts??[]);calls=parts.filter(p=>p.functionCall).map(p=>({id:p.functionCall.id,name:p.functionCall.name,args:p.functionCall.args}));text=parts.filter(p=>!p.thought).map(p=>p.text??'').join('');
  b.contents.push({role:'model',parts},{role:'user',parts:calls.map(c=>({functionResponse:{id:c.id,name:c.name,response:{result:'合成成功'}}}))});b.toolConfig={functionCallingConfig:{mode:'NONE'}};
 }
 return {calls,text,usage};
}
async function run({model,protocol,c,sample}){
 const nonce=randomUUID(),logs=[],upstream=[],observers=[];
 const row={模型:model,协议:protocol,场景:c.name,样本:sample,结果:'未完成',上游:upstream,诊断:logs};rows.push(row);
 const g=await new Gateway({config:structuredClone(config),credentialResolver:makeCredentialResolver(),logger:l=>logs.push(l),fetchImpl:async(url,init)=>{
  const b=JSON.parse(init.body),r={流式:b.stream,请求哈希:hash(init.body)};upstream.push(r);const res=await fetch(url,init);r.HTTP=res.status;
  if(res.ok){const copy=res.clone();observers.push((async()=>{try{
   if(b.stream){for await(const e of readSSE(copy,init.signal)){if(e.usage)r.用量=e.usage;for(const x of e.choices??[]){if(x.finish_reason)r.结束原因=x.finish_reason;for(const t of x.delta?.tool_calls??[]){r.工具片段??=[];r.工具片段.push({index:t.index,id:t.id,name:t.function?.name,arguments:t.function?.arguments,签名长度:String(t.extra_content?.google?.thought_signature??'').length});}}}}
   else{const d=await copy.json();r.用量=d.usage;r.结束原因=d.choices?.[0]?.finish_reason;}
  }catch(e){r.观察错误=e.name;}})());}return res;
 }}).init();
 const prompt=`协议验收 ${nonce}。先说“正在执行协议验证。”，然后同一轮调用以下工具，严格保留每个参数值：${JSON.stringify(c.expected)}。收到全部工具结果后只回复 CASA_STREAM_OK。`;
 const body=makeBody(protocol,model,prompt,c.tools);
 if(c.maxTokens){if(protocol==='responses')body.max_output_tokens=c.maxTokens;else if(protocol==='gemini')body.generationConfig.maxOutputTokens=c.maxTokens;else body.max_tokens=c.maxTokens;}
 const path={responses:'/v1/responses',chat:'/v1/chat/completions',anthropic:'/v1/messages',gemini:`/v1beta/models/${model}:streamGenerateContent`}[protocol];
 async function ask(round){
  const start=Date.now(),es=[],n=upstream.length;const timing={轮次:round};row.轮次??=[];row.轮次.push(timing);
  const res=await g.handle(new Request('http://offline'+path,{method:'POST',headers:{'content-type':'application/json','x-session-id':nonce},body:JSON.stringify(body),signal:AbortSignal.timeout(250000)}));assert.equal(res.status,200);
  for await(const e of readSSE(res)){timing.首业务帧毫秒??=Date.now()-start;es.push(e);}
  timing.总毫秒=Date.now()-start;timing.请求数=upstream.length-n;
  const parsed=unpack(protocol,es,body);timing.正文=parsed.text;timing.用量=parsed.usage;timing.工具数=parsed.calls.length;
  return parsed;
 }
 try{
  const first=await ask(1);assert.equal(first.calls.length,c.expected.length,'调用数量错误');assert.equal(new Set(first.calls.map(x=>x.id)).size,c.expected.length);
  assert.deepEqual(first.calls.map(({name,args})=>stable({name,args})).sort(),c.expected.map(stable).sort(),'工具参数未原样保持');
  assert.ok(first.text.includes('正在执行协议验证。'),'没有覆盖先正文后工具');assert.equal(row.轮次[0].请求数,1,'首轮不应依靠额外重试');
  const second=await ask(2);assert.equal(second.calls.length,0);assert.equal(second.text.trim(),'CASA_STREAM_OK');
  row.结果='通过';
 }catch(e){row.结果='失败';row.错误=e.message;}
 await Promise.allSettled(observers);
 await writeFile(`${root}/${model}-${protocol}-${c.name}-${sample}.json`,JSON.stringify(row,null,2),{mode:0o600});
 console.log(JSON.stringify({模型:model,协议:protocol,场景:c.name,样本:sample,结果:row.结果,错误:row.错误,上游次数:upstream.length,恢复:logs.filter(l=>l.event==='tool_stream_normalized').flatMap(l=>l.repairs)}));
}
let cursor=0;await Promise.all(Array.from({length:concurrency},async()=>{while(cursor<jobs.length)await run(jobs[cursor++]);}));
await writeFile(root+'/汇总.json',JSON.stringify({时间:new Date().toISOString(),请求数:rows.reduce((n,r)=>n+r.上游.length,0),通过:rows.filter(r=>r.结果==='通过').length,总数:rows.length,明细:rows.map(({诊断,上游,...r})=>({...r,上游请求数:上游.length,恢复:诊断.filter(l=>l.event==='tool_stream_normalized').flatMap(l=>l.repairs)}))},null,2),{mode:0o600});
if(rows.some(r=>r.结果!=='通过'))process.exitCode=1;
