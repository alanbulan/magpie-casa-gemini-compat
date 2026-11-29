import { GatewayError, hash } from './util.mjs';

const messages = {
  missing_name: '上游返回的工具缺少有效名称',
  undeclared_name: '上游返回了未声明的工具',
  duplicate_id: '上游重复使用了工具调用 ID',
  invalid_arguments_json: '上游返回的工具参数不是完整 JSON',
  schema_mismatch: '上游工具参数不符合声明的结构',
  stream_id_changed: '流式传输中的工具 ID 发生变化',
  invalid_call_shape: '上游工具调用结构无效',
};

// 只记录类别、位置、长度与哈希，不把上游名称、参数或 Ajv 消息写入日志。
export function toolCallError(issue, call, index, schemaError) {
  const error = new GatewayError(502, messages[issue], 'invalid_tool_call');
  error.toolDiagnostic = {
    tool_issue: issue,
    tool_index: index,
    tool_name_hash: typeof call?.name === 'string' ? hash(call.name) : null,
    tool_call_id_hash: typeof call?.id === 'string' ? hash(call.id) : null,
    arguments_bytes: typeof call?.arguments === 'string' ? Buffer.byteLength(call.arguments) : null,
    ...(schemaError ? {
      schema_keyword: schemaError.keyword,
      schema_path_hash: hash(schemaError.schemaPath),
      argument_path_hash: hash(schemaError.instancePath),
    } : {}),
  };
  return error;
}

export function toolDiagnostic(error, tools) {
  const names = tools.map(t => t.name);
  const detail = error.toolDiagnostic;
  return {
    ...detail,
    declared_tool_count: names.length,
    declared_names_hash: hash([...names].sort()),
    declared_tool_index: detail?.tool_name_hash ? names.findIndex(name => hash(name) === detail.tool_name_hash) : -1,
  };
}
