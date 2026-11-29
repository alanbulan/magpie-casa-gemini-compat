import { callId, stable } from './util.mjs';
import { toolCallError } from './tool-errors.mjs';
import { validateCalls } from './prefix.mjs';
import { googleMetadata, mergeMetadata, signatureOf } from './provider-metadata.mjs';
import { compileSchema } from './schema.mjs';

// CASA 会把同名调用的完整 JSON 依次写进同一 index。仅按上游片段的完整
// 对象边界恢复，不扫描字符串内的括号、不修改参数。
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

// CASA 已复现的相邻配对编码：声明的工具名/空对象，紧接未声明的字面名称
// tool/完整参数对象。只认原始索引与到达顺序均相邻、显式且不同的 ID；
// 空对象必须不能通过原工具 Schema，后一对象必须能通过同一 Schema。
// 不把这个规则推广为任意“按 Schema 猜工具”，也不跨配对搬运签名。
function adjacentPair(first, second, tools) {
  if (!first || !second || tools.some(t => t.name === 'tool')) return false;
  const [i, a] = first, [j, b] = second;
  if (j !== i + 1 || !a.explicitIndex || !b.explicitIndex || !a.standardShape || !b.standardShape) return false;
  if (a.lastSeen + 1 !== b.firstSeen) return false;
  if (a.lastSeen - a.firstSeen + 1 !== a.seenCount || b.lastSeen - b.firstSeen + 1 !== b.seenCount) return false;
  if (typeof a.id !== 'string' || !a.id.trim() || typeof b.id !== 'string' || !b.id.trim() || a.id === b.id) return false;
  if (signatureOf(a) || signatureOf(b) || b.name !== 'tool') return false;
  const tool = tools.find(t => t.name === a.name);
  if (!tool) return false;
  let left, right;
  try { left = JSON.parse(a.arguments); right = JSON.parse(b.arguments); } catch { return false; }
  const object = v => v && typeof v === 'object' && !Array.isArray(v);
  if (!object(left) || Object.keys(left).length || !object(right) || !Object.keys(right).length) return false;
  const validate = compileSchema(tool.parameters);
  return !validate(left) && validate(right);
}

export class StreamToolCollector {
  constructor(mode = 'strict') { this.mode = mode; this.calls = new Map(); this.sequence = 0; }
  push(value) {
    if (value != null && !Array.isArray(value)) throw toolCallError('invalid_call_shape');
    for (const [offset, t] of (value ?? []).entries()) {
      if (!t || typeof t !== 'object' || Array.isArray(t)) throw toolCallError('invalid_call_shape', undefined, offset);
      if (t.index != null && (!Number.isSafeInteger(t.index) || t.index < 0)) throw toolCallError('invalid_call_shape', undefined, offset);
      const index = t.index ?? offset;
      let c = this.calls.get(index);
      if (!c) { c = { id: t.id, name: '', arguments: '', fragments: [], explicitIndex: true, standardShape: true, firstSeen: this.sequence, seenCount: 0 }; this.calls.set(index, c); }
      c.lastSeen = this.sequence++;
      c.seenCount++;
      c.explicitIndex &&= t.index != null;
      c.standardShape &&= (t.type == null || t.type === 'function') && Object.keys(t).every(k => ['index','id','type','function'].includes(k))
        && t.function != null && typeof t.function === 'object' && !Array.isArray(t.function) && Object.keys(t.function).every(k => ['name','arguments'].includes(k));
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
    const entries = [...this.calls].sort(([a], [b]) => a - b);
    // 被折叠的占位调用同样不能绕过重复 ID 检查。
    const ids = new Set();
    for (const [index, c] of entries) if (c.id && stop !== 'length') {
      if (ids.has(c.id)) throw toolCallError('duplicate_id', c, index);
      ids.add(c.id);
    }
    for (let position = 0; position < entries.length; position++) {
      const [index, c] = entries[position];
      const next = entries[position + 1];
      if (this.mode === 'casa' && stop === 'tool_calls' && adjacentPair(entries[position], next, tools)) {
        result.push({ id: c.id, name: c.name, arguments: next[1].arguments });
        repairs.push({ kind: 'casa_adjacent_pair', tool_index: index, parameter_index: next[0], restored_calls: 1 });
        position++; continue;
      }
      const original = { id: c.id || callId(index, c.name, c.arguments), name: c.name, arguments: c.arguments, ...(c.providerMetadata ? { providerMetadata: c.providerMetadata } : {}) };
      let validJSON = true;
      try { JSON.parse(c.arguments); } catch { validJSON = false; }
      const fragments = !validJSON && stop === 'tool_calls' && ['json_sequence', 'casa'].includes(this.mode) && c.explicitIndex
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
