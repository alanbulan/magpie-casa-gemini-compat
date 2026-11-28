import Ajv from 'ajv';
import { GatewayError, stable } from './util.mjs';

const ajv = new Ajv({ strict: false, allErrors: false, validateFormats: false });
const validators = new Map();

// 部分兼容站接收 response_format 却不约束生成；静态格式指令与 Schema 一起保持确定性。
export function instructFormat(body) {
  const f = body.response_format;
  if (!f || f.type === 'text') return;
  if (!['json_schema', 'json_object'].includes(f.type)) throw new GatewayError(400, '不支持的结构化输出格式');
  if (f.type === 'json_schema') validateSchema(f.json_schema?.schema);
  const directive = `\n\n输出格式要求：最终答复必须是一个完整 JSON ${f.type === 'json_schema' ? '值' : '对象'}，不要 Markdown 代码围栏、说明文字或额外内容。` + (f.type === 'json_schema' ? `必须满足以下 JSON Schema：\n${stable(f.json_schema.schema)}` : '');
  const system = body.messages[0]?.role === 'system' ? body.messages[0] : null;
  if (!system) body.messages.unshift({ role: 'system', content: directive.trimStart() });
  else if (typeof system.content === 'string') system.content += directive;
  else system.content = [...(system.content ?? []), { type: 'text', text: directive }];
}

function validateSchema(schema) {
  if (schema === undefined) throw new GatewayError(400, 'JSON 输出缺少 Schema');
  const key = stable(schema);
  if (validators.has(key)) return validators.get(key);
  let validate;
  try { validate = ajv.compile(schema); } catch { throw new GatewayError(400, 'JSON 输出 Schema 无效'); }
  if (validators.size >= 256) { validators.clear(); ajv.removeSchema(); }
  validators.set(key, validate); return validate;
}

export function checkStructured(text, format) {
  if (!format || format.type === 'text') return text;
  let plain = text.trim();
  // 只解开完整包裹整个答案的围栏，不从解释或多个 JSON 中猜一个标题。
  const fenced = /^```(?:json)?\s*\r?\n([^]*?)\r?\n```$/i.exec(plain);
  if (fenced) plain = fenced[1].trim();
  let value;
  try { value = JSON.parse(plain); } catch { throw new GatewayError(502, '上游没有返回所要求的完整 JSON', 'invalid_structured_output'); }
  if (format.type === 'json_object' && (!value || typeof value !== 'object' || Array.isArray(value)) || format.type === 'json_schema' && !validateSchema(format.json_schema?.schema)(value)) throw new GatewayError(502, '上游 JSON 不符合所要求的结构', 'invalid_structured_output');
  return plain;
}
