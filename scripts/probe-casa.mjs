import { writeFile, mkdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { loadConfig, makeCredentialResolver } from '../lib/config.mjs';

const dir = process.env.CASA_REPORT_DIR ?? `${homedir()}/Documents/Mac配置资料/2026-11-28-MagPie工具调用兼容`;
await mkdir(dir, { recursive: true, mode: 0o700 });
const configuration = await loadConfig();
const credential = await makeCredentialResolver()(configuration.channels[0], 'gemini-4-carbon', '独立工具探针');
const body = {
  model: 'gemini-4-carbon',
  messages: [{ role: 'user', content: '请调用 compat_echo 一次，payload 填写 magpie-tool-probe-20261128。不要回答正文。' }],
  tools: [{ type: 'function', function: { name: 'compat_echo', description: '回传诊断字符串。', parameters: { type: 'object', properties: { payload: { type: 'string' } }, required: ['payload'], additionalProperties: false } } }],
  tool_choice: { type: 'function', function: { name: 'compat_echo' } },
  max_tokens: 1024,
};
await Promise.all([true, false].map(async stream => {
  const start = Date.now();
  try {
    const res = await fetch(`${credential.baseURL}/chat/completions`, {
      method: 'POST', headers: { ...configuration.channels[0].headers, authorization: `Bearer ${credential.key}`, 'content-type': 'application/json' },
      body: JSON.stringify({ ...body, stream }), signal: AbortSignal.timeout(120_000),
    });
    const text = await res.text();
    await writeFile(`${dir}/casa-chat-${stream ? 'stream' : 'sync'}.txt`, text, { mode: 0o600 });
    console.log(JSON.stringify({ 流式: stream, 状态码: res.status, 毫秒: Date.now() - start, 字节数: Buffer.byteLength(text), 内容类型: res.headers.get('content-type'), 合成探针响应: text.slice(0, 2500) }));
  } catch (e) { console.log(JSON.stringify({ 流式: stream, 错误: e.message, 毫秒: Date.now() - start })); }
}));
