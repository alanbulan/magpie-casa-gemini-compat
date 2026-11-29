import { decodeRequest, protocolOf } from './adapters.mjs';
import { calibrate, finalBody, fingerprint, isolate, normalize, trimTail, validateCalls } from './prefix.mjs';
import { SessionStore } from './store.mjs';
import { StreamEncoder, errorFrame, errorObject, newResult, responseObject } from './encoders.mjs';
import { GatewayError, argumentsString, callId, clone, hash, readSSE, stable } from './util.mjs';
import { contentParts, OutputFilter } from './output.mjs';
import { readUsage } from './usage.mjs';
import { checkStructured } from './structured.mjs';
import { toolCallError, toolDiagnostic } from './tool-errors.mjs';

async function readJSON(response, maxBytes) {
  const reader = response.body.getReader(); let bytes = 0; const chunks = [];
  try {
    for (;;) { const { value, done } = await reader.read(); if (done) break; bytes += value.byteLength; if (bytes > maxBytes) throw new GatewayError(502, '响应超过大小限制'); chunks.push(Buffer.from(value)); }
  } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { throw new GatewayError(502, '上游返回了无效 JSON', 'invalid_upstream_response'); }
}
function collectJSON(data, result) {
  const choice = data.choices?.[0], m = choice?.message;
  if (!m) throw new GatewayError(502, '上游没有返回有效的完成结果', 'invalid_upstream_response');
  Object.assign(result, contentParts(m));
  result.stop = choice.finish_reason; result.rawUsage = data.usage;
  if (m.tool_calls != null && !Array.isArray(m.tool_calls)) throw toolCallError('invalid_call_shape');
  result.toolCalls = (m.tool_calls ?? []).map((c, i) => {
    if (!c || typeof c !== 'object' || Array.isArray(c)) throw toolCallError('invalid_call_shape', undefined, i);
    return { id: c.id || callId(i, c.function?.name, c.function?.arguments), name: c.function?.name, arguments: argumentsString(c.function?.arguments) };
  });
}
async function collectStream(response, result, signal, onText) {
  const calls = new Map(); let finished = false;
  const filter = new OutputFilter(onText);
  for await (const chunk of readSSE(response, signal)) {
    if (chunk.error) throw new GatewayError(502, '上游发送了流式错误');
    if (chunk.usage) result.rawUsage = chunk.usage;
    const choice = chunk.choices?.find(c => c.index === 0 || c.index === undefined);
    if (!choice) continue;
    const d = choice.delta ?? {};
    const parts = contentParts(d);
    filter.push(parts.text); result.reasoning += parts.reasoning;
    if (d.tool_calls != null && !Array.isArray(d.tool_calls)) throw toolCallError('invalid_call_shape');
    for (const [offset, t] of (d.tool_calls ?? []).entries()) {
      if (!t || typeof t !== 'object' || Array.isArray(t)) throw toolCallError('invalid_call_shape', undefined, offset);
      if (t.index != null && (!Number.isSafeInteger(t.index) || t.index < 0)) throw toolCallError('invalid_call_shape', undefined, offset);
      const index = t.index ?? offset;
      let c = calls.get(index);
      if (!c) { c = { id: t.id, name: '', arguments: '' }; calls.set(index, c); }
      if (t.id && c.id && c.id !== t.id) throw toolCallError('stream_id_changed', c, index);
      c.id ||= t.id;
      if (t.function?.name != null && typeof t.function.name !== 'string' || t.function?.arguments != null && typeof t.function.arguments !== 'string') throw toolCallError('invalid_call_shape', c, index);
      if (t.function?.name && c.name !== t.function.name) c.name += t.function.name;
      c.arguments += t.function?.arguments ?? '';
    }
    if (choice.finish_reason) { finished = true; result.stop = choice.finish_reason; }
  }
  if (!finished) throw new GatewayError(502, '上游流在 finish_reason 之前中断', 'incomplete_stream');
  result.toolCalls = [...calls].sort(([a], [b]) => a - b).map(([i, c]) => ({ ...c, id: c.id || callId(i, c.name, c.arguments) }));
  filter.finish(result.toolCalls.length > 0, result.stop === 'length');
  result.text = filter.text; result.reasoning += filter.reasoning; result.reasoningFiltered = filter.filtered;
}
export class Gateway {
  constructor({ config, credentialResolver, fetchImpl = fetch, logger = () => {}, store }) {
    this.config = config; this.credentials = credentialResolver; this.fetch = fetchImpl; this.log = logger; this.store = store ?? new SessionStore(config.sessions);
  }
  async init() { await this.store.load(); return this; }
  async handle(request, credentialContext) {
    let protocol = 'chat';
    try {
      protocol = protocolOf(request.url);
      if (request.method !== 'POST') throw new GatewayError(405, '此端点只接受 POST');
      const chunks = []; let size = 0;
      if (request.body) {
        const reader = request.body.getReader();
        try {
          for (;;) { const { value, done } = await reader.read(); if (done) break; size += value.byteLength; if (size > this.config.maxRequestBytes) throw new GatewayError(413, '请求超过大小限制'); chunks.push(Buffer.from(value)); }
        } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
      }
      const raw = Buffer.concat(chunks).toString('utf8');
      let body; try { body = JSON.parse(raw); } catch { throw new GatewayError(400, '请求 JSON 格式无效'); }
      const ir = decodeRequest(body, protocol, request.headers, request.url);
      // 别名只能来自已鉴权的传输适配器。核心不识别厂商的命名约定。
      const alias = credentialContext?.modelAlias;
      if (alias?.transportModel === ir.model) {
        ir.transportModel = ir.model; ir.model = alias.model; ir.modelAliasEffort = alias.effort;
        // 显式档位（包括 none）及显式预算优先；后缀仅补全缺失参数。
        ir.reasoning ??= { effort: alias.effort };
      }
      if (!ir.model.replace(/^casa\//, '').startsWith('gemini-')) throw new GatewayError(400, '此插件只支持 CASA 的 Gemini 系列模型', 'unsupported_model_family');
      // 鉴权边界由宿主提供；独立服务对本地客户端密钥取哈希。
      const owner = hash([this.config.sourceProvider, request.headers.get('x-compat-owner') ?? 'magpie-local', ir.explicitKey ?? '']);
      if (ir.deltaHistory) {
        const previous = this.store.recall(ir.previousResponseId, owner);
        // 新 instructions 替换开头指令；完整 input 数组始终不拼接本地历史。
        const extra = ir.messages.filter(m => m.role !== 'system');
        const system = ir.messages.find(m => m.role === 'system');
        ir.messages = [...(system ? [system] : []), ...clone(previous.messages).filter(m => !system || m.role !== 'system'), ...extra];
      }
      if (!ir.stream) {
        const result = await this.execute(ir, owner, request.signal, undefined, credentialContext);
        return Response.json(responseObject(protocol, result, this.config.anthropicColdMode));
      }
      const abort = new AbortController();
      const signal = AbortSignal.any([request.signal, abort.signal]);
      const bytes = new TextEncoder(); let heartbeat;
      const stream = new ReadableStream({
        start: controller => {
          let closed = false;
          const send = text => { if (!closed && !signal.aborted) controller.enqueue(bytes.encode(text)); };
          // 整包完成或轨道 B 门控通过之前，只发送注释心跳。
          heartbeat = setInterval(() => send(': keep-alive\n\n'), this.config.heartbeatMs);
          this.execute(ir, owner, signal, send, credentialContext).catch(error => {
            this.logSchemaError(protocol, error);
            if (!signal.aborted) send(errorFrame(protocol, error instanceof GatewayError ? error : new GatewayError(502, '上游传输失败')));
          }).finally(() => { clearInterval(heartbeat); closed = true; try { controller.close(); } catch {} });
        },
        cancel: reason => { clearInterval(heartbeat); abort.abort(reason); },
      });
      return new Response(stream, { headers: { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache, no-transform', 'x-accel-buffering': 'no' } });
    } catch (error) {
      this.logSchemaError(protocol, error);
      const e = error instanceof GatewayError ? error : new GatewayError(400, '请求无效');
      return Response.json(errorObject(protocol, e), { status: e.status });
    }
  }
  logSchemaError(protocol, error) {
    if (error.schemaDiagnostic) this.log({ protocol, error: error.code, ...error.schemaDiagnostic });
  }
  async execute(input, owner, signal, send, credentialContext) {
    const preview = normalize(input, this.config);
    const finger = fingerprint(preview, owner);
    const key = isolate(finger, preview, this.store.get(finger.key));
    return this.store.locked(key, signal, async () => {
      const slot = this.store.get(key);
      const ir = normalize(input, this.config, slot);
      const trace = []; let lastError, outcome, toolRetries = 0;
      let channels = [...this.config.channels];
      if (this.config.sessions.channelPolicy === 'consistent_hash') channels.sort((a, b) => hash([key, b.id]).localeCompare(hash([key, a.id])));
      if (slot?.channelUntil > Date.now()) channels.sort((a, b) => Number(b.id === slot.channelId) - Number(a.id === slot.channelId));
      for (const channel of channels) {
        const model = channel.model ?? ir.model.replace(/^casa\//, '');
        let credential;
        try { credential = await this.credentials(channel, model, key, credentialContext); }
        catch (error) { lastError = error; trace.push({ channel: channel.id, action: 'credentials_unavailable' }); if (error.status === 503) continue; throw error; }
        let track = channel.track === 'stream';
        let body = finalBody(ir, channel, key, track);
        const requestParameters = { transport_model: ir.transportModel ?? ir.model, upstream_model: body.model, model_alias_effort: ir.modelAliasEffort ?? null, requested_max_output_tokens: ir.params.max_tokens ?? null, upstream_max_tokens: body.max_tokens ?? null, max_output_source: ir.params.max_tokens !== undefined ? 'client' : channel.defaultMaxOutputTokens !== undefined ? 'channel_default' : 'upstream_default', requested_reasoning_effort: ir.reasoning?.effort ?? null, requested_reasoning_budget: ir.reasoning?.budget_tokens ?? null, upstream_reasoning_effort: body.reasoning_effort ?? null, structured_output: body.response_format?.type ?? null };
        // 尾块裁剪单独计数；工具重试最多一次，回退同步仅改变传输字段。
        for (let attempt = 0, trims = 0; ; attempt++) {
          signal?.throwIfAborted();
          let emitted = false;
          const result = newResult(ir.model);
          const encoder = send ? new StreamEncoder(ir.protocol, result, frame => { emitted = true; send(frame); }, this.config.anthropicColdMode) : null;
          const attemptSignal = AbortSignal.any([signal, AbortSignal.timeout(channel.timeoutMs)].filter(Boolean));
          const requestBytes = JSON.stringify(body), requestHash = hash(requestBytes);
          try {
            const res = await this.fetch(`${credential.baseURL}/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json', ...channel.headers, authorization: `Bearer ${credential.key}` }, body: requestBytes, signal: attemptSignal });
            trace.push({ channel: channel.id, track: track ? 'stream' : 'sync', status: res.status, attempt, request_body_hash: requestHash, parameters: requestParameters });
            if (!res.ok) {
              await res.body?.cancel().catch(() => {});
              lastError = new GatewayError(res.status, `上游通道返回 HTTP ${res.status}`);
              if (res.status === 400 && trims < channel.trimRetries) { const trimmed = trimTail(body, channel.tailTrimRules); if (trimmed) { body = trimmed; trims++; trace.at(-1).action = 'trim_tail'; continue; } }
              if ([502, 503, 404].includes(res.status)) break;
              throw lastError;
            }
            if (track) await collectStream(res, result, attemptSignal, text => { if (encoder && !body.response_format) encoder.text(text); });
            else {
              collectJSON(await readJSON(res, this.config.maxRequestBytes * 2), result);
              const filter = new OutputFilter(); filter.push(result.text); filter.finish(result.toolCalls.length > 0, result.stop === 'length');
              result.text = filter.text; result.reasoning += filter.reasoning; result.reasoningFiltered = filter.filtered;
            }
            // 预算耗尽时不发可执行工具事件，即使截断处碰巧组成合法 JSON。
            if (result.stop === 'length') { result.withheldToolCalls = result.toolCalls.length; result.toolCalls = []; }
            else validateCalls(result.toolCalls, ir.tools);
            if (!result.text && !result.toolCalls.length && result.reasoning && result.stop !== 'length') throw new GatewayError(502, '上游只返回了推理内容，缺少最终答复，请重试', 'reasoning_without_answer');
            if (result.stop !== 'length' && !result.toolCalls.length) result.text = checkStructured(result.text, body.response_format);
            const usage = readUsage(result.rawUsage);
            const bytes = requestBytes;
            const calibrated = calibrate(slot, bytes, usage.prompt, usage.reportedCached, credential.identity, this.config.cache);
            result.usage = { cached: calibrated.cached, tail: calibrated.tail, output: usage.output, reasoning: usage.reasoning, cacheUnknown: usage.reportedCached === undefined && !calibrated.cached };
            if (this.config.thinking === 'drop') result.reasoning = '';
            if (encoder) {
              if (result.reasoning) encoder.reasoning(result.reasoning);
              if (!track || body.response_format) encoder.text(result.text);
              for (const c of result.toolCalls) encoder.tool(c);
              encoder.end();
            }
            outcome = { result, bytes, calibrated, identity: credential.identity, trace, track: track ? 'stream' : 'sync', channelId: channel.id, requestParameters };
            break;
          } catch (error) {
            if (signal?.aborted) throw error;
            const e = error instanceof GatewayError ? error : new GatewayError(502, '上游传输失败');
            if (e.code === 'invalid_tool_call') {
              const retry = !emitted && result.stop !== 'length' && toolRetries < Math.min(channel.toolCallRetries ?? 1, 1);
              const retrySync = retry && track && channel.toolRetryTrack === 'sync';
              let discardedUsage = null;
              if (result.rawUsage) {
                try {
                  const u = readUsage(result.rawUsage);
                  discardedUsage = { raw_prompt_tokens: u.prompt, reported_cached_tokens: u.reportedCached ?? null, output_tokens: u.output, reasoning_tokens: u.reasoning };
                } catch { /* 无效用量只记缺失，不采信或猜测费用。 */ }
              }
              const detail = { channel: channel.id, attempt, code: e.code, action: retrySync ? 'retry_tool_call_sync' : retry ? 'retry_tool_call' : emitted ? 'stop_after_output' : 'tool_retry_exhausted', request_body_hash: requestHash, business_frame_emitted: emitted, discarded_usage: discardedUsage, ...toolDiagnostic(e, ir.tools) };
              trace.push(detail);
              this.log({ event: 'tool_call_rejected', protocol: ir.protocol, model: ir.model, session_fingerprint: key, track: track ? 'stream' : 'sync', ...detail });
              if (retry) {
                toolRetries++;
                if (retrySync) {
                  track = false;
                  body = { ...body, stream: false };
                  delete body.stream_options;
                }
                continue;
              }
            }
            if (emitted || ![502, 503, 404].includes(e.status)) throw e;
            lastError = e; trace.push({ channel: channel.id, attempt, action: 'fallback', code: e.code }); break;
          }
        }
        if (outcome) break;
      }
      if (!outcome) { this.log({ protocol: ir.protocol, model: ir.model, transport_model: ir.transportModel ?? ir.model, session_fingerprint: key, trace, error: lastError?.code ?? 'upstream_error' }); throw lastError ?? new GatewayError(502, '所有上游通道均失败'); }
      const { result, bytes, calibrated, identity, track } = outcome;
      this.store.set(key, { ...ir.normalizedState, anchor: finger.anchor, messageCount: ir.messages.length, messageBytes: Buffer.byteLength(stable(ir.messages)), bytes, k: calibrated.k, identity, channelId: outcome.channelId, channelUntil: slot?.channelId === outcome.channelId && slot.channelUntil > Date.now() ? slot.channelUntil : Date.now() + this.config.sessions.ttlMs });
      const assistant = { role: 'assistant', content: result.text ? [{ type: 'text', text: result.text }] : [], ...(result.toolCalls.length ? { toolCalls: clone(result.toolCalls) } : {}) };
      // 保存原始 IR 历史，避免重复追加规范化后的动态尾块。
      this.store.remember(result.id, { owner, messages: [...clone(input.messages), assistant] });
      await this.store.save().catch(() => this.log({ protocol: ir.protocol, session_fingerprint: key, error: 'state_persistence_failed' }));
      this.log({ protocol: ir.protocol, model: ir.model, session_fingerprint: key, track, ...outcome.requestParameters, finish_reason: result.stop, withheld_tool_calls: result.withheldToolCalls ?? 0, lcp_ratio: calibrated.diff.lcpRatio, first_diff_pos: calibrated.diff.firstDiffPos, snippets: calibrated.snippets, raw_prompt_tokens: result.rawUsage.prompt_tokens, reported_cached_tokens: readUsage(result.rawUsage).reportedCached ?? null, expected_total_tokens: calibrated.expected, cached_tokens: calibrated.cached, uncached_tail_tokens: calibrated.tail, total_input_tokens: calibrated.total, output_tokens: result.usage.output, reasoning_tokens: result.usage.reasoning, cache_status: calibrated.status, cache_tokens_estimated: calibrated.estimated, cache_evidence: result.usage.cacheUnknown ? 'unknown' : calibrated.estimated ? 'estimated' : 'reported', reasoning_filtered: !!result.reasoningFiltered, cache_breakpoints: ir.cacheBreakpoints, trace: outcome.trace });
      return result;
    });
  }
}
