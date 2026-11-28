import { GatewayError } from './util.mjs';

const tags = { '<think>': '</think>', '<thinking>': '</thinking>', '<thought>': '</thought>' };
const heading = /^(?:#{1,6}\s*)?(?:\*\*)?Thinking Process\s*:(?:\*\*)?/i;
// 只处理答复开头的协议式标记；代码块、引用、正文中提到这些词都不删除。
export class OutputFilter {
  constructor(onText = () => {}) { this.onText = onText; this.buffer = ''; this.mode = 'start'; this.reasoning = ''; this.text = ''; this.close = ''; this.filtered = false; }
  emit(text) { this.text += text; this.onText(text); }
  push(text) {
    if (!text) return;
    if (this.mode === 'text') return this.emit(text);
    this.buffer += text;
    if (this.mode === 'start') {
      const s = this.buffer.trimStart(), lower = s.toLowerCase();
      const open = Object.keys(tags).find(t => lower.startsWith(t));
      if (open) { this.close = tags[open]; this.buffer = s.slice(open.length); this.mode = 'tag'; this.filtered = true; }
      else if (heading.test(s)) { this.mode = 'preamble'; this.filtered = true; }
      else if (s.length < 96 && (Object.keys(tags).some(t => t.startsWith(lower)) || 'thinking process:'.startsWith(lower.replace(/^(?:#{1,6}\s*)?(?:\*\*)?/, '')))) return;
      else { this.mode = 'text'; const held = this.buffer; this.buffer = ''; this.emit(held); return; }
    }
    if (this.mode === 'tag') {
      const index = boundaryOutsideCode(this.buffer, this.close);
      if (index >= 0) {
        this.reasoning += this.buffer.slice(0, index); const rest = this.buffer.slice(index + this.close.length).trimStart();
        this.buffer = ''; this.mode = 'start'; this.push(rest);
      }
    } else if (this.mode === 'preamble') {
      const match = /(?:^|\n)[ \t]*(?:#{1,6}[ \t]*)?(?:\*\*)?(?:Final Answer|Final Response|最终答复|最终回答)[ \t]*:(?:\*\*)?[ \t]*\n?/im.exec(this.buffer);
      if (match && boundaryOutsideCode(this.buffer, match[0]) === match.index) {
        this.reasoning += this.buffer.slice(0, match.index); const rest = this.buffer.slice(match.index + match[0].length);
        this.buffer = ''; this.mode = 'text'; this.emit(rest);
      }
    }
  }
  finish(hasTools = false, incomplete = false) {
    if (this.mode === 'start' && this.buffer) { const rest = this.buffer; this.buffer = ''; this.mode = 'text'; this.emit(rest); }
    if (this.mode === 'tag' || this.mode === 'preamble') {
      this.reasoning += this.buffer; this.buffer = '';
      if (!hasTools && !incomplete) throw new GatewayError(502, '上游只返回了推理内容，缺少可安全显示的最终答复，请重试', 'reasoning_without_answer');
    }
  }
}
function boundaryOutsideCode(text, marker) {
  let fence = '', inline = false;
  for (let i = 0; i < text.length; i++) {
    if ((i === 0 || text[i - 1] === '\n') && /^[ \t]*(`{3,}|~{3,})/.test(text.slice(i))) {
      const match = /^[ \t]*(`{3,}|~{3,})/.exec(text.slice(i));
      if (!fence) fence = match[1][0]; else if (fence === match[1][0]) fence = '';
      i += match[0].length - 1; continue;
    }
    if (fence) continue;
    if (text[i] === '`') inline = !inline;
    if (!inline && text.slice(i, i + marker.length).toLowerCase() === marker.toLowerCase()) return i;
  }
  return -1;
}
export function contentParts(message) {
  const marked = message.thought === true || message.extra_content?.google?.thought === true;
  const separate = message.reasoning_content ?? message.reasoning ?? '';
  let text = '', reasoning = typeof separate === 'string' ? separate : '';
  for (const part of typeof message.content === 'string' ? [{ type: 'text', text: message.content }] : message.content ?? []) {
    if (marked || part.thought === true || ['thinking', 'reasoning', 'reasoning_text'].includes(part.type)) reasoning += part.text ?? part.thinking ?? '';
    else if (!part.type || ['text', 'output_text'].includes(part.type)) text += part.text ?? '';
  }
  return { text, reasoning };
}
