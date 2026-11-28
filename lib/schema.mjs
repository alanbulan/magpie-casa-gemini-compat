import Ajv from 'ajv';
import Ajv2019 from 'ajv/dist/2019.js';
import Ajv2020 from 'ajv/dist/2020.js';
import draft6 from 'ajv/dist/refs/json-schema-draft-06.json' with { type: 'json' };
import { GatewayError, hash, sorted, stable } from './util.mjs';

// 不同草案的 items / prefixItems 等关键字语义不同，不能删掉 $schema 后统一按旧版验证。
const options = { strict: false, allErrors: false, validateFormats: false, addUsedSchema: false };
const draft7 = new Ajv(options).addMetaSchema(draft6);
const compilers = { 'draft-06': draft7, 'draft-07': draft7, '2019-09': new Ajv2019(options), '2020-12': new Ajv2020(options) };
const validators = new Map();
const maps = new Set(['properties', 'patternProperties', '$defs', 'definitions', 'dependentSchemas']);
const lists = new Set(['allOf', 'anyOf', 'oneOf', 'prefixItems']);
const singles = new Set(['items', 'additionalItems', 'additionalProperties', 'contains', 'not', 'if', 'then', 'else', 'propertyNames', 'unevaluatedItems', 'unevaluatedProperties', 'contentSchema']);

export function normalizeSchema(schema) {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) return sorted(schema);
  return sorted(Object.fromEntries(Object.entries(schema).map(([key, value]) => {
    // 只在 Schema 位置转换 Gemini 类型；属性名、const、enum、default 和扩展字段都是业务数据。
    if (key === 'type') return [key, Array.isArray(value) ? value.map(v => typeof v === 'string' ? v.toLowerCase() : v) : typeof value === 'string' ? value.toLowerCase() : value];
    if (maps.has(key) && value && typeof value === 'object' && !Array.isArray(value)) return [key, Object.fromEntries(Object.entries(value).map(([name, child]) => [name, normalizeSchema(child)]))];
    if (lists.has(key) && Array.isArray(value)) return [key, value.map(normalizeSchema)];
    if (singles.has(key)) return [key, Array.isArray(value) ? value.map(normalizeSchema) : normalizeSchema(value)];
    if (key === 'dependencies' && value && typeof value === 'object' && !Array.isArray(value)) return [key, Object.fromEntries(Object.entries(value).map(([name, child]) => [name, Array.isArray(child) ? child : normalizeSchema(child)]))];
    return [key, value];
  })));
}

function dialectOf(schema) {
  if (schema?.$schema === undefined) return 'draft-07';
  if (typeof schema.$schema !== 'string') return 'invalid';
  return /^https?:\/\/json-schema\.org\/(draft-0[67]|draft\/(2019-09|2020-12))\/schema#?$/.exec(schema.$schema)?.slice(1).filter(Boolean).at(-1) ?? 'unsupported';
}

export function compileSchema(schema, label = '工具 JSON Schema') {
  const dialect = dialectOf(schema);
  const fail = (issue, message = `${label} 无效`) => {
    const error = new GatewayError(400, message, issue === 'unsupported_dialect' ? 'unsupported_schema_dialect' : 'invalid_schema');
    error.schemaDiagnostic = { schema_dialect: dialect, schema_issue: issue };
    return error;
  };
  if (dialect === 'unsupported') throw fail('unsupported_dialect', `${label} 声明了暂不支持的版本`);
  if (dialect === 'invalid' || schema === null || schema === undefined || typeof schema !== 'boolean' && (typeof schema !== 'object' || Array.isArray(schema))) throw fail('invalid_definition');
  const key = hash(stable(schema));
  let entry = validators.get(key);
  if (entry) { validators.delete(key); validators.set(key, entry); return entry.validate; }
  const compiler = compilers[dialect];
  // 仅归一化标准草案 URI 的 http/https 与末尾 # 别名；不降级 Schema 语义。
  const compiledSchema = typeof schema === 'object' && schema.$schema ? { ...schema, $schema: dialect.startsWith('draft-') ? `http://json-schema.org/${dialect}/schema#` : `https://json-schema.org/draft/${dialect}/schema` } : schema;
  let validate;
  try {
    validate = compiler.compile(compiledSchema);
    if (validate.$async) throw fail('async_schema', `${label} 不支持异步验证`);
  } catch (error) {
    compiler.removeSchema(compiledSchema);
    if (error instanceof GatewayError) throw error;
    // 不在错误或日志中拼接 Ajv 原始消息，避免暴露定义中的默认值、路径和业务数据。
    throw fail(error?.missingRef ? 'unresolved_reference' : 'invalid_definition');
  }
  entry = { validate, compiler, schema: compiledSchema };
  validators.set(key, entry);
  if (validators.size > 512) {
    const oldest = validators.keys().next().value, expired = validators.get(oldest);
    validators.delete(oldest); expired.compiler.removeSchema(expired.schema);
  }
  return validate;
}
