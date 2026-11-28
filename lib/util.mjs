import { createHash } from 'node:crypto';

export const hash = value => createHash('sha256').update(typeof value === 'string' || Buffer.isBuffer(value) ? value : stable(value)).digest('hex');
export function sorted(value) {
  if (Array.isArray(value)) return value.map(sorted);
  if (value && typeof value === 'object') return Object.fromEntries(Object.keys(value).sort().map(k => [k, sorted(value[k])]));
  return value;
}
export const stable = value => JSON.stringify(sorted(value));
export const clone = value => structuredClone(value);
export const callId = (position, name, args) => `call_${hash([position, name, args]).slice(0, 24)}`;
export const argumentsString = value => typeof value === 'string' ? value : stable(value ?? {});
export class GatewayError extends Error {
  constructor(status, message, code = 'gateway_error') { super(message); this.status = status; this.code = code; }
}
export function stripCacheControl(value, positions = [], path = '$') {
  if (Array.isArray(value)) return value.map((v, i) => stripCacheControl(v, positions, `${path}[${i}]`));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).filter(([k]) => {
    if (k !== 'cache_control') return true;
    positions.push(`${path}.${k}`); return false;
  }).map(([k, v]) => [k, stripCacheControl(v, positions, `${path}.${k}`)]));
  return value;
}
export function lcp(a, b) {
  const x = Buffer.from(a ?? ''), y = Buffer.from(b ?? '');
  let pos = 0;
  while (pos < Math.min(x.length, y.length) && x[pos] === y[pos]) pos++;
  return { firstDiffPos: pos, lcpRatio: x.length ? pos / x.length : 0, currentBytes: y.length, previousBytes: x.length };
}
export function maskedSnippet(text, bytePos, width = 60) {
  const buf = Buffer.from(text ?? '');
  // 默认诊断仅保留结构，不保留提示词或工具参数正文。
  return buf.subarray(Math.max(0, bytePos - width), bytePos + width).toString('utf8').replace(/[^\s{}\[\]:,"\\]/gu, '•');
}
export function sse(type, data) { return `${type ? `event: ${type}\n` : ''}data: ${JSON.stringify(data)}\n\n`; }
export async function* readSSE(response, signal, maxBytes = 32 << 20) {
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '', bytes = 0;
  try {
    for (;;) {
      signal?.throwIfAborted();
      const { value, done } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > maxBytes) throw new GatewayError(502, '上游响应超过配置的大小限制');
      buffer = (buffer + decoder.decode(value, { stream: true })).replace(/\r\n/g, '\n');
      for (;;) {
        const end = buffer.indexOf('\n\n');
        if (end < 0) break;
        const frame = buffer.slice(0, end); buffer = buffer.slice(end + 2);
        const data = frame.split('\n').filter(l => l.startsWith('data:')).map(l => l.slice(5).trimStart()).join('\n');
        if (data && data !== '[DONE]') yield JSON.parse(data);
      }
    }
    buffer += decoder.decode();
    if (buffer.trim()) {
      const data = buffer.split('\n').filter(l => l.startsWith('data:')).map(l => l.slice(5).trimStart()).join('\n');
      if (data && data !== '[DONE]') yield JSON.parse(data);
    }
  } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
}
