// 直接调用插件入口与 fetch 闭包，不注册、不安装、不修改任何 MagPie 配置。
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import assert from 'node:assert/strict';
import plugin from '../plugin.mjs';
import { requestBody, makeRequest, frames } from '../test/helpers.mjs';

const dir = process.env.CASA_REPORT_DIR ?? `${homedir()}/Documents/Mac配置资料/2026-11-28-MagPie工具调用兼容`;
const native = process.env.CASA_SMOKE_GATEWAY === '1';
let loader;
if (native) {
  const root = `${process.env.XDG_CONFIG_HOME ?? `${homedir()}/.config`}/magpie`;
  const settings = JSON.parse(await readFile(`${root}/settings.json`, 'utf8'));
  const gw = JSON.parse(await readFile(`${root}/gateway.json`, 'utf8'));
  const origin = gw.addr.startsWith('http') ? gw.addr : `http://${gw.addr}`;
  if (!['127.0.0.1', 'localhost'].includes(new URL(origin).hostname)) throw new Error('宿主验收只连接本机已有 MagPie');
  loader = { fetch: async (url, init) => {
    const requestURL = new URL(url); requestURL.host = new URL(origin).host;
    if (requestURL.pathname.includes('/models/')) requestURL.pathname = requestURL.pathname.replace('/models/', '/models/casa/');
    const headers = new Headers(init.headers); headers.set('authorization', `Bearer ${settings.lanKey}`); headers.set('user-agent', 'casa-gemini-audit/0.2.0');
    const body = JSON.parse(init.body); if (body.model) body.model = `casa/${body.model}`;
    return fetch(requestURL, { ...init, headers, body: JSON.stringify(body) });
  } };
} else {
  const hooks = await plugin({}, { legacyProvider: true, runtimeDir: `${dir}/独立验收运行数据` });
  const cfg = {}; await hooks.config(cfg); loader = await hooks.auth.loader();
}
const models = process.env.CASA_SMOKE_MODELS?.split(',') ?? ['gemini-4-carbon', 'gemini-4-hydrogen', 'gemini-4-neon'];
if (models.some(m => !m.startsWith('gemini-'))) throw new Error('真实验收只允许 Gemini 系列');
const results = [];
function measured(events, protocol) {
  if (protocol === 'responses') return events.find(e => e.type === 'response.completed')?.response.usage;
  if (protocol === 'gemini') return events.findLast(e => e.usageMetadata)?.usageMetadata;
  return events.findLast(e => e.usage)?.usage;
}
function streamedText(events, protocol) {
  return events.map(e => {
    if (protocol === 'responses') return e.type === 'response.output_text.delta' ? e.delta : '';
    if (protocol === 'anthropic') return e.delta?.type === 'text_delta' ? e.delta.text : '';
    if (protocol === 'gemini') return (e.candidates?.[0]?.content?.parts ?? []).filter(p => !p.thought).map(p => p.text ?? '').join('');
    return e.choices?.[0]?.delta?.content ?? '';
  }).join('');
}
await Promise.all(models.map(async model => {
  for (const protocol of ['responses', 'chat', 'anthropic', 'gemini']) {
    const started = Date.now();
    try {
      const body = requestBody(protocol, true); body.model = model; body._stream = true;
      // 真实请求只用短诊断前缀，不把客户对话、目录或文件内容发给厂商。
      if (body.instructions) body.instructions = '你正在参加工具协议诊断。';
      if (body.system) body.system = '你正在参加工具协议诊断。';
      if (body.systemInstruction) body.systemInstruction.parts = [{ text: '你正在参加工具协议诊断。' }];
      if (body.messages?.[0]?.role === 'system') body.messages[0].content = '你正在参加工具协议诊断。';
      const instruction = '请调用 echo 工具一次，payload 严格填写 magpie-test-20261128。收到工具结果后，请只回复 工具回传成功。';
      if (body.input) body.input = [{ role: 'user', content: instruction }];
      if (body.messages) body.messages.at(-1).content = instruction;
      if (body.contents) body.contents[0].parts = [{ text: instruction }];
      const req = makeRequest(protocol, body);
      const url = protocol === 'gemini' ? req.url.replace('gemini-test:', `${model}:`) : req.url;
      const first = await loader.fetch(url, { method: 'POST', headers: req.headers, body: JSON.stringify(body), signal: AbortSignal.timeout(240_000) });
      assert.equal(first.status, 200);
      const text = await first.text(), events = frames(text);
      assert.equal(events.some(e => e.type === 'error' || e.error), false, JSON.stringify(events.at(-1)));
      let c, next = structuredClone(body);
      if (protocol === 'responses') {
        const completed = events.find(e => e.type === 'response.completed').response;
        c = completed.output.find(i => i.type === 'function_call');
        next.input.push(...completed.output, { type: 'function_call_output', call_id: c.call_id, output: '工具回传成功' });
      } else if (protocol === 'chat') {
        const chunks = events.flatMap(e => e.choices ?? []).flatMap(e => e.delta?.tool_calls ?? []);
        const call = { id: '', type: 'function', function: { name: '', arguments: '' } };
        for (const chunk of chunks.filter(t => (t.index ?? 0) === 0)) {
          if (chunk.id) call.id = chunk.id;
          call.function.name += chunk.function?.name ?? '';
          call.function.arguments += chunk.function?.arguments ?? '';
        }
        c = { name: call.function.name, arguments: call.function.arguments };
        next.messages.push({ role: 'assistant', content: null, tool_calls: [call] }, { role: 'tool', tool_call_id: call.id, content: '工具回传成功' });
      } else if (protocol === 'anthropic') {
        const use = events.find(e => e.content_block?.type === 'tool_use');
        const delta = events.find(e => e.index === use.index && e.delta?.type === 'input_json_delta');
        c = { name: use.content_block.name, arguments: delta.delta.partial_json };
        next.messages.push({ role: 'assistant', content: [{ ...use.content_block, input: JSON.parse(c.arguments) }] }, { role: 'user', content: [{ type: 'tool_result', tool_use_id: use.content_block.id, content: '工具回传成功' }] });
      } else {
        const call = events.flatMap(e => e.candidates ?? []).flatMap(c => c.content?.parts ?? []).find(p => p.functionCall)?.functionCall;
        c = { name: call.name, arguments: JSON.stringify(call.args) };
        next.contents.push({ role: 'model', parts: [{ functionCall: call }] }, { role: 'user', parts: [{ functionResponse: { id: call.id, name: call.name, response: { result: '工具回传成功' } } }] });
      }
      assert.equal(c.name, 'echo'); assert.equal(JSON.parse(c.arguments).payload, 'magpie-test-20261128');
      const second = await loader.fetch(url, { method: 'POST', headers: req.headers, body: JSON.stringify(next), signal: AbortSignal.timeout(240_000) });
      const secondText = await second.text();
      const secondEvents = frames(secondText);
      assert.equal(second.status, 200); assert.equal(secondEvents.some(e => e.type === 'error' || e.error), false);
      // 真流式会将中文句子拆进多个 data 帧，必须拼接正文后核对。
      assert.ok(streamedText(secondEvents, protocol).includes('工具回传成功'));
      const entry = { 模型: model, 协议: protocol, 结果: '通过', 工具名: c.name, 完整参数: JSON.parse(c.arguments), 工具回传: '通过', 毫秒: Date.now() - started, 首轮用量: measured(events, protocol), 续轮用量: measured(frames(secondText), protocol), 说明: native ? '本机 MagPie 原 CASA 路由真实验收' : '插件闭包真实上游验收' };
      results.push(entry); console.log(JSON.stringify(entry));
    } catch (error) { const entry = { 模型: model, 协议: protocol, 结果: '失败', 错误: error.message, 毫秒: Date.now() - started }; results.push(entry); console.log(JSON.stringify(entry)); }
  }
}));
await mkdir(dir, { recursive: true });
await writeFile(`${dir}/全协议真实工具验收.json`, JSON.stringify({ 日期: new Date().toISOString(), 宿主验收: native, 明细: results }, null, 2));
if (results.some(r => r.结果 !== '通过')) process.exitCode = 1;
