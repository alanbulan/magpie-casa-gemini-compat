import test from 'node:test';
import assert from 'node:assert/strict';
import { gateway, requestBody, makeRequest, frames, completion } from './helpers.mjs';
import { loadConfig } from '../lib/config.mjs';
import { sse } from '../lib/util.mjs';

// 只验证编码，不执行命令。包含 zsh 错误写法也必须原样传递，不能由网关改成另一条命令。
const commands = ['echo ===', 'echo ===OPS; echo ===TEST', "printf '%s\\n' '==='", "printf '%s\\n' '中文 $HOME $(pwd) `pwd` \"双引号\"'", "python3 - <<'PY'\nprint('a\\\\b')\nPY"];
const schema = { type: 'object', properties: { cmd: { type: 'string' }, workdir: { type: 'string' } }, required: ['cmd', 'workdir'], additionalProperties: false };

for (const protocol of ['responses', 'chat', 'anthropic', 'gemini']) for (const track of ['sync', 'stream']) for (const stream of [false, true]) {
  test(`${protocol} 上游${track} 客户端${stream ? 'SSE' : 'JSON'}：五类 shell 参数历史与返回值保持原样`, async () => {
    for (const cmd of commands) {
      const args = { cmd, workdir: '/tmp/工具参数 校验' }, literal = JSON.stringify(args, null, 2);
      const b = { ...requestBody(protocol, stream), _stream: stream };
      if (protocol === 'chat') {
        b.tools = [{ type: 'function', function: { name: 'exec_command', parameters: schema } }];
        b.messages.push({ role: 'assistant', content: null, tool_calls: [{ id: 'history', type: 'function', function: { name: 'exec_command', arguments: literal } }] }, { role: 'tool', tool_call_id: 'history', content: '已完成' });
      } else if (protocol === 'responses') {
        b.tools = [{ type: 'function', name: 'exec_command', parameters: schema }];
        b.input.push({ type: 'function_call', call_id: 'history', name: 'exec_command', arguments: literal }, { type: 'function_call_output', call_id: 'history', output: '已完成' });
      } else if (protocol === 'anthropic') {
        b.tools = [{ name: 'exec_command', input_schema: schema }];
        b.messages.push({ role: 'assistant', content: [{ type: 'tool_use', id: 'history', name: 'exec_command', input: args }] }, { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'history', content: '已完成' }] });
      } else {
        b.tools = [{ functionDeclarations: [{ name: 'exec_command', parameters: schema }] }];
        b.contents.push({ role: 'model', parts: [{ functionCall: { id: 'history', name: 'exec_command', args } }] }, { role: 'user', parts: [{ functionResponse: { id: 'history', name: 'exec_command', response: { result: '已完成' } } }] });
      }
      const cfg = await loadConfig(); cfg.channels[0].track = track; cfg.channels[0].streamVerified = true;
      const g = await gateway(async (_url, init) => {
        const history = JSON.parse(init.body).messages.flatMap(m => m.tool_calls ?? []).find(c => c.id === 'history');
        assert.deepEqual(JSON.parse(history.function.arguments), args);
        if (protocol === 'chat' || protocol === 'responses') assert.equal(history.function.arguments, literal);
        if (track === 'sync') {
          const d = completion(); d.choices[0].message.tool_calls = [{ id: 'out', type: 'function', function: { name: 'exec_command', arguments: literal } }];
          return Response.json(d);
        }
        const split = Math.floor(literal.length / 2);
        return new Response([
          { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'out', function: { name: 'exec_command', arguments: literal.slice(0, split) } }] } }] },
          { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: literal.slice(split) } }] } }] },
          { choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 1000, completion_tokens: 20 } },
        ].map(x => sse('', x)).join('') + 'data: [DONE]\n\n');
      }, cfg);
      const res = await g.handle(makeRequest(protocol, b)); assert.equal(res.status, 200);
      let returned;
      if (stream) {
        const es = frames(await res.text()); assert.equal(es.some(e => e.error || e.type === 'error'), false);
        if (protocol === 'responses') returned = JSON.parse(es.find(e => e.type === 'response.function_call_arguments.done').arguments);
        else if (protocol === 'anthropic') returned = JSON.parse(es.filter(e => e.delta?.type === 'input_json_delta').map(e => e.delta.partial_json).join(''));
        else if (protocol === 'chat') returned = JSON.parse(es.flatMap(e => e.choices ?? []).flatMap(c => c.delta?.tool_calls ?? []).map(c => c.function?.arguments ?? '').join(''));
        else returned = es.flatMap(e => e.candidates ?? []).flatMap(c => c.content?.parts ?? []).find(p => p.functionCall).functionCall.args;
      } else {
        const d = await res.json();
        if (protocol === 'responses') returned = JSON.parse(d.output.find(v => v.type === 'function_call').arguments);
        else if (protocol === 'chat') returned = JSON.parse(d.choices[0].message.tool_calls[0].function.arguments);
        else if (protocol === 'anthropic') returned = d.content.find(v => v.type === 'tool_use').input;
        else returned = d.candidates[0].content.parts.find(v => v.functionCall).functionCall.args;
      }
      assert.deepEqual(returned, args);
    }
  });
}
