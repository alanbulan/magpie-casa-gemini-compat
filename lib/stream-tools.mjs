import { callId, stable } from './util.mjs';
import { toolCallError } from './tool-errors.mjs';
import { validateCalls } from './prefix.mjs';
import { googleMetadata, mergeMetadata, signatureOf } from './provider-metadata.mjs';

// CASA 会把同名调用的完整 JSON 依次写进同一 index。仅按上游片段的完整
// 对象边界恢复，不扫描字符串内的括号、不修改参数、不跨 index/ID 猜测合并。
function objectSequence(fragments) {
  const objects = []; let pending = '';
  for (const fragment of fragments) {
    pending += fragment;
    if (!pending.trim()) continue;
    let value;
    try { value = JSON.parse(pending); } catch { continue; }
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    objects.push(pending); pending = '';
    if (objects.length > 128) return null;
  }
  if (pending.trim() || objects.length < 2) return null;
  // 相同对象可能是重发片段，不能据此增加工具执行次数。
  if (new Set(objects.map(raw => stable(JSON.parse(raw)))).size !== objects.length) return null;
  if (pending) objects[objects.length - 1] += pending;
  return objects;
}

export class StreamToolCollector {
  constructor(mode = 'strict') { this.mode = mode; this.calls = new Map(); }
  push(value) {
    if (value != null && !Array.isArray(value)) throw toolCallError('invalid_call_shape');
    for (const [offset, t] of (value ?? []).entries()) {
      if (!t || typeof t !== 'object' || Array.isArray(t)) throw toolCallError('invalid_call_shape', undefined, offset);
      if (t.index != null && (!Number.isSafeInteger(t.index) || t.index < 0)) throw toolCallError('invalid_call_shape', undefined, offset);
      const index = t.index ?? offset;
      let c = this.calls.get(index);
      if (!c) { c = { id: t.id, name: '', arguments: '', fragments: [], explicitIndex: true }; this.calls.set(index, c); }
      c.explicitIndex &&= t.index != null;
      if (t.id && c.id && c.id !== t.id) throw toolCallError('stream_id_changed', c, index);
      c.id ||= t.id;
      mergeMetadata(c, googleMetadata(t));
      if (t.function?.name != null && typeof t.function.name !== 'string' || t.function?.arguments != null && typeof t.function.arguments !== 'string') throw toolCallError('invalid_call_shape', c, index);
      if (t.function?.name && c.name !== t.function.name) c.name += t.function.name;
      const fragment = t.function?.arguments ?? '';
      c.arguments += fragment;
      if (fragment) c.fragments.push(fragment);
    }
  }
  finish(stop, tools) {
    const repairs = [], result = [];
    for (const [index, c] of [...this.calls].sort(([a], [b]) => a - b)) {
      const original = { id: c.id || callId(index, c.name, c.arguments), name: c.name, arguments: c.arguments, ...(c.providerMetadata ? { providerMetadata: c.providerMetadata } : {}) };
      let validJSON = true;
      try { JSON.parse(c.arguments); } catch { validJSON = false; }
      const fragments = !validJSON && stop === 'tool_calls' && this.mode === 'json_sequence' && c.explicitIndex
        ? objectSequence(c.fragments) : null;
      if (!fragments) { result.push(original); continue; }
      // 一个签名不能猜测绑定到拆分后的多个调用；保留原始错误并走首帧前兜底。
      if (signatureOf(c)) { result.push(original); continue; }
      const expanded = fragments.map((args, position) => ({
        id: position === 0 ? original.id : callId(['stream-sequence', original.id, index, position], c.name, args),
        name: c.name, arguments: args,
      }));
      // 全量通过声明与 Schema 才交付；任何一个对象失败，整轮不执行工具。
      validateCalls(expanded, tools);
      result.push(...expanded);
      repairs.push({ tool_index: index, restored_calls: expanded.length });
    }
    return { calls: result, repairs };
  }
}
