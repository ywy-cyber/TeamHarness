import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {config, loadConfig} from '../src/infrastructure/config.mjs';
import {complete, wireRequest} from '../src/infrastructure/provider.mjs';
import {runAgent} from '../src/application/agent.mjs';
import {callReply, reply} from './accept.mjs';

export function checkedWire(request) {
  const body = JSON.parse(request.body);
  const names = (body.tools || []).map(tool => tool.function.name);
  assert.equal(new Set(names).size, names.length);
  for (const name of names) assert.match(name, /^[A-Za-z0-9_-]{1,64}$/);
  for (const message of body.messages) {
    for (const call of message.tool_calls || []) assert.match(call.function.name, /^[A-Za-z0-9_-]{1,64}$/);
  }
  return body;
}

export function declaredCall(request, description, args, id) {
  const body = checkedWire(request);
  const tool = body.tools.find(candidate => candidate.function.description === description);
  assert(tool, `未声明工具: ${description}`);
  return callReply(tool.function.name, args, id);
}

export function schemaCall(request, args, id) {
  const body = checkedWire(request);
  const matches = (body.tools || []).filter(candidate => {
    const schema = candidate.function.parameters;
    return Object.keys(args).every(key => Object.hasOwn(schema.properties, key)) &&
      (schema.required || []).every(key => Object.hasOwn(args, key));
  });
  assert.equal(matches.length, 1, '回调须唯一匹配实际wire工具schema');
  return callReply(matches[0].function.name, args, id);
}

const tool = name => ({name, description: name, parameters: {type: 'object', properties: {}}});
const system = names => ({role: 'system', content: 'tools', toolsAdded: names.map(tool)});
const choice = (finishReason, message) => ({ok: true,
  json: async () => ({choices: [{finish_reason: finishReason, message}]})});
const toolCall = (id, name, args) => ({id, type: 'function', function: {name, arguments: args}});

export async function providerTests(stage, test, settings) {
  if (stage !== 'P1' && stage !== 'all') return;
  await test('P1 非法 JSON 或输出截断时整批工具零执行、零重试，保留安全错误码', async () => {
    for (const [finishReason, args, code] of [
      ['tool_calls', '{"secret":"opaque-fixture"', 'malformed_tool_arguments'],
      ['tool_calls', '[]', 'malformed_tool_arguments'],
      ['tool_calls', null, 'malformed_tool_arguments'],
      ['length', '{}', 'truncated_tool_call']
    ]) {
      let executions = 0;
      let requests = 0;
      const tools = ['read', 'view'].map(name => ({...tool(name), label: name,
        execute: async () => { executions++; }}));
      const result = await runAgent(settings, 'offline fixture', {tools, transport: async () => {
        requests++;
        return {ok: true, json: async () => ({choices: [{finish_reason: finishReason, message: {
          tool_calls: [{id: 'first', function: {name: 'read', arguments: '{}'}},
            {id: 'second', function: {name: 'view', arguments: args}}]
        }}]})};
      }});
      assert.equal(result.status, 'error');
      assert(result.error.startsWith(`${code}:`));
      assert(!JSON.stringify(result).includes('opaque-fixture'));
      assert.equal(executions, 0);
      assert.equal(requests, 1);
    }
    const limited = await runAgent(settings, 'offline fixture', {transport: async () => ({
      ok: true, json: async () => ({choices: [{finish_reason: 'length', message: {content: 'partial'}}]})
    })});
    assert.equal(limited.status, 'error');
    assert.match(limited.error, /^output_limit:/);
  });
  await test('P1 provider只重试显式length，舍弃整个截断批次且不重放已经执行的工具', async () => {
    const retrySettings = {...settings, max_turns: 3, length_retry_max_output: 175};
    const requests = [];
    const invoked = [];
    const tools = ['read', 'view'].map(name => ({...tool(name), label: name,
      execute: async id => { invoked.push(id); return {content: [{type: 'text', text: 'executed'}]}; }}));
    const result = await runAgent(retrySettings, 'offline fixture', {tools, transport: async (url, options) => {
      const current = checkedWire(options);
      requests.push(current);
      if (requests.length === 1) return callReply('read', {}, 'previous');
      if (requests.length === 2) return choice('length', {content: 'discarded',
        tool_calls: [toolCall('discard-valid', 'read', '{}'), toolCall('discard-broken', 'view', '{')]});
      if (requests.length === 3) {
        assert.deepEqual(invoked, ['previous']);
        assert.deepEqual(current, {...requests[1], max_tokens: 175});
        assert(current.messages.some(message => message.role === 'tool' && message.tool_call_id === 'previous'));
        return callReply('view', {}, 'replacement');
      }
      return reply('done')();
    }});
    assert.equal(result.status, 'ended');
    assert.deepEqual(requests.map(request => request.max_tokens), [100, 100, 175, 100]);
    assert.deepEqual(invoked, ['previous', 'replacement']);
    assert.doesNotMatch(JSON.stringify(result), /discarded|discard-valid|discard-broken/);
  });
  await test('P1 provider纯文本截断可恢复，耗尽和非length非法响应保留错误且整批零执行', async () => {
    const retrySettings = {...settings, length_retry_max_output: 500};
    const partial = {content: null, reasoning_content: 'discarded'};
    const context = {messages: [system([])]};
    const budgets = [];
    const recovered = await complete(retrySettings, context, undefined, async (url, options) => {
      budgets.push(checkedWire(options).max_tokens);
      return budgets.length === 1 ? choice('length', partial) : reply('recovered')();
    });
    assert.deepEqual(budgets, [100, 200]);
    assert.deepEqual(recovered.content, [{type: 'text', text: 'recovered'}]);
    for (const [responses, code] of [
      [[choice('length', partial), choice('length', partial)], 'output_limit'],
      [[choice('length', partial), choice('length', {tool_calls: [toolCall('valid', 'read', '{}')]})],
        'truncated_tool_call'],
      [[choice('tool_calls', {tool_calls: [toolCall('valid', 'read', '{}'),
        toolCall('broken', 'read', '{')]})], 'malformed_tool_arguments'],
      [[choice('length', partial), choice('tool_calls', {tool_calls: [toolCall('broken', 'read', '{')]})],
        'malformed_tool_arguments'],
      [[{ok: false, status: 429}], 'http_429'],
    ]) {
      let requests = 0;
      let executions = 0;
      const tools = [{...tool('read'), label: 'read', execute: async () => { executions++; }}];
      const result = await runAgent(retrySettings, 'offline fixture', {tools,
        transport: async () => responses[requests++]});
      assert.equal(result.status, 'error');
      assert.equal(result.error.split(':')[0], code);
      assert.equal(requests, responses.length);
      assert.equal(executions, 0);
    }
  });
  await test('P1 provider截断重试共享截止时间与取消信号', async () => {
    const context = {messages: [system([])]};
    const retrySettings = {...settings, timeout_ms: 60, length_retry_max_output: 200};
    const signals = [];
    await assert.rejects(complete(retrySettings, context, undefined, async (url, options) => {
      signals.push(options.signal);
      if (signals.length === 1) return choice('length', {content: 'partial'});
      await delay(500, undefined, {signal: options.signal});
      return reply()();
    }), {name: 'AbortError'});
    assert.equal(signals.length, 2);
    assert.equal(signals[0], signals[1]);
    assert.equal(signals[1].reason.name, 'TimeoutError');
    const controller = new AbortController();
    let requests = 0;
    await assert.rejects(complete(retrySettings, context, controller.signal, async () => {
      requests++;
      return {ok: true, json: async () => {
        controller.abort();
        return {choices: [{finish_reason: 'length', message: {content: 'partial'}}]};
      }};
    }), {name: 'AbortError'});
    assert.equal(requests, 1);
  });
  await test('P1 provider截断重试配置仅在线profile开启，拒绝越界与项目覆盖', async () => {
    // 不读本机 configs/teamharness.json（被 gitignore、内容随机器变化），用临时配置验证契约。
    const fixtureDir = fs.mkdtempSync(path.join(os.tmpdir(), 'th-provider-'));
    const fixtureFile = path.join(fixtureDir, 'teamharness.json');
    fs.writeFileSync(fixtureFile, JSON.stringify({active: 'online', profiles: {
      online: {...settings, network: true, max_output: 2048, length_retry_max_output: 4096},
      offline: {...settings},
    }}));
    const live = loadConfig(fixtureFile, 'online');
    assert.equal(live.max_output, 2048);
    assert.equal(live.length_retry_max_output, 4096);
    assert.equal(loadConfig(fixtureFile, 'offline').length_retry_max_output, undefined);
    for (const value of [0, -1, 0.1, '200', 65537, null]) {
      assert.throws(() => config({...settings, length_retry_max_output: value}), /非法 length_retry_max_output/);
    }
    assert.throws(() => config(settings, {length_retry_max_output: 200}), /项目覆盖禁止/);
    let requests = 0;
    const exhausted = await complete({...settings, length_retry_max_output: settings.max_output},
      {messages: []}, undefined, async () => {
        requests++;
        return choice('length', {content: 'partial'});
      });
    assert.equal(exhausted.stopReason, 'length');
    assert.equal(requests, 1);
  });
  await test('P1 provider合法名/非法名/碰撞/长度/保留命名空间双向wire往返', async () => {
    const names = ['read', '-', '0', 'A-0_z', 'a'.repeat(64), 'a'.repeat(65), 'a.b', 'a_b',
      'a/b', 'a b', 'team.open', 'team.reply', 'team.read', '中文工具', 'fn_reserved'];
    const seed = wireRequest(settings, {messages: [system(['a.b'])]}).tools[0].function.name;
    names.push(seed);
    const context = {messages: [system(names)]};
    const request = wireRequest(settings, context);
    const wires = request.tools.map(entry => entry.function.name);
    assert.equal(new Set(wires).size, names.length);
    for (const name of names) {
      const index = names.indexOf(name);
      if (/^[A-Za-z0-9_-]{1,64}$/.test(name) && !name.startsWith('fn_')) assert.equal(wires[index], name);
      const answer = await complete(settings, context, undefined, async (url, options) => {
        assert.equal(url, 'https://example.invalid/v1/chat/completions');
        const body = checkedWire(options);
        assert.deepEqual(body, request);
        return callReply(body.tools[index].function.name, {value: name}, `id-${index}`);
      });
      assert.equal(answer.content[0].name, name);
      assert.deepEqual(answer.content[0].arguments, {value: name});
      assert.equal(answer.content[0].id, `id-${index}`);
    }
    const reordered = wireRequest(settings, {messages: [system([...names].reverse())]});
    assert.deepEqual(reordered.tools.map(entry => entry.function.name).reverse(), wires);
    assert.equal(wires[names.indexOf('a.b')], seed);
    assert.notEqual(wires[names.indexOf(seed)], seed);
    for (const name of names) {
      const alone = wireRequest(settings, {messages: [system([name])]}).tools[0].function.name;
      assert.equal(alone, wires[names.indexOf(name)]);
    }
  });
  await test('P1 provider完整Pi回调/历史tool结果/再请求映射一致且不改内部名', async () => {
    const names = ['team.open', 'team.reply', 'team.read', 'a.b', 'a_b'];
    const invoked = [];
    const requests = [];
    const tools = names.map(name => ({...tool(name), label: name, execute: async (id, args) => {
      invoked.push({name, args});
      return {content: [{type: 'text', text: `result:${name}`}], details: {ok: true}};
    }}));
    const result = await runAgent(settings, 'wire loop', {tools, transport: async (url, options) => {
      const body = checkedWire(options);
      requests.push(body);
      const history = body.messages.filter(message => message.role === 'assistant' && message.tool_calls);
      assert.equal(history.length, invoked.length);
      history.forEach((message, index) => {
        const declaration = body.tools.find(entry => entry.function.description === names[index]);
        assert.equal(message.tool_calls[0].function.name, declaration.function.name);
        assert.equal(message.tool_calls[0].id, `step-${index}`);
        const output = body.messages.find(entry => entry.role === 'tool' && entry.tool_call_id === `step-${index}`);
        assert.equal(output.content, `result:${names[index]}`);
      });
      if (invoked.length === names.length) return reply('done')();
      return declaredCall(options, names[invoked.length], {step: invoked.length}, `step-${invoked.length}`);
    }});
    assert.equal(result.status, 'ended');
    assert.deepEqual(invoked, names.map((name, step) => ({name, args: {step}})));
    assert.deepEqual(result.messages.filter(message => message.role === 'assistant')
      .flatMap(message => message.content.filter(block => block.type === 'toolCall').map(block => block.name)), names);
    assert.equal(requests.length, names.length + 1);
  });
  await test('P1 provider未知/未授权/已删除回调拒绝，重复/空工具名先拒绝', async () => {
    const context = {messages: [system(['team.open', 'read'])]};
    for (const name of ['unknown', 'team.open']) {
      await assert.rejects(complete(settings, context, undefined, async () => callReply(name, {})),
        error => error.code === 'unknown_tool');
    }
    const removed = {messages: [system(['team.open']), {role: 'assistant', content: [
      {type: 'toolCall', id: 'old', name: 'team.open', arguments: {}}]},
    {role: 'toolResult', toolCallId: 'old', content: [{type: 'text', text: 'old result'}]},
    {role: 'system', content: 'removed', toolsRemoved: ['team.open']}]};
    const oldWire = wireRequest(settings, context).tools[0].function.name;
    await assert.rejects(complete(settings, removed, undefined, async (url, options) => {
      const body = checkedWire(options);
      assert.equal(body.tools, undefined);
      assert.equal(body.messages[1].tool_calls[0].function.name, oldWire);
      return callReply(oldWire, {});
    }), error => error.code === 'unknown_tool');
    removed.messages.push(system(['team.open']));
    const restored = await complete(settings, removed, undefined, async (url, options) => {
      const body = checkedWire(options);
      assert.equal(body.tools[0].function.name, oldWire);
      assert.equal(body.messages[1].tool_calls[0].function.name, oldWire);
      return callReply(oldWire, {});
    });
    assert.equal(restored.content[0].name, 'team.open');
    let invoked = false;
    const stopped = await runAgent(settings, 'reject unknown callback', {tools: [{
      ...tool('team.open'), execute: async () => { invoked = true; }
    }], transport: async (url, options) => {
      checkedWire(options);
      return callReply('unknown', {});
    }});
    assert.equal(stopped.status, 'error');
    assert.match(stopped.error, /unknown_tool/);
    assert.equal(invoked, false);
    for (const names of [['read', 'read'], ['']]) {
      let fetched = false;
      await assert.rejects(complete(settings, {messages: [system(names)]}, undefined, async () => {
        fetched = true;
        return reply()();
      }), error => ['tool_name_duplicate', 'tool_name'].includes(error.code));
      assert.equal(fetched, false);
    }
  });
}
