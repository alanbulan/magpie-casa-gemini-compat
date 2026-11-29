// 独立实测轨道 B：复用真实 CASA 凭据及插件引擎，仅在内存切换配置。
// 不启动/安装 MagPie，不修改生产配置；全部正文、工具和结果为合成数据。
import { mkdir, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
import { Gateway } from '../lib/engine.mjs';
import { loadConfig, makeCredentialResolver } from '../lib/config.mjs';
import { readSSE, hash, lcp } from '../lib/util.mjs';
import { contentParts } from '../lib/output.mjs';
import { readUsage } from '../lib/usage.mjs';

const models = process.env.CASA_STREAM_MODELS?.split(',') ?? ['gemini-4-carbon', 'gemini-4-hydrogen', 'gemini-4-neon'];
if (models.some(m => !/^gemini-[a-zA-Z0-9._-]+$/.test(m))) throw Error('仅允许 Gemini 系列模型');
const config = await loadConfig(), channel = config.channels[0], resolve = makeCredentialResolver();
const dir = process.env.CASA_REPORT_DIR ?? `${homedir()}/Documents/Mac配置资料/2026-11-28-MagPie工具调用兼容/真流式复测`;
await mkdir(dir, { recursive: true, mode: 0o700 });
let counter = 0;
const elapsed = start => Math.round(performance.now() - start);
const toolSchema = { type: 'object', properties: { payload: { type: 'string' } }, required: ['payload'], additionalProperties: false };
const tool = name => ({ type: 'function', function: { name, description: '回传合成诊断字符串，不执行其他操作。', parameters: toolSchema } });
const summary = observation => ({ HTTP状态: observation.status, 首正文毫秒: observation.firstText ?? null, 末正文毫秒: observation.lastText ?? null, 总毫秒: observation.total, 正文分片数: observation.textChunks, 正文字符数: observation.textLength, 正文到达时间桶数: new Set(observation.textTimes.map(t => Math.floor(t / 100))).size, 结束原因: observation.finish ?? null, 原始用量: observation.usage, 工具增量: observation.toolDeltas, 错误: observation.error });

async function observedFetch(url, init, observers) {
  const start = performance.now(), response = await fetch(url, init);
  const observation = { status: response.status, textChunks: 0, textLength: 0, textTimes: [], toolDeltas: [] };
  const copy = response.clone(), request = JSON.parse(init.body);
  const number = ++counter, raw = [];
  const done = (async () => {
    try {
      if (!response.ok) { await copy.body?.cancel(); return; }
      if (!request.stream) {
        const data = await copy.json(); observation.usage = data.usage; observation.finish = data.choices?.[0]?.finish_reason;
        observation.textLength = contentParts(data.choices?.[0]?.message ?? {}).text.length;
        observation.toolCalls = data.choices?.[0]?.message?.tool_calls;
        return;
      }
      for await (const event of readSSE(copy, init.signal)) {
        const ms = elapsed(start); raw.push({ 毫秒: ms, 事件: event });
        if (event.error) observation.error = '上游流式错误';
        if (event.usage) observation.usage = event.usage;
        const choice = event.choices?.[0];
        if (choice?.finish_reason) observation.finish = choice.finish_reason;
        const text = contentParts(choice?.delta ?? {}).text;
        if (text) { observation.firstText ??= ms; observation.lastText = ms; observation.textChunks++; observation.textLength += text.length; observation.textTimes.push(ms); }
        for (const t of choice?.delta?.tool_calls ?? []) observation.toolDeltas.push({ 毫秒: ms, 索引: t.index, ID: t.id, 名称: t.function?.name, 参数片段: t.function?.arguments });
      }
    } catch (error) { observation.error = error.name === 'TimeoutError' ? '超时' : error.message; }
    finally {
      observation.total = elapsed(start);
      if (raw.length) await writeFile(`${dir}/原始流-${request.model}-${number}.json`, JSON.stringify(raw), { mode: 0o600 });
    }
  })();
  observers.push({ observation, done });
  return response;
}

async function testModel(model) {
  const report = { 模型: model, 说明: '独立内存流式引擎 + 真实 CASA；不改变已安装插件的运行配置。', 正文: [], 工具: [], 缓存: [] };
  const save = () => writeFile(`${dir}/${model}.json`, JSON.stringify(report, null, 2), { mode: 0o600 });
  const observers = [], diagnostics = [];
  const cfg = structuredClone(config); cfg.channels[0].track = 'stream'; cfg.channels[0].streamVerified = true; cfg.channels[0].timeoutMs = 120000;
  const gateway = await new Gateway({ config: cfg, credentialResolver: resolve, fetchImpl: (url, init) => observedFetch(url, init, observers), logger: row => diagnostics.push(row) }).init();

  async function ask(body, protocol = 'chat') {
    const before = observers.length, start = performance.now();
    const path = { chat: '/v1/chat/completions', responses: '/v1/responses', anthropic: '/v1/messages', gemini: `/v1beta/models/${model}:streamGenerateContent` }[protocol];
    const response = await gateway.handle(new Request(`http://127.0.0.1${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(130000) }));
    let data, text = '', first, last, chunks = 0, error;
    const events = [], times = [];
    if (body.stream || protocol === 'gemini') {
      for await (const e of readSSE(response)) {
        events.push(e); if (e.error || e.type === 'error') error = e.error?.message ?? e.message;
        const delta = protocol === 'responses' ? e.type === 'response.output_text.delta' ? e.delta : '' : protocol === 'anthropic' ? e.delta?.type === 'text_delta' ? e.delta.text : '' : protocol === 'gemini' ? (e.candidates?.[0]?.content?.parts ?? []).filter(p => !p.thought).map(p => p.text ?? '').join('') : e.choices?.[0]?.delta?.content ?? '';
        if (delta) { const ms = elapsed(start); first ??= ms; last = ms; chunks++; times.push(ms); text += delta; }
      }
    } else { data = await response.json(); error = data.error?.message; }
    const end = elapsed(start);
    await Promise.all(observers.slice(before).map(x => x.done));
    return { status: response.status, data, text, events, error, timing: { 首正文毫秒: first ?? null, 末正文毫秒: last ?? null, 总毫秒: end, 正文分片数: chunks, 正文字符数: text.length, 正文到达时间桶数: new Set(times.map(t => Math.floor(t / 100))).size }, upstream: observers.slice(before).map(x => summary(x.observation)) };
  }

  const protocol = model.includes('carbon') ? 'responses' : model.includes('hydrogen') ? 'anthropic' : 'chat';
  const prompt = '用于流式到达时间测试。请直接逐行输出100行，不省略不概括。每行是四位递增编号，加上句子 Streaming output should arrive before the final completion event. 从0001到0100，最后另起一行 END_STREAM。不要使用代码围栏。';
  let body;
  if (protocol === 'responses') body = { model, stream: true, input: prompt, max_output_tokens: 4096, reasoning: { effort: 'low' } };
  else if (protocol === 'anthropic') body = { model, stream: true, max_tokens: 4096, thinking: { type: 'adaptive' }, output_config: { effort: 'low' }, messages: [{ role: 'user', content: prompt }] };
  else body = { model, stream: true, max_tokens: 4096, reasoning_effort: 'low', messages: [{ role: 'user', content: prompt }] };
  try {
    const result = await ask(body, protocol);
    const row = { 协议: protocol, 客户端: result.timing, 上游: result.upstream, 完整尾标: result.text.includes('END_STREAM'), 错误: result.error, 观测结论: result.timing.正文到达时间桶数 >= 3 && result.timing.末正文毫秒 - result.timing.首正文毫秒 > 500 ? '观测到持续分段到达' : '本次未观测到持续分段到达' };
    report.正文.push(row); console.log(JSON.stringify({ 模型: model, 阶段: '正文', ...row })); await save();
  } catch (error) { report.正文.push({ 错误: error.message }); await save(); }

  for (const parallel of [false, true]) {
    const names = parallel ? ['compat_alpha', 'compat_beta'] : ['compat_echo'];
    const messages = [{ role: 'user', content: `这是工具协议诊断。请在同一轮调用 ${names.join(' 和 ')}，每个工具各调用一次，payload 都填写 STREAM_TOOL_OK。收到工具结果后只回复 STREAM_TOOL_OK。` }];
    const request = { model, stream: false, max_tokens: 2048, reasoning_effort: 'low', messages, tools: names.map(tool), tool_choice: parallel ? 'required' : { type: 'function', function: { name: names[0] } }, ...(parallel ? { parallel_tool_calls: true } : {}) };
    const row = { 场景: parallel ? '并行工具' : '单工具' };
    try {
      const result = await ask(request); row.上游 = result.upstream; row.HTTP状态 = result.status;
      assert.equal(result.status, 200, result.error ?? '工具请求失败');
      const choice = result.data.choices?.[0], calls = choice?.message?.tool_calls ?? [];
      assert.equal(choice?.finish_reason, 'tool_calls'); assert.equal(calls.length, names.length);
      assert.deepEqual(calls.map(c => c.function.name).sort(), names.toSorted());
      for (const c of calls) assert.equal(JSON.parse(c.function.arguments).payload, 'STREAM_TOOL_OK');
      const next = await ask({ ...request, tool_choice: 'none', messages: [...messages, choice.message, ...calls.map(c => ({ role: 'tool', tool_call_id: c.id, content: 'STREAM_TOOL_OK' }))] });
      assert.equal(next.status, 200); assert.ok(next.data.choices?.[0]?.message?.content?.includes('STREAM_TOOL_OK'));
      row.结果 = '工具参数与回传通过'; row.回传上游 = next.upstream;
    } catch (error) {
      row.结果 = '失败'; row.错误 = error.message;
      // 同一工具正文仅改上游 stream:false，确认失败是否集中在流式编码。
      cfg.channels[0].track = 'sync';
      try {
        const baseline = await ask(request), calls = baseline.data?.choices?.[0]?.message?.tool_calls ?? [];
        row.同步对照 = { HTTP状态: baseline.status, 工具名称: calls.map(c => c.function.name), 参数正确: calls.length === names.length && calls.every(c => names.includes(c.function.name) && JSON.parse(c.function.arguments).payload === 'STREAM_TOOL_OK'), 错误: baseline.error };
      } finally { cfg.channels[0].track = 'stream'; }
    }
    report.工具.push(row); console.log(JSON.stringify({ 模型: model, 阶段: '工具', ...row })); await save();
  }

  if (process.env.CASA_STREAM_SKIP_CACHE === '1') return report;
  // 每组独立前缀，组内正文和 user 完全相同；不靠本地估算判定缓存成立。
  for (const [group, streams] of [['同步建缓存后切流式', [false, false, true, true]], ['流式建缓存与读取', [true, true, true]]]) {
    const user = hash(randomUUID()), prefix = `${user}\n` + Array.from({ length: 900 }, (_, i) => `记录${i}：这是一段固定的合成缓存测试资料，内容保持不变，用于核对连续请求的前缀。`).join('\n');
    const credential = await resolve(channel, model, user);
    let previous, firstPrompt;
    for (const [i, stream] of streams.entries()) {
      const request = { model, messages: [{ role: 'system', content: prefix }, { role: 'user', content: '只回复 CACHE_OK。' }], user, max_tokens: 512, reasoning_effort: 'low', stream, ...(stream ? { stream_options: { include_usage: true } } : {}) };
      const serialized = JSON.stringify(request), start = performance.now(), row = { 分组: group, 轮次: i + 1, 流式: stream, 请求SHA256: hash(serialized), 前缀比例: previous ? lcp(previous, serialized).lcpRatio : null };
      try {
        const response = await fetch(`${credential.baseURL}/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json', ...channel.headers, authorization: `Bearer ${credential.key}` }, body: serialized, signal: AbortSignal.timeout(120000) });
        row.HTTP状态 = response.status;
        if (!response.ok) { await response.body?.cancel(); throw Error(`HTTP ${response.status}`); }
        let usage, finished, answer = '';
        if (stream) for await (const event of readSSE(response)) { if (event.error) throw Error('上游流式错误'); usage = event.usage ?? usage; finished = event.choices?.[0]?.finish_reason ?? finished; answer += contentParts(event.choices?.[0]?.delta ?? {}).text; }
        else { const data = await response.json(); usage = data.usage; finished = data.choices?.[0]?.finish_reason; answer = contentParts(data.choices?.[0]?.message ?? {}).text; }
        assert.ok(finished, '缺少完成标记'); assert.ok(answer.includes('CACHE_OK'), '缺少最终合成答复');
        const u = readUsage(usage); firstPrompt ??= u.prompt;
        row.原始用量 = usage; row.首轮超过8000tokens = firstPrompt > 8000;
        row.缓存证据 = u.reportedCached > 0 ? '上游明确返回缓存数' : u.reportedCached === 0 ? '上游明确零缓存' : u.prompt < firstPrompt * 0.9 ? '输入减少但无缓存字段，仅间接证据' : '无缓存字段，未观察到输入下降';
      } catch (error) { row.错误 = error.name === 'TimeoutError' ? '超时' : error.message; }
      row.毫秒 = elapsed(start); report.缓存.push(row); previous = serialized;
      console.log(JSON.stringify({ 模型: model, 阶段: '缓存', ...row })); await save();
    }
  }
  return report;
}
// 多模型共用同一上游账户；串行检测，避免并发限流污染流式结论。
const results = [];
for (const model of models) {
  try { results.push({ status: 'fulfilled', value: await testModel(model) }); }
  catch (reason) { results.push({ status: 'rejected', reason }); }
}
await writeFile(`${dir}/汇总.json`, JSON.stringify({ 日期: new Date().toISOString(), 结果: results.map((r, i) => r.status === 'fulfilled' ? r.value : { 模型: models[i], 错误: r.reason?.message }) }, null, 2), { mode: 0o600 });
if (results.some(r => r.status === 'rejected')) process.exitCode = 1;
