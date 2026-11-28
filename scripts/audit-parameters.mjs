// 只连接已运行的本机 MagPie；使用合成任务，不创建/改名真实会话，不安装或启动程序。
import { readFile, mkdir, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import assert from 'node:assert/strict';
import { frames } from '../test/helpers.mjs';

const root = `${process.env.XDG_CONFIG_HOME ?? `${homedir()}/.config`}/magpie`;
const settings = JSON.parse(await readFile(`${root}/settings.json`, 'utf8'));
const gateway = JSON.parse(await readFile(`${root}/gateway.json`, 'utf8'));
const origin = gateway.addr.startsWith('http') ? gateway.addr : `http://${gateway.addr}`;
if (!['127.0.0.1', 'localhost'].includes(new URL(origin).hostname)) throw new Error('验收只允许连接本机 MagPie');
const model = process.env.CASA_AUDIT_MODEL ?? 'gemini-4-neon';
if (!model.startsWith('gemini-')) throw new Error('只允许 Gemini 模型');
const dir = process.env.CASA_REPORT_DIR ?? `${homedir()}/Documents/Mac配置资料/2026-11-28-MagPie工具调用兼容/输出与推理标题复测`;
await mkdir(dir, { recursive: true });
const schema = { type: 'object', properties: { title: { type: 'string', maxLength: 30 }, description: { type: 'string' } }, required: ['title', 'description'], additionalProperties: false };
const prompt = '请为“制作深海动画网页”总结一个中文短标题和一句描述。按指定 JSON Schema 输出，不附加解释。';
const cases = [
  { name: 'Responses标题', protocol: 'responses', path: '/v1/responses', effort: 'low', body: { model: `casa/${model}`, stream: true, max_output_tokens: 1024, reasoning: { effort: 'low' }, input: prompt, text: { format: { type: 'json_schema', name: 'title_schema', strict: true, schema } } }, headers: { 'x-openai-subagent': 'thread_title' } },
  { name: 'Chat标题', protocol: 'chat', path: '/v1/chat/completions', effort: 'medium', body: { model: `casa/${model}`, stream: true, max_completion_tokens: 1024, reasoning_effort: 'medium', messages: [{ role: 'user', content: prompt }], response_format: { type: 'json_schema', json_schema: { name: 'title_schema', strict: true, schema } } } },
  { name: 'Anthropic标题', protocol: 'anthropic', path: '/v1/messages', effort: 'high', body: { model: `casa/${model}`, stream: true, max_tokens: 1024, thinking: { type: 'adaptive' }, output_config: { effort: 'high', format: { type: 'json_schema', schema } }, messages: [{ role: 'user', content: prompt }] } },
  { name: 'Gemini标题', protocol: 'gemini', path: `/v1beta/models/casa/${model}:streamGenerateContent?alt=sse`, effort: 'high', body: { contents: [{ role: 'user', parts: [{ text: prompt }] }], generationConfig: { maxOutputTokens: 1024, thinkingConfig: { thinkingLevel: 'high' }, responseMimeType: 'application/json', responseJsonSchema: schema } } },
];
if (process.env.CASA_LONG_OUTPUT === '1') cases.push({ name: '默认预算长输出', protocol: 'responses', path: '/v1/responses', body: { model: `casa/${model}`, stream: true, input: '这是输出长度诊断。请连续输出 1200 行纯文本，不省略，不写解释。每行格式是四位递增编号加上一句完全相同的英文，如 0001 The quick brown fox jumps over the lazy dog near the quiet river. 从0001一直写到1200，最后单独一行写END_OF_1200。必须完整逐行写出。' } });
const results = [];
const selected = process.env.CASA_AUDIT_CASES?.split(',');
for (const c of cases.filter(c => !selected || selected.includes(c.name))) {
  const start = Date.now(); let observed;
  try {
    const response = await fetch(new URL(c.path, origin), { method: 'POST', headers: { authorization: `Bearer ${settings.lanKey}`, 'content-type': 'application/json', 'user-agent': 'casa-gemini-parameters-audit/0.2.4', ...c.headers }, body: JSON.stringify(c.body), signal: AbortSignal.timeout(620000) });
    const raw = await response.text(), events = frames(raw);
    assert.equal(response.status, 200); assert.equal(events.some(e => e.type === 'error' || e.error), false);
    let text, usage, stop;
    if (c.protocol === 'responses') {
      const end = events.findLast(e => ['response.completed', 'response.incomplete', 'response.failed'].includes(e.type));
      assert.equal(end?.type, 'response.completed');
      text = end.response.output.filter(x => x.type === 'message').flatMap(x => x.content ?? []).map(x => x.text ?? '').join(''); usage = end.response.usage; stop = end.type;
    } else if (c.protocol === 'chat') {
      text = events.flatMap(e => e.choices ?? []).map(c => c.delta?.content ?? '').join(''); usage = events.findLast(e => e.usage)?.usage; stop = events.flatMap(e => e.choices ?? []).findLast(c => c.finish_reason)?.finish_reason;
    } else if (c.protocol === 'anthropic') {
      text = events.filter(e => e.delta?.type === 'text_delta').map(e => e.delta.text).join(''); usage = events.findLast(e => e.usage)?.usage; stop = events.find(e => e.type === 'message_delta')?.delta?.stop_reason;
    } else {
      text = events.flatMap(e => e.candidates ?? []).flatMap(c => c.content?.parts ?? []).filter(p => !p.thought).map(p => p.text ?? '').join(''); usage = events.findLast(e => e.usageMetadata)?.usageMetadata; stop = events.flatMap(e => e.candidates ?? []).findLast(c => c.finishReason)?.finishReason;
    }
    observed = { 结束状态: stop, 用量: usage, 输出字符: text.length, 行数: text.split('\n').length };
    let answer;
    if (c.name === '默认预算长输出') { assert.ok(usage.output_tokens > 8192); assert.ok(text.includes('END_OF_1200')); answer = { 行数: text.split('\n').length, 完整尾标: true }; }
    else { answer = JSON.parse(text); assert.equal(typeof answer.title, 'string'); assert.ok(answer.title.length > 0 && answer.title.length <= 30); assert.equal(typeof answer.description, 'string'); }
    const row = { 用例: c.name, 模型: model, 结果: '通过', 请求强度: c.effort, 结束状态: stop, 回答: answer, 用量: usage, 毫秒: Date.now() - start }; results.push(row); console.log(JSON.stringify(row));
  } catch (e) { const row = { 用例: c.name, 结果: '失败', 错误: e.message, ...observed, 毫秒: Date.now() - start }; results.push(row); console.log(JSON.stringify(row)); }
  await writeFile(`${dir}/宿主参数验收.json`, JSON.stringify({ 时间: new Date().toISOString(), 结果: results }, null, 2));
}
if (results.some(r => r.结果 === '失败')) process.exitCode = 1;
