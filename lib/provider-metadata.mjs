import { GatewayError, clone, hash, stable } from './util.mjs';

// 只识别有协议定义的 Google 签名；它是 opaque 状态，不能当作正文解码，
// 也不能借用 Anthropic 的 signature 或 Responses 的 encrypted_content。
export function googleMetadata(value, status = 502) {
  const native = value?.thoughtSignature, chat = value?.extra_content?.google?.thought_signature;
  for (const signature of [native, chat]) if (signature != null && typeof signature !== 'string') throw new GatewayError(status, 'Gemini 思考签名必须是字符串', 'invalid_provider_metadata');
  if (native && chat && native !== chat) throw new GatewayError(status, '同一内容块的 Gemini 思考签名冲突', 'invalid_provider_metadata');
  const signature = native || chat;
  if (signature == null || signature === '') return {};
  return { providerMetadata: { google: { thoughtSignature: signature } } };
}
export const signatureOf = value => value?.providerMetadata?.google?.thoughtSignature;
export const chatMetadata = value => signatureOf(value) ? { extra_content: { google: { thought_signature: signatureOf(value), ...(value.thought ? { thought: true } : {}) } } } : {};
export const nativeMetadata = value => signatureOf(value) ? { thoughtSignature: signatureOf(value) } : {};
export function mergeMetadata(target, source) {
  const signature = signatureOf(source);
  if (!signature) return;
  if (signatureOf(target) && signatureOf(target) !== signature) throw new GatewayError(502, '同一内容块的 Gemini 思考签名冲突，不能猜测拼接', 'invalid_provider_metadata');
  target.providerMetadata = clone(source.providerMetadata);
}

// 用真实正文中的位置保存文本签名，空文本签名也保留。过滤推理前言后若正文
// 改变，签名只作为独立空文本块传递，绝不将隐藏的思考文字重新展示出来。
export function signedTextParts(result) {
  const source = result.textParts ?? [];
  if (!source.some(signatureOf)) return result.text ? [{ type: 'text', text: result.text }] : [];
  if (source.map(p => p.text).join('') === result.text) return clone(source);
  return [...(result.text ? [{ type: 'text', text: result.text }] : []), ...source.filter(signatureOf).map(p => ({ type: 'text', text: '', ...(p.thought ? { thought: true } : {}), providerMetadata: clone(p.providerMetadata) }))];
}

const semanticPart = p => Object.fromEntries(Object.entries(p).filter(([key]) => key !== 'providerMetadata'));
const semanticArgs = text => { try { return JSON.parse(text); } catch { return text; } };

// 边车仅保存签名和位置；键包含账户/模型/会话范围以及完整历史前缀的滚动
// 哈希。工具 ID、名称、参数或前文任一变化都不恢复，避免跨会话串用签名。
export function visitProviderState(messages, scope, visit) {
  let prefix = hash(['provider-state-v1', scope]), text = '', textParts = [], messageBindings = [];
  const event = value => { prefix = hash([prefix, value]); return prefix; };
  const flush = () => {
    if (!textParts.length) return;
    const key = text ? event(['assistant-text', text]) : hash([prefix, ['assistant-text', '']]);
    const bindings = []; let offset = 0;
    for (const { part } of textParts) {
      offset += part.text.length;
      if (signatureOf(part)) bindings.push({ offset, ...(part.thought ? { thought: true } : {}), providerMetadata: clone(part.providerMetadata) });
    }
    bindings.push(...messageBindings);
    bindings.sort((a, b) => a.offset - b.offset);
    visit(key, bindings.length ? { kind: 'text', bindings } : undefined, value => {
      if (bindings.length || value.kind !== 'text') return;
      let start = 0, bindingIndex = 0;
      for (const { part, message } of textParts) {
        const end = start + part.text.length;
        const replacement = []; let cursor = start;
        while (bindingIndex < value.bindings.length && value.bindings[bindingIndex].offset <= end) {
          const binding = value.bindings[bindingIndex++];
          const text = part.text.slice(cursor - start, binding.offset - start);
          if (binding.thought && text) replacement.push({ type: 'text', text });
          replacement.push({ type: 'text', text: binding.thought ? '' : text, ...(binding.thought ? { thought: true } : {}), providerMetadata: clone(binding.providerMetadata) });
          cursor = binding.offset;
        }
        if (replacement.length) {
          if (cursor < end) replacement.push({ type: 'text', text: part.text.slice(cursor - start) });
          message.content.splice(message.content.indexOf(part), 1, ...replacement);
        }
        start = end;
      }
    });
    text = ''; textParts = []; messageBindings = [];
  };
  for (const message of messages) {
    if (message.role !== 'assistant') {
      flush(); event([message.role, message.toolCallId ?? null, message.content.map(semanticPart), !!message.isError]); continue;
    }
    for (const part of message.content) {
      if (part.type === 'text') { text += part.text; textParts.push({ part, message }); }
      else { flush(); event(['assistant-part', semanticPart(part)]); }
    }
    if (signatureOf(message) && !message.content.length) {
      const part = { type: 'text', text: '', providerMetadata: clone(message.providerMetadata) };
      message.content.push(part); textParts.push({ part, message });
    } else if (signatureOf(message)) messageBindings.push({ offset: text.length, providerMetadata: clone(message.providerMetadata) });
    for (const call of message.toolCalls ?? []) {
      flush();
      const key = event(['tool-call', call.id, call.name, stable(semanticArgs(call.arguments))]);
      visit(key, signatureOf(call) ? { kind: 'tool', providerMetadata: clone(call.providerMetadata) } : undefined, value => {
        if (!signatureOf(call) && value.kind === 'tool') mergeMetadata(call, value);
      });
    }
  }
  flush();
}
