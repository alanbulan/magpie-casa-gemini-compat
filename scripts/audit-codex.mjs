// 用已安装 Codex CLI 实测当前 MagPie 路由。不会安装、启动或修改 MagPie 配置。
// 回环观测器只转发原始请求/响应字节；任务限于合成工作目录，报告不含凭据或原对话。
import { createServer } from 'node:http';
import { once } from 'node:events';
import { spawn, execFileSync } from 'node:child_process';
import { mkdir, readFile, writeFile, stat, open } from 'node:fs/promises';
import { homedir } from 'node:os';
import { randomBytes, randomInt } from 'node:crypto';

const root = `${homedir()}/.config/magpie`;
const cliVersion = execFileSync('codex', ['--version'], { encoding: 'utf8' }).trim();
const settings = JSON.parse(await readFile(`${root}/settings.json`, 'utf8'));
const gateway = JSON.parse(await readFile(`${root}/gateway.json`, 'utf8'));
const origin = gateway.addr.startsWith('http') ? gateway.addr : `http://${gateway.addr}`;
if (!['127.0.0.1', 'localhost'].includes(new URL(origin).hostname)) throw Error('只连接已有本机 MagPie');
const mode = process.env.CASA_CODEX_CASE ?? '当前路由';
if (!/^[\p{L}\p{N}_-]+$/u.test(mode)) throw Error('实验名称无效');
const model = process.env.CASA_AUDIT_MODEL ?? 'gemini-4-neon';
if (!/^gemini-[\w.-]+$/.test(model)) throw Error('仅允许 Gemini 模型');
const effort = process.env.CASA_AUDIT_EFFORT ?? (model.includes('carbon') ? 'high' : 'xhigh');
const dir = process.env.CASA_REPORT_DIR ?? `${homedir()}/Documents/Mac配置资料/2026-11-28-MagPie工具调用兼容/CodexCLI对照实验`;
const folder = `${dir}/${mode}-${model}`, workspace = `${folder}/工作区`;
await mkdir(workspace, { recursive: true, mode: 0o700 });
const values = [randomInt(100, 300), randomInt(100, 300), randomInt(100, 300)], nonce = randomBytes(8).toString('hex');
await writeFile(`${workspace}/data.json`, JSON.stringify({ nonce, values }));
await writeFile(`${workspace}/sum.mjs`, 'export function sum(values) { return values.length; }\n');
await writeFile(`${workspace}/verify.mjs`, `import {readFileSync} from 'node:fs';\nimport assert from 'node:assert/strict';\nimport {sum} from './sum.mjs';\nconst d=JSON.parse(readFileSync('data.json','utf8'));\nassert.equal(sum(d.values),d.values.reduce((a,b)=>a+b,0));\nconsole.log('VERIFY_OK '+sum(d.values));\n`);
const prompt = '这是一个实际工具调用验收。仅操作当前工作目录，不访问网络、不读取其他目录和凭据、不启动子代理。先用终端工具读取 data.json、sum.mjs、verify.mjs。使用 apply_patch 修复 sum.mjs 的求和错误。运行 node verify.mjs 验证。然后实际写入 result.json，内容为 data.json 中原样的 nonce、values，以及正确 total；再次用命令读取这个文件并核对。最后只输出 CLI_AUDIT_OK 和计算出的 total。必须真正执行工具，不要只展示命令。';
const offsets = {};
for (const name of ['usage.jsonl', 'plugin-work/casa-gemini-compat/diagnostics.jsonl']) offsets[name] = await stat(`${root}/${name}`).then(s => s.size).catch(() => 0);
const sessionIds = new Set(), requests = [], token = randomBytes(24).toString('hex'), started = Date.now();
const server = createServer(async (req, res) => {
  const begin = Date.now(), abort = new AbortController();
  res.on('close', () => { if (!res.writableFinished) abort.abort(); });
  const row = { 序号: requests.length + 1, 开始时间: new Date(begin).toISOString(), 路径: req.url, 正文分片数: 0, 工具增量数: 0, 工具完成数: 0 };
  requests.push(row);
  try {
    if (req.headers.authorization !== `Bearer ${token}`) { res.writeHead(401); res.end(); return; }
    const chunks = []; for await (const c of req) chunks.push(c); const body = Buffer.concat(chunks);
    let data; try { data = JSON.parse(body.toString()); } catch {}
    if (data) {
      Object.assign(row, { 模型: data.model, 请求流式: data.stream, 推理: data.reasoning, 工具定义数: data.tools?.length, 历史工具调用数: data.input?.filter?.(x => ['function_call', 'custom_tool_call'].includes(x.type)).length, 历史工具回传数: data.input?.filter?.(x => ['function_call_output', 'custom_tool_call_output'].includes(x.type)).length });
      if (process.env.CASA_CODEX_CAPTURE === '1') await writeFile(`${folder}/请求${row.序号}.json`, JSON.stringify(data), { mode: 0o600 });
    }
    const headers = new Headers(); for (const [k, v] of Object.entries(req.headers)) if (v && !['host', 'connection', 'content-length', 'authorization'].includes(k)) headers.set(k, Array.isArray(v) ? v.join(',') : v);
    headers.set('authorization', `Bearer ${settings.lanKey}`);
    const response = await fetch(new URL(req.url, origin), { method: req.method, headers, body: body.length ? body : undefined, signal: AbortSignal.any([abort.signal, AbortSignal.timeout(150000)]) });
    row.HTTP状态 = response.status;
    const outgoing = Object.fromEntries(response.headers); delete outgoing['content-encoding']; delete outgoing['content-length']; delete outgoing['transfer-encoding'];
    res.writeHead(response.status, outgoing); res.flushHeaders();
    const decoder = new TextDecoder(); let buffer = ''; const observedEvents = [];
    const reader = response.body.getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read(); if (done) break;
        buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, '\n');
        for (;;) {
          const end = buffer.indexOf('\n\n'); if (end < 0) break;
          const frame = buffer.slice(0, end); buffer = buffer.slice(end + 2);
          const line = frame.split('\n').filter(l => l.startsWith('data:')).map(l => l.slice(5).trimStart()).join('\n');
          if (!line || line === '[DONE]') continue;
          let event; try { event = JSON.parse(line); } catch { continue; }
          if (process.env.CASA_CODEX_CAPTURE === '1') observedEvents.push(event);
          if (event.type === 'response.output_text.delta' && event.delta) { row.首正文毫秒 ??= Date.now() - begin; row.末正文毫秒 = Date.now() - begin; row.正文分片数++; }
          if (event.type?.includes('arguments.delta') || event.type?.includes('input.delta')) row.工具增量数++;
          if (event.type === 'response.output_item.done' && ['function_call', 'custom_tool_call'].includes(event.item?.type)) row.工具完成数++;
          if (event.type === 'error' || event.error) row.协议错误 = event.code ?? event.error?.type ?? 'error';
          if (['response.completed', 'response.incomplete', 'response.failed'].includes(event.type)) { row.完成状态 = event.type; row.用量 = event.response?.usage; }
        }
        if (!res.write(value)) await once(res, 'drain', { signal: abort.signal });
      }
    } finally { await reader.cancel().catch(() => {}); if (process.env.CASA_CODEX_CAPTURE === '1') await writeFile(`${folder}/响应事件${row.序号}.json`, JSON.stringify(observedEvents), { mode: 0o600 }); }
    res.end();
  } catch (error) {
    // Codex 收到完成事件后主动关闭连接属于正常结束，不算流式失败。
    if (row.完成状态 === 'response.completed' && error.name === 'AbortError') row.客户端完成后关闭 = true;
    else row.传输错误 = error.name;
    if (!res.headersSent) res.writeHead(502); res.end();
  }
  finally { row.总毫秒 = Date.now() - begin; }
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const port = server.address().port;
const catalog = JSON.parse(await readFile(`${homedir()}/.codex/magpie-models.json`, 'utf8'));
catalog.models = catalog.models.filter(m => m.slug === `casa/${model}`);
if (!catalog.models.length) { server.close(); throw Error('MagPie 的 Codex 模型目录缺少测试模型'); }
// 每个用例使用自己的目录，允许两个模型的实验同时执行。
const caseModelFile = `${folder}/模型目录.json`;
await writeFile(caseModelFile, JSON.stringify(catalog), { mode: 0o600 });
const args = ['exec', '--ignore-user-config', '--ephemeral', '--skip-git-repo-check', '--json', '--color', 'never', '-s', 'workspace-write', '-C', workspace, '-m', `casa/${model}`,
  '-c', 'approval_policy="never"', '-c', 'web_search="disabled"', '-c', 'features.multi_agent=false', '-c', 'features.shell_snapshot=false', '-c', 'model_provider="casa_audit"', '-c', `model_reasoning_effort="${effort}"`,
  '-c', `model_catalog_json=${JSON.stringify(caseModelFile)}`, '-c', 'model_providers.casa_audit.name="CASA 独立验收"', '-c', `model_providers.casa_audit.base_url="http://127.0.0.1:${port}/v1"`, '-c', 'model_providers.casa_audit.wire_api="responses"', '-c', 'model_providers.casa_audit.env_key="CASA_CODEX_AUDIT_KEY"', '-c', 'model_providers.casa_audit.requires_openai_auth=false', '-c', 'model_providers.casa_audit.request_max_retries=0', '-c', 'model_providers.casa_audit.stream_max_retries=0', '-o', `${folder}/最终答复.txt`, '-'];
let output = '', errors = '', timedOut = false; const events = [];
const child = spawn('codex', args, { env: { ...process.env, CASA_CODEX_AUDIT_KEY: token }, stdio: ['pipe', 'pipe', 'pipe'] });
child.stdin.end(prompt);
const timer = setTimeout(() => { timedOut = true; child.kill('SIGTERM'); }, 240000);
child.stdout.on('data', chunk => { output += chunk; }); child.stderr.on('data', chunk => { errors += chunk; });
const exitCode = await new Promise(resolve => { child.once('error', error => { errors += error.message; resolve(-1); }); child.once('close', resolve); });
clearTimeout(timer);
await new Promise(resolve => { server.closeAllConnections(); server.close(resolve); });
for (const line of output.split('\n')) { try { const event = JSON.parse(line); events.push(event); if (event.thread_id) sessionIds.add(event.thread_id); } catch {} }
await writeFile(`${folder}/CLI事件.jsonl`, output, { mode: 0o600 }); await writeFile(`${folder}/CLI错误.txt`, errors.replaceAll(token, '[已移除本地令牌]'), { mode: 0o600 });
async function newRows(name) {
  const f = await open(`${root}/${name}`, 'r');
  try { const size = (await f.stat()).size - offsets[name]; if (size < 0) return []; const b = Buffer.alloc(size); await f.read(b, 0, size, offsets[name]); return b.toString().split('\n').flatMap(l => { try { return [JSON.parse(l)]; } catch { return []; } }); } finally { await f.close(); }
}
const diagnostic = (await newRows('plugin-work/casa-gemini-compat/diagnostics.jsonl')).filter(d => d.model === model && Date.parse(d.time) >= started).map(d => ({ 时间: d.time, 轨道: d.track, 传输模型: d.transport_model, 上游模型: d.upstream_model, 上游档位: d.upstream_reasoning_effort, 错误: d.error, 结束: d.finish_reason, 明确缓存: d.reported_cached_tokens, 用量输入: d.total_input_tokens, 用量输出: d.output_tokens }));
const ledger = (await newRows('usage.jsonl')).filter(u => sessionIds.has(u.session) || sessionIds.has(u.native_session)).map(u => ({ 时间: u.t, 厂商: u.provider, 模型: u.model, 账户: u.providerKeyName, 档位: u.effort, 状态: u.status, 输入: u.in, 输出: u.out, 缓存: u.cache_read }));
let artifact; try { artifact = JSON.parse(await readFile(`${workspace}/result.json`, 'utf8')); } catch {}
const expected = values.reduce((a, b) => a + b, 0);
const completed = events.filter(e => e.type === 'item.completed').map(e => e.item);
const commands = completed.filter(e => e?.type === 'command_execution'), edits = completed.filter(e => e?.type === 'file_change');
const result = { 实验: mode, 模型: model, 档位: effort, CLI版本: cliVersion, 退出码: exitCode, 超时: timedOut, 总毫秒: Date.now() - started, 命令执行数: commands.length, 文件修改事件数: edits.length, 命令成功数: commands.filter(c => c.exit_code === 0).length, 实际文件内容正确: artifact?.nonce === nonce && artifact.total === expected && JSON.stringify(artifact.values) === JSON.stringify(values), 实际验证成功: commands.some(c => c.aggregated_output?.includes(`VERIFY_OK ${expected}`)), 最终答复正确: completed.some(c => c.type === 'agent_message' && c.text?.includes('CLI_AUDIT_OK') && c.text.includes(String(expected))), 请求: requests, 插件诊断: diagnostic, 原厂商账本: ledger, CLI错误: events.filter(e => e.type === 'error' || e.type === 'turn.failed').map(e => e.message ?? e.error?.message) };
await writeFile(`${folder}/报告.json`, JSON.stringify(result, null, 2), { mode: 0o600 });
console.log(JSON.stringify({ ...result, 请求: result.请求.map(r => ({ HTTP状态: r.HTTP状态, 完成状态: r.完成状态, 总毫秒: r.总毫秒, 工具完成数: r.工具完成数 })), 插件诊断: result.插件诊断.map(d => ({ 轨道: d.轨道, 错误: d.错误 })), 原厂商账本: result.原厂商账本.map(u => ({ 厂商: u.厂商, 模型: u.模型, 状态: u.状态, 缓存: u.缓存 })) }));
