import test from 'node:test';
import assert from 'node:assert/strict';
import { StreamToolCollector } from '../lib/stream-tools.mjs';
import { validateCalls } from '../lib/prefix.mjs';
import { loadConfig } from '../lib/config.mjs';
import { gateway, frames } from './helpers.mjs';
import { sse, stable } from '../lib/util.mjs';

const schema = {type:'object',properties:{file_path:{type:'string'},content:{type:'string'}},required:['file_path','content'],additionalProperties:false};
const tools = [{name:'Write',parameters:schema},{name:'Bash',parameters:{type:'object',properties:{command:{type:'string'}},required:['command'],additionalProperties:false}}];
const raw = '{ "file_path" : "/tmp/合成.txt", "content" : "第一行\\n第二行 😀 ${literal} `literal`" }';
function pair(index=0, name='Write', args=raw) {
  return [
    {index,id:`id-${index}`,type:'function',function:{name,arguments:''}},
    {index,function:{arguments:'{}'}},
    {index:index+1,id:`id-${index+1}`,type:'function',function:{name:'tool',arguments:''}},
    {index:index+1,function:{arguments:args}},
  ];
}
function collect(ds=pair(), mode='casa', stop='tool_calls', declarations=tools) {
  const c=new StreamToolCollector(mode); for(const d of ds)c.push([d]);
  const r=c.finish(stop,declarations);validateCalls(r.calls,declarations);return r;
}
test('CASA 相邻空调用和参数调用按明确索引恢复，Write 原参数字节不变',()=>{
  const r=collect(); assert.deepEqual(r.calls.map(c=>[c.id,c.name,c.arguments]),[['id-0','Write',raw]]);
  assert.deepEqual(r.repairs,[{kind:'casa_adjacent_pair',tool_index:0,parameter_index:1,restored_calls:1}]);
  assert.deepEqual(collect(),r);
});
test('同名和异名并行逐对恢复，不互换、重排或改写 Bash 命令',()=>{
  const command='{ "command" : "printf \'a\\\\nb\' && cat <<\'EOF\'\\n$(literal) \\\"quote\\\"\\nEOF" }';
  const r=collect([...pair(),...pair(2,'Bash',command),...pair(4,'Write','{"content":"third","file_path":"/tmp/three"}')]);
  assert.deepEqual(r.calls.map(c=>c.name),['Write','Bash','Write']);
  assert.equal(r.calls[1].arguments,command);assert.equal(r.calls.length,3);
  assert.equal(new Set(r.calls.map(c=>c.id)).size,3);
});
test('参数可以任意分片，包括 Unicode、反斜杠和引号边界',()=>{
  for(let i=1;i<raw.length;i++){
    const ds=pair();ds.pop();ds.push({index:1,function:{arguments:raw.slice(0,i)}},{index:1,function:{arguments:raw.slice(i)}});
    assert.equal(collect(ds).calls[0].arguments,raw);
  }
});
test('非此固定格式的工具不能按 Schema 猜测合并',()=>{
  const variants=[
    ds=>{ds[2].function.name='other';},
    ds=>{ds[1].function.arguments='{"file_path":"/different"}';},
    ds=>{ds[0].function.name='missing';},
    ds=>{ds[2].index=3;ds[3].index=3;},
    ds=>{delete ds[0].index;},
    ds=>{delete ds[2].id;},
    ds=>{ds[2].id=ds[0].id;},
    ds=>{ds[3].function.arguments='{"file_path":"/tmp/missing-content"}';},
    ds=>{ds[3].function.arguments=raw.slice(0,-1);},
    ds=>{ds[3].function.arguments='[]';},
    ds=>{ds[0].extra_content={google:{thought_signature:'private'}};},
    ds=>{ds[2].extra_content={google:{thought_signature:'private'}};},
    ds=>{ds[0].type='unknown';},
    ds=>{ds[3].function.other='unrecognized';},
    ds=>{[ds[1],ds[2]]=[ds[2],ds[1]];},
  ];
  for(const mutate of variants){const ds=pair();mutate(ds);assert.throws(()=>collect(ds),e=>e.code==='invalid_tool_call');}
  for(const mode of ['strict','json_sequence'])assert.throws(()=>collect(pair(),mode),e=>e.code==='invalid_tool_call');
  assert.throws(()=>collect(pair(),'casa','stop'),e=>e.code==='invalid_tool_call');
  assert.throws(()=>collect(pair(),'casa','length'),e=>e.code==='invalid_tool_call');
  assert.throws(()=>collect(pair(),'casa','tool_calls',[...tools,{name:'tool',parameters:schema}]),e=>e.code==='invalid_tool_call');
});
test('空参数本来合法的工具不能折叠；即使占位 ID 被折叠也检测全局重复',()=>{
  const ds=pair();ds[0].function.name='ping';
  assert.throws(()=>collect(ds,'casa','tool_calls',[...tools,{name:'ping',parameters:{type:'object'}}]));
  const duplicate=[...pair(),...pair(2)];duplicate[2].id='id-2';assert.throws(()=>collect(duplicate),e=>e.toolDiagnostic.tool_issue==='duplicate_id');
});
test('第三个调用交错出现时不跨过去配对；完整字段错误仍拒绝',()=>{
  const ds=pair();ds.splice(1,0,{index:2,id:'extra',function:{name:'Bash',arguments:'{"command":"pwd"}'}});
  assert.throws(()=>collect(ds),e=>e.code==='invalid_tool_call');
  const extra=pair();extra[3].function.arguments='{"file_path":"/tmp/x","content":"x","unknown":true}';
  assert.throws(()=>collect(extra),e=>e.code==='invalid_tool_call');
});

function body(protocol,stream){
  const prompt='合成 Write 工具验证', common={model:'gemini-test',stream};
  if(protocol==='responses')return {...common,input:prompt,tools:tools.map(t=>({type:'function',...t}))};
  if(protocol==='chat')return {...common,messages:[{role:'user',content:prompt}],tools:tools.map(t=>({type:'function',function:t}))};
  if(protocol==='anthropic')return {...common,max_tokens:4096,messages:[{role:'user',content:prompt}],tools:tools.map(t=>({name:t.name,input_schema:t.parameters}))};
  return {contents:[{role:'user',parts:[{text:prompt}]}],tools:[{functionDeclarations:tools}]};
}
function request(protocol,stream,b){const path={responses:'/v1/responses',chat:'/v1/chat/completions',anthropic:'/v1/messages',gemini:`/v1beta/models/gemini-test:${stream?'streamGenerateContent':'generateContent'}`}[protocol];return new Request('http://offline'+path,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(b)});}
const wire = () => sse('',{choices:[{delta:{content:'先写入合成文件。'}}]})+pair().map(d=>sse('',{choices:[{delta:{tool_calls:[d]}}]})).join('')+sse('',{choices:[{delta:{},finish_reason:'tool_calls'}],usage:{prompt_tokens:10000,completion_tokens:100,prompt_tokens_details:{cached_tokens:8000}}});
for(const protocol of ['responses','chat','anthropic','gemini'])for(const stream of [false,true])test(`${protocol}/${stream?'SSE':'JSON'} 先正文后 Write 缺参配对恢复及结果回传`,async()=>{
  const cfg=await loadConfig(),logs=[],sent=[];
  const g=await gateway(async(_u,i)=>{sent.push(JSON.parse(i.body));return new Response(sent.length===1?wire():sse('',{choices:[{delta:{content:'写入已确认'},finish_reason:'stop'}],usage:{prompt_tokens:10100,completion_tokens:5,prompt_tokens_details:{cached_tokens:8000}}}));},cfg,l=>logs.push(l));
  const b=body(protocol,stream),r=await g.handle(request(protocol,stream,b)),rawResponse=await r.text();
  assert.equal(r.status,200);assert.equal(sent.length,1);let calls,text;
  const es=stream?frames(rawResponse):[JSON.parse(rawResponse)];assert.equal(es.some(e=>e.error||e.type==='error'),false);
  if(protocol==='responses'){
    const d=stream?es.find(e=>e.type==='response.completed').response:es[0];calls=d.output.filter(x=>x.type==='function_call').map(x=>({id:x.call_id,name:x.name,args:JSON.parse(x.arguments)}));text=d.output.filter(x=>x.type==='message').flatMap(x=>x.content).map(x=>x.text).join('');
    b.input=[{role:'user',content:b.input},...d.output,...calls.map(c=>({type:'function_call_output',call_id:c.id,output:'合成成功'}))];
  }else if(protocol==='chat'){
    const ds=es.flatMap(e=>e.choices??[]).map(c=>stream?c.delta:c.message);text=ds.map(d=>d.content??'').join('');const tc=ds.flatMap(d=>d.tool_calls??[]).map(({index,...c})=>c);calls=tc.map(c=>({id:c.id,name:c.function.name,args:JSON.parse(c.function.arguments)}));
    b.messages.push({role:'assistant',content:text,tool_calls:tc},...calls.map(c=>({role:'tool',tool_call_id:c.id,content:'合成成功'})));
  }else if(protocol==='anthropic'){
    const blocks=stream?es.filter(e=>e.type==='content_block_start').map(e=>e.content_block.type==='tool_use'?{...e.content_block,input:JSON.parse(es.filter(x=>x.index===e.index&&x.delta?.type==='input_json_delta').map(x=>x.delta.partial_json).join(''))}:{type:'text',text:es.filter(x=>x.index===e.index&&x.delta?.type==='text_delta').map(x=>x.delta.text).join('')}):es[0].content;
    calls=blocks.filter(x=>x.type==='tool_use').map(x=>({id:x.id,name:x.name,args:x.input}));text=blocks.filter(x=>x.type==='text').map(x=>x.text).join('');b.messages.push({role:'assistant',content:blocks},{role:'user',content:calls.map(c=>({type:'tool_result',tool_use_id:c.id,content:'合成成功'}))});
  }else{
    const parts=es.flatMap(e=>e.candidates??[]).flatMap(c=>c.content?.parts??[]);calls=parts.filter(p=>p.functionCall).map(p=>({id:p.functionCall.id,name:p.functionCall.name,args:p.functionCall.args}));text=parts.map(p=>p.text??'').join('');b.contents.push({role:'model',parts},{role:'user',parts:calls.map(c=>({functionResponse:{id:c.id,name:c.name,response:{result:'合成成功'}}}))});
  }
  assert.equal(text,'先写入合成文件。');assert.equal(calls.length,1);assert.equal(calls[0].id,'id-0');assert.equal(calls[0].name,'Write');assert.deepEqual(calls[0].args,JSON.parse(raw));
  const next=await g.handle(request(protocol,stream,b));const out=await next.text();assert.equal(next.status,200);assert.ok(out.includes('写入已确认'));assert.equal(sent.length,2);
  const history=sent[1].messages.find(m=>m.tool_calls?.length);assert.equal(history.tool_calls.length,1);assert.equal(stable(JSON.parse(history.tool_calls[0].function.arguments)),stable(JSON.parse(raw)));
  assert.equal(logs[0].action,'restore_casa_tool_encoding');assert.equal(logs[0].business_frame_emitted,stream);
  assert.equal(logs.find(l=>l.cache_status).cached_tokens,8000);assert.equal(logs.filter(l=>l.event==='tool_call_rejected').length,0);
  for(const privateText of ['合成.txt','第一行','test-secret','Write'])assert.equal(JSON.stringify(logs).includes(privateText),false);
});
test('正常正文在工具到达前实时输出，恢复不需要第二次请求',async()=>{
  let release;const gate=new Promise(r=>release=r),cfg=await loadConfig();let count=0;
  const g=await gateway(async()=>{count++;return new Response(new ReadableStream({async start(c){c.enqueue(Buffer.from(sse('',{choices:[{delta:{content:'即时正文'}}]})));await gate;c.enqueue(Buffer.from(wire().replace(sse('',{choices:[{delta:{content:'先写入合成文件。'}}]}),'')));c.close();}}));},cfg);
  const res=await g.handle(request('responses',true,body('responses',true))),reader=res.body.getReader();let raw='';
  try{while(!raw.includes('即时正文')){const p=await reader.read();assert.equal(p.done,false);raw+=Buffer.from(p.value).toString();}assert.equal(raw.includes('function_call'),false);release();for(;;){const p=await reader.read();if(p.done)break;raw+=Buffer.from(p.value).toString();}assert.equal(frames(raw).at(-1).type,'response.completed');assert.equal(count,1);}finally{release();await reader.cancel();}
});
