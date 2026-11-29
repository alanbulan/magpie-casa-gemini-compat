import { loadConfig } from '../lib/config.mjs';
import { Gateway } from '../lib/engine.mjs';

export const params = { type: 'object', properties: { payload: { type: 'string' } }, required: ['payload'], additionalProperties: false };
export function requestBody(protocol, stream = false) {
  const common = { model: 'gemini-test', stream };
  if (protocol === 'chat') return { ...common, messages: [{ role: 'system', content: 'static prefix '.repeat(500) }, { role: 'user', content: 'echo hello' }], tools: [{ type: 'function', function: { name: 'echo', parameters: params } }], user: 'session' };
  if (protocol === 'responses') return { ...common, instructions: 'static prefix '.repeat(500), input: [{ role: 'user', content: 'echo hello' }], tools: [{ type: 'function', name: 'echo', parameters: params }], prompt_cache_key: 'session' };
  if (protocol === 'anthropic') return { ...common, system: [{ type: 'text', text: 'static prefix '.repeat(500), cache_control: { type: 'ephemeral' } }], messages: [{ role: 'user', content: [{ type: 'text', text: 'echo hello' }] }], tools: [{ name: 'echo', input_schema: params }], metadata: { user_id: 'session' }, max_tokens: 100 };
  return { contents: [{ role: 'user', parts: [{ text: 'echo hello' }] }], systemInstruction: { parts: [{ text: 'static prefix '.repeat(500) }] }, tools: [{ functionDeclarations: [{ name: 'echo', parameters: params }] }], user: 'session' };
}
export function makeRequest(protocol, body, signal) {
  const path = { chat: '/v1/chat/completions', responses: '/v1/responses', anthropic: '/v1/messages', gemini: `/v1beta/models/gemini-test:${body._stream ? 'streamGenerateContent' : 'generateContent'}` }[protocol];
  return new Request(`http://127.0.0.1${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal });
}
export const completion = (usage = { prompt_tokens: 1000, completion_tokens: 10 }, tools = true) => ({ id: 'chat-test', model: 'gemini-test', choices: [{ index: 0, message: { role: 'assistant', content: 'hello', ...(tools ? { tool_calls: [{ id: 'call-upstream', type: 'function', function: { name: 'echo', arguments: '{"payload":"hello"}' } }] } : {}) }, finish_reason: tools ? 'tool_calls' : 'stop' }], usage });
// 整包夹具显式使用轨道 A，避免把生产默认值误当成模拟上游协议。
export async function syncConfig() {
  const config = await loadConfig();
  for (const channel of config.channels) { channel.track = 'sync'; channel.streamVerified = false; channel.toolRetryTrack = 'same'; }
  return config;
}
export async function gateway(fetchImpl, changes = {}, logger = () => {}) {
  const config = { ...await syncConfig(), ...changes };
  return new Gateway({ config, credentialResolver: async c => ({ key: 'test-secret', baseURL: 'http://upstream.invalid/v1', identity: c.id }), fetchImpl, logger }).init();
}
export function frames(text) {
  return text.split(/\r?\n\r?\n/).flatMap(frame => {
    const data = frame.split('\n').filter(l => l.startsWith('data:')).map(l => l.slice(5).trim()).join('\n');
    return !data || data === '[DONE]' ? [] : [JSON.parse(data)];
  });
}
