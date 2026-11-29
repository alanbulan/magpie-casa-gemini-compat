// 只使用合成内容，比较原站协议与已运行 MagPie 的同名并行工具编码。
// 不执行工具，不修改配置，不安装或启动插件。
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { makeCredentialResolver, sourceProvider } from '../lib/config.mjs';
import { readSSE } from '../lib/util.mjs';

const model = process.env.CASA_AUDIT_MODEL ?? 'gemini-4-neon';
if (!/^gemini-[\w.-]+$/.test(model)) throw Error('仅允许 Gemini');
const dir = process.env.CASA_REPORT_DIR ?? `${homedir()}/Documents/Mac配置资料/2026-11-29-MagPie原生链路验收/并行工具`;
await mkdir(dir, { recursive: true, mode: 0o700 });
const provider = await sourceProvider('casa');
const credential = await makeCredentialResolver()({ id: '原生协议验收', sourceProvider: 'casa', keyName: 'gemini' }, model, '同名并行工具');
const settings = JSON.parse(await readFile(`${homedir()}/.config/magpie/settings.json`, 'utf8'));
const gateway = JSON.parse(await readFile(`${homedir()}/.config/magpie/gateway.json`, 'utf8'));
const origin = gateway.addr.startsWith('http') ? gateway.addr : `http://${gateway.addr}`;
if (!['127.0.0.1', 'localhost'].includes(new URL(origin).hostname)) throw Error('仅访问本机网关');
const prompt = '这是工具编码测试，请在同一轮并行调用 Read 三次，分别读取 /tmp/audit-a.json、/tmp/audit-b.json、/tmp/audit-c.json。不要合并参数，不要输出解释。';
const schema = { type: 'object', properties: { file_path: { type: 'string' } }, required: ['file_path'] };
const tool = { name: 'Read', description: '读取一个合成测试文件', parameters: schema };
const chat = stream => ({ model, stream, max_tokens: 2048, reasoning_effort: 'low', messages: [{ role: 'user', content: prompt }], tools: [{ type: 'function', function: tool }], tool_choice: 'required', parallel_tool_calls: true, ...(stream ? { stream_options: { include_usage: true } } : {}) });
const anthropic = { model: `casa/${model}`, stream: true, max_tokens: 2048, tools: [{ name: tool.name, description: tool.description, input_schema: schema }], tool_choice: { type: 'any' }, messages: [{ role: 'user', content: prompt }] };
const gemini = { contents: [{ role: 'user', parts: [{ text: prompt }] }], tools: [{ functionDeclarations: [tool] }], toolConfig: { functionCallingConfig: { mode: 'ANY' } }, generationConfig: { maxOutputTokens: 2048, thinkingConfig: { thinkingLevel: 'low' } } };
const cases = [
  { name: 'CASA Chat 整包', protocol: 'chat', url: `${credential.baseURL}/chat/completions`, body: chat(false) },
  { name: 'CASA Chat 流式', protocol: 'chat', url: `${credential.baseURL}/chat/completions`, body: chat(true) },
  { name: 'CASA Gemini 流式', protocol: 'gemini', url: `${provider.gemini}/models/${model}:streamGenerateContent?alt=sse`, body: gemini },
  { name: 'MagPie Messages 流式', protocol: 'anthropic', local: true, url: `${origin}/v1/messages`, body: anthropic },
];
const selected = process.env.CASA_NATIVE_CASE;
const selectedCases = cases.filter(c => !selected || c.name.includes(selected));
if (!selectedCases.length) throw Error('没有匹配的实验场景');
const results = await Promise.allSettled(selectedCases.map(async c => {
  const start = Date.now(), row = { 场景: c.name, 模型: model, 工具片段: [] };
  try {
    const headers = { 'content-type': 'application/json', 'user-agent': 'codex_cli_rs/0.0.0', 'anthropic-version': '2023-06-01', authorization: `Bearer ${c.local ? settings.lanKey : credential.key}` };
    if (c.protocol === 'gemini') headers['x-goog-api-key'] = credential.key;
    const res = await fetch(c.url, { method: 'POST', headers, body: JSON.stringify(c.body), signal: AbortSignal.timeout(90000) });
    row.HTTP状态 = res.status;
    if (!res.ok) { await res.body.cancel(); throw Error(`HTTP ${res.status}`); }
    const calls = new Map(); let finished = false;
    if (c.protocol === 'chat' && !c.body.stream) {
      const data = await res.json(); row.用量 = data.usage; finished = data.choices?.[0]?.finish_reason === 'tool_calls';
      (data.choices?.[0]?.message?.tool_calls ?? []).forEach((t, i) => calls.set(i, { id: t.id, name: t.function?.name, args: t.function?.arguments }));
    } else for await (const e of readSSE(res)) {
      if (e.error) throw Error('协议返回错误');
      if (c.protocol === 'chat') {
        if (e.choices?.[0]?.finish_reason === 'tool_calls') finished = true;
        if (e.usage) row.用量 = e.usage;
        for (const t of e.choices?.[0]?.delta?.tool_calls ?? []) {
          row.工具片段.push({ index: t.index, id: t.id, name: t.function?.name, arguments: t.function?.arguments });
          const k = t.index ?? 0, call = calls.get(k) ?? { args: '' };
          if (t.id) call.id = t.id; if (t.function?.name) call.name = t.function.name;
          call.args += t.function?.arguments ?? ''; calls.set(k, call);
        }
      } else if (c.protocol === 'anthropic') {
        if (e.type === 'message_stop') finished = true;
        if (e.type === 'content_block_start' && e.content_block.type === 'tool_use') calls.set(e.index, { id: e.content_block.id, name: e.content_block.name, args: '' });
        if (e.delta?.type === 'input_json_delta') { const call = calls.get(e.index); if (call) call.args += e.delta.partial_json; }
      } else {
        if (e.candidates?.[0]?.finishReason === 'STOP') finished = true;
        if (e.usageMetadata) row.用量 = e.usageMetadata;
        for (const p of e.candidates?.[0]?.content?.parts ?? []) if (p.functionCall) calls.set(calls.size, { name: p.functionCall.name, args: JSON.stringify(p.functionCall.args) });
      }
    }
    row.调用 = [...calls.values()].map(c => { let args; try { args = JSON.parse(c.args); } catch {} return { ...c, JSON有效: !!args, 参数: args }; });
    row.收到结束事件 = finished;
    row.通过 = finished && row.调用.length === 3 && row.调用.every(c => c.name === 'Read' && c.JSON有效) && ['a','b','c'].every(n => row.调用.some(c => c.参数?.file_path === `/tmp/audit-${n}.json`));
  } catch (e) { row.错误 = e.name === 'TimeoutError' ? '超时' : e.message; row.通过 = false; }
  row.毫秒 = Date.now() - start;
  await writeFile(`${dir}/${c.name}-${model}.json`, JSON.stringify(row, null, 2), { mode: 0o600 });
  console.log(JSON.stringify(row)); return row;
}));
if (results.some(r => r.status === 'rejected' || !r.value.通过)) process.exitCode = 1;
