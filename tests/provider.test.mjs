import assert from 'node:assert/strict';
import fs from 'node:fs';
import {createServer} from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import test from 'node:test';
import {config, loadConfig, redactValue} from '../src/infrastructure/config.mjs';
import {assistant, complete, wireRequest} from '../src/infrastructure/provider.mjs';
import {runAgent} from '../src/application/agent.mjs';
import {chatTools} from '../src/prototypes/team-runtime-host/chat-tools.mjs';
import {piCompaction} from '../src/infrastructure/pi.mjs';
import {compactEntries} from '../src/infrastructure/compaction.mjs';
import {ContextHistory} from '../src/application/context-history.mjs';
import {ContextLog} from '../src/infrastructure/context-log.mjs';
import {Store} from '../src/infrastructure/store.mjs';
import {callReply, reply, settingsFor} from './fixtures/chat-completions.mjs';

test('Bash URL credential errors and transcript redaction do not disclose the credential', async () => {
  const command = 'git ls-remote "https://oauth2:fixture-secret@host.test/repo"';
  const bash = chatTools({grantedTools: ['bash'], workspaceRead: true, observed: () => 0, request: async () => {
    throw Object.assign(new Error(command), {code: 'credential_in_url'});
  }}).find(tool => tool.name === 'bash');
  const receipt = await bash.execute('fixture-call', {command});
  assert.equal(receipt.details.code, 'credential_in_url');
  assert(!JSON.stringify(receipt).includes('fixture-secret'));
  assert.deepEqual(redactValue({command}), {command: 'git ls-remote "https://[REDACTED]@host.test/repo"'});
  const publicUrl = 'https://host.test/repo/@path?email=a@b.test';
  assert.equal(redactValue(publicUrl), publicUrl);
});

test('provider dispatcher works with the real fetch transport on loopback', async () => {
  const server = createServer((request, response) => {
    request.resume();
    response.end(JSON.stringify({choices: [{message: {content: 'ok'}, finish_reason: 'stop'}]}));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  process.env.HARNESS_TEST_LOOPBACK_TOKEN = 'fixture';
  try {
    const settings = {...settingsFor(process.cwd()), network: true, credential_ref: 'env:HARNESS_TEST_LOOPBACK_TOKEN',
      base_url: `http://127.0.0.1:${server.address().port}`, retries: 0, timeout_ms: 5000};
    const result = await complete(settings, {messages: [], tools: []});
    assert.equal(result.content[0].text, 'ok');
  } finally {
    delete process.env.HARNESS_TEST_LOOPBACK_TOKEN;
    server.close();
  }
});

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

async function providerTests(test, settings) {
  await test('思考档位按明确模型能力映射请求，不支持值不得静默忽略', () => {
    const model = {...settings, base_url: 'https://api.deepseek.com/v1', model: 'deepseek-flash'};
    const context = {messages: []};
    for (const effort of ['low', 'medium', 'high', 'max']) {
      const request = wireRequest({...model, reasoning_effort: effort}, context);
      assert.equal(request.reasoning_effort, effort);
      assert.deepEqual(request.thinking, {type: 'enabled'});
    }
    assert.deepEqual(wireRequest({...model, reasoning_effort: 'off'}, context).thinking, {type: 'disabled'});
    assert.equal(wireRequest(model, context).thinking, undefined);
    const unified = wireRequest({...model, base_url: 'https://example.com/v1', model: 'any-model', reasoning_effort: 'medium'}, context);
    assert.equal(unified.reasoning_effort, 'medium');
    assert.deepEqual(unified.thinking, {type: 'enabled'});
  });
  await test('read 按现役工具返回区分可解释拒绝与执行失败', async () => {
    for (const [code, status, turns] of [['not_found', 'ended', 2], ['path', 'ended', 2], ['tool_failed', 'error', 1]]) {
      let turn = 0;
      const tools = chatTools({grantedTools: ['read'], workspaceRead: true, observed: () => 0,
        request: async () => { throw Object.assign(new Error(), {code}); }});
      const result = await runAgent({...settings, tools: ['read']}, '读取失败后如实说明', {
        tools,
        transport: async () => ++turn === 1 ?
          callReply('read', {path: 'probe.txt'}, 'read-probe') : reply('无法读取该文件')(),
      });
      assert.equal(result.status, status);
      assert.equal(turn, turns);
      const receipt = result.messages.find(message => message.role === 'toolResult' && message.toolCallId === 'read-probe');
      assert.equal(receipt.details.code, code);
      assert.equal(receipt.details.unknown, status === 'error');
    }
  });
  await test('跨工具回合共享一次恢复额度，第二次截断不得重新压缩或重复工具', async () => {
    const configured = config({...settings, context_window: 12000, max_output: 100, compaction: {
      enabled: true, contextWindow: 12000, reserveTokens: 4000, keepRecentTokens: 1000}});
    let calls = 0;
    let forced = 0;
    let executed = 0;
    const result = await runAgent(configured, '跨回合恢复额度测试', {
      tools: [{...tool('once_probe'), execute: async () => { executed++; return {content: [{type: 'text', text: 'committed'}]}; }}],
      prepareProviderContext: async (context, signal, roles, force) => { if (force) forced++; return context; },
      transport: async () => {
        calls++;
        if (calls === 2) return callReply('once_probe', {}, 'once-after-recovery');
        return {ok: true, json: async () => ({choices: [{finish_reason: 'length', message: {content: 'partial'}}],
          usage: {prompt_tokens: 100, completion_tokens: 2}})};
      },
    });
    assert.equal(result.status, 'error');
    assert.equal(calls, 3);
    assert.equal(forced, 1);
    assert.equal(executed, 1);
  });
  await test('非溢出HTTP错误不触发恢复且正文不进入错误和运行事件', async () => {
    const configured = config({...settings, context_window: 12000, compaction: {
      enabled: true, contextWindow: 12000, reserveTokens: 4000, keepRecentTokens: 1000}});
    for (const status of [400, 413, 422, 429, 500]) {
      let calls = 0;
      let forced = 0;
      const marker = 'PRIVATE_PROVIDER_BODY_FIXTURE';
      const result = await runAgent(configured, '错误正文隔离', {
        prepareProviderContext: async (context, signal, roles, force) => { if (force) forced++; return context; },
        transport: async () => { calls++; return {ok: false, status, text: async () => `${marker}: invalid parameter or service unavailable`}; },
      });
      assert.equal(result.status, 'error');
      assert.equal(calls, 1);
      assert.equal(forced, 0);
      assert(!JSON.stringify(result).includes(marker));
    }
  });
  await test('恢复压缩失败或取消后不再请求模型，截断工具整批仍零执行', async () => {
    const configured = config({...settings, context_window: 12000, max_output: 100, compaction: {
      enabled: true, contextWindow: 12000, reserveTokens: 4000, keepRecentTokens: 1000}});
    for (const mode of ['cancel', 'summary-failure', 'truncated-tools']) {
      let calls = 0;
      let executed = 0;
      const controller = new AbortController();
      const result = await runAgent(configured, 'failure recovery probe', {
        signal: controller.signal,
        tools: [{...tool('write_probe'), execute: async () => { executed++; return {content: []}; }}],
        prepareProviderContext: async (context, signal, roles, force) => {
          if (force && mode === 'cancel') controller.abort();
          if (force && mode === 'summary-failure') throw new Error('summary fixture failure');
          return context;
        },
        transport: async () => {
          calls++;
          return {ok: true, json: async () => ({choices: [{finish_reason: 'length', message: {
            content: 'partial', ...(mode === 'truncated-tools' ? {tool_calls: [toolCall('truncated', 'write_probe', '{}')]} : {})}}],
            usage: {prompt_tokens: 100, completion_tokens: 2}})};
        },
      });
      assert.notEqual(result.status, 'ended', mode);
      assert.equal(calls, 1, mode);
      assert.equal(executed, 0, mode);
    }
  });
  await test('Pi恢复调度限一次，未知用量/正常耗尽不重试，放弃响应不进入历史', async () => {
    const configured = config({...settings, context_window: 12000, max_output: 100, compaction: {
      enabled: true, contextWindow: 12000, reserveTokens: 4000, keepRecentTokens: 1000}});
    const response = (output, content = 'abandoned partial') => ({ok: true, json: async () => ({
      choices: [{finish_reason: 'length', message: {content}}],
      ...(output === undefined ? {} : {usage: {prompt_tokens: 100, completion_tokens: output}})})});
    for (const mode of ['overflow', 'early', 'repeat', 'exhausted', 'unknown', 'http401']) {
      let calls = 0;
      let forced = 0;
      const result = await runAgent(configured, 'recovery probe', {
        prepareProviderContext: async (context, signal, roles, force) => { if (force) forced++; return context; },
        transport: async (url, request) => {
          calls++;
          assert(!request.body.includes('abandoned partial'));
          if (mode === 'http401') return {ok: false, status: 401};
          if (mode === 'overflow' && calls === 1) return {ok: false, status: 400,
            text: async () => 'maximum context length exceeded'};
          if (mode === 'repeat' || calls === 1) return response(mode === 'exhausted' ? 100 : mode === 'unknown' ? undefined : 3);
          return reply('recovered response')();
        },
      });
      const expectedRetry = ['overflow', 'early', 'repeat'].includes(mode);
      assert.equal(calls, expectedRetry ? 2 : 1, mode);
      assert.equal(forced, expectedRetry ? 1 : 0, mode);
      assert.equal(result.status, ['overflow', 'early'].includes(mode) ? 'ended' : 'error', mode);
    }
  });
  await test('provider 保留实际token用量，缺失或非法用量不冒充已知零值', async () => {
    const context = {messages: [{role: 'user', content: [{type: 'text', text: 'usage probe'}], timestamp: 0}]};
    const withUsage = usage => async () => ({ok: true, json: async () => ({
      choices: [{finish_reason: 'length', message: {content: 'partial'}}], usage})});
    const result = await complete(settings, context, undefined, withUsage({prompt_tokens: 100,
      completion_tokens: 7, prompt_cache_hit_tokens: 40}));
    assert.equal(result.usageKnown, true);
    assert.deepEqual([result.usage.input, result.usage.cacheRead, result.usage.output, result.usage.totalTokens], [60, 40, 7, 107]);
    for (const usage of [undefined, {prompt_tokens: -1, completion_tokens: 0}, {prompt_tokens: 10, completion_tokens: '7'}]) {
      const unknown = await complete(settings, context, undefined, withUsage(usage));
      assert.equal(unknown.usageKnown, false);
    }
  });
  await test('自动压缩请求用 token 预算替代字符闸门，个人提示词超额仍拒绝发送', async () => {
    const configured = config({...settings, context_window: 65536, max_context_chars: 1000, compaction: {
      enabled: true, contextWindow: 65536, reserveTokens: 16384, keepRecentTokens: 20000}});
    let calls = 0;
    const transport = async () => { calls++; return reply('done')(); };
    const options = {transport, prepareProviderContext: async context => context};
    const success = await runAgent(configured, 'small token budget text '.repeat(100), options);
    assert.equal(success.status, 'ended');
    assert.equal(calls, 1);
    const denied = await runAgent(configured, 'small request', {...options,
      projectRoleMessages: async () => [{role: 'user', content: [{type: 'text', text: 'role '.repeat(60000)}], timestamp: 0}]});
    assert.equal(denied.status, 'error');
    assert.equal(calls, 1, '超额个人提示词不得发给模型');
    const legacy = await runAgent({...configured, compaction: undefined}, 'small token budget text '.repeat(100), options);
    assert.equal(legacy.status, 'error');
    assert.equal(calls, 1, '未开启压缩时仍执行字符闸门');
  });
  await test('自动压缩预算预留必须覆盖最大输出', () => {
    assert.throws(() => config({...settings, context_window: 65536, max_output: 2048, compaction: {
      enabled: true, contextWindow: 65536, reserveTokens: 1024, keepRecentTokens: 20000}}), {code: 'config'});
    const valid = config({...settings, context_window: 65536, max_output: 2048, compaction: {
      enabled: true, contextWindow: 65536, reserveTokens: 2048, keepRecentTokens: 20000}});
    assert.equal(valid.compaction.reserveTokens, 2048);
  });
  await test('缺省预算和旧关闭配置都启用自动压缩，非法预算拒绝', () => {
    const defaults = config({...settings, context_window: undefined, max_output: undefined,
      compaction: {enabled: false}});
    assert.equal(defaults.context_window, 1_048_576);
    assert.equal(defaults.max_output, 131_072);
    assert.equal(defaults.compaction.enabled, true);
    assert.equal(defaults.compaction.triggerTokens, 128000);
    assert.equal(defaults.compaction.reserveTokens, 1048576 - 128000);
    assert.equal(defaults.compaction.safetyFactor, 1.4);
    assert.deepEqual(config(defaults).compaction, defaults.compaction);
    for (const compaction of [{triggerTokens: 840000}, {triggerTokens: 51999, keepRecentTokens: 20000},
      {safetyFactor: 0.9}, {keepRecentTokens: 100000}, {triggerTokens: 128000, reserveTokens: 131072}]) {
      assert.throws(() => config({...defaults, compaction}), {code: 'config'});
    }
    assert.equal(config({...defaults, context_window: 144000, max_output: 32000, compaction: {}}).compaction.triggerTokens, 112000);
    assert.throws(() => config({...defaults, context_window: 100}), {code: 'config'});
  });
  await test('百万窗口的约 100k 输入按安全系数提前摘要，旧预留量不改变触发点', async () => {
    for (const [compaction, expected] of [[{}, 1], [{safetyFactor: 1}, 0], [{reserveTokens: 920576}, 0],
      [{triggerTokens: 96000, safetyFactor: 1}, 1]]) {
      const configured = config({...settings, context_window: 1048576, compaction});
      let checkpoints = 0;
      const result = await runAgent(configured, 'latest task', {
        messages: [{role: 'user', content: [{type: 'text', text: 'old '.repeat(100000)}], timestamp: 1},
          assistant(settings, {content: 'old reply'})],
        onCompacted: count => { checkpoints += count; },
        tools: [tool('probe')], transport: reply('done'),
      });
      assert.equal(result.status, 'ended', result.error);
      assert.equal(checkpoints, expected);
    }
  });
  await test('实际 Pi 循环自动摘要，后续工具请求保留投影且不重跑工具', async () => {
    const configured = config({...settings, context_window: 12000, compaction: {
      reserveTokens: 4000, keepRecentTokens: 1000}});
    const marker = 'historical marker '.repeat(2000);
    const old = {role: 'user', content: [{type: 'text', text: marker}], timestamp: 1};
    let summaries = 0;
    let checkpoints = 0;
    let executions = 0;
    let requests = 0;
    const result = await runAgent(configured, 'latest task', {
      messages: [old, assistant(settings, {content: 'old reply'})],
      onCompacted: count => { checkpoints += count; },
      tools: [{...tool('probe'), execute: async () => {
        executions++;
        return {content: [{type: 'text', text: 'tool evidence'}]};
      }}],
      transport: async (_url, request) => {
        const wire = checkedWire(request);
        const sent = JSON.stringify(wire.messages);
        if (!wire.tools) {
          summaries++;
          assert(sent.includes('historical marker'));
          return reply('Condensed history')();
        }
        requests++;
        assert(!sent.includes('historical marker'));
        assert(sent.includes('Condensed history'));
        assert(sent.includes('latest task'));
        if (requests === 1) return callReply('probe', {}, 'probe-call');
        assert(wire.messages.some(message => message.role === 'tool' && message.tool_call_id === 'probe-call'));
        return reply('done')();
      },
    });
    assert.equal(result.status, 'ended', result.error);
    assert.deepEqual([summaries, checkpoints, executions, requests], [1, 1, 1, 2]);
    assert(result.messages.some(message => message.content?.[0]?.text === marker));
  });
  await test('自动摘要截断时只扩大摘要预算，完整摘要只提交一次', async () => {
    const configured = config({...settings, context_window: 65536, max_output: 12000,
      length_retry_max_output: 4096, max_context_chars: 10000, compaction: {keepRecentTokens: 1000}});
    const budgets = [];
    let checkpoints = 0;
    const result = await runAgent(configured, 'latest task', {
      messages: [{role: 'user', content: [{type: 'text', text: 'old '.repeat(4000)}], timestamp: 1},
        assistant(settings, {content: 'old reply'})],
      onCompacted: count => { checkpoints += count; },
      tools: [tool('probe')],
      transport: async (_url, request) => {
        const wire = checkedWire(request);
        if (wire.tools) {
          assert.equal(wire.max_tokens, 12000);
          assert.match(request.body, /complete checkpoint/);
          assert.doesNotMatch(request.body, /partial checkpoint/);
          return reply('done')();
        }
        budgets.push(wire.max_tokens);
        return budgets.length === 1 ? choice('length', {content: 'partial checkpoint'}) : reply('complete checkpoint')();
      },
    });
    assert.equal(result.status, 'ended', result.error);
    assert.deepEqual(budgets, [6000, 12000]);
    assert.equal(checkpoints, 1);
  });
  await test('Responses 摘要按单次输出上限扩容，普通重试配置不能压低摘要额度', async () => {
    const entries = ['old '.repeat(4000), 'latest'].map((text, index) => ({
      type: 'message', id: String(index), parentId: index ? '0' : null, timestamp: new Date(index).toISOString(),
      message: {role: 'user', content: [{type: 'text', text}], timestamp: index},
    }));
    for (const output of [131072, 262144, 12001, 1]) {
      const configured = config({...settings, api: 'openai-responses', context_window: 1048576,
        max_output: output, length_retry_max_output: 4096, compaction: {}});
      const budgets = [];
      const transport = async (_url, request) => {
        const wire = JSON.parse(request.body);
        budgets.push(wire.max_output_tokens);
        const truncated = budgets.length === 1;
        return {ok: true, json: async () => ({status: truncated ? 'incomplete' : 'completed',
          incomplete_details: truncated ? {reason: 'max_output_tokens'} : undefined,
          output: [{type: 'message', role: 'assistant', content: [{type: 'output_text', text: truncated ? 'partial' : 'complete'}]}]})};
      };
      const summary = compactEntries(configured, entries, {keepRecentTokens: 5, transport});
      if (output === 1) {
        await assert.rejects(summary, {code: 'compaction_length'});
        assert.deepEqual(budgets, [1]);
      } else {
        assert.equal((await summary).summary, 'complete');
        assert.deepEqual(budgets, [Math.ceil(output / 2), output]);
      }
    }
  });
  await test('摘要按实际请求剩余窗口收紧预算，普通请求仍严格预留输出', async () => {
    const configured = config({...settings, context_window: 12000, max_output: 9000, compaction: {}});
    const context = {messages: [{role: 'user', content: [{type: 'text', text: 'old '.repeat(5000)}]}]};
    const wire = wireRequest(configured, context);
    const remaining = configured.context_window - Math.ceil(Buffer.byteLength(JSON.stringify([wire.messages, wire.tools])) / 4);
    const budgets = [];
    const transport = async (_url, request) => {
      budgets.push(JSON.parse(request.body).max_tokens);
      return choice('length', {content: 'partial'});
    };
    await assert.rejects(complete(configured, context, undefined, transport), {code: 'context_limit'});
    const response = await complete(configured, context, undefined, transport, {summary: true});
    assert.equal(response.stopReason, 'length');
    assert.deepEqual(budgets, [Math.ceil(remaining / 2), remaining]);
    await assert.rejects(complete({...configured, context_window: 4000}, context, undefined, transport,
      {summary: true}), {code: 'context_limit'});
    assert.equal(budgets.length, 2);
  });
  await test('原生 Pi 摘要通过统一 provider，原历史不变且截断摘要拒绝保存', async () => {
    const entries = [
      {type: 'message', id: 'c-user', parentId: null, timestamp: new Date(0).toISOString(),
        message: {role: 'user', content: [{type: 'text', text: 'old conversation '.repeat(200)}], timestamp: 0}},
      {type: 'message', id: 'c-next', parentId: 'c-user', timestamp: new Date(0).toISOString(),
        message: {role: 'user', content: [{type: 'text', text: 'recent request'}], timestamp: 0}},
      {type: 'message', id: 'c-last', parentId: 'c-next', timestamp: new Date(0).toISOString(),
        message: assistant(settings, {content: 'recent answer'})},
    ];
    const original = JSON.stringify(entries);
    let calls = 0;
    const result = await compactEntries(settings, entries, {keepRecentTokens: 5,
      transport: async (url, request) => {
        const wire = checkedWire(request);
        calls++;
        assert.equal(wire.tools, undefined);
        assert(JSON.stringify(wire.messages).includes('old conversation'));
        return reply('## Goal\nfixture checkpoint')();
      }});
    assert(result.summary.includes('fixture checkpoint'));
    const store = new Store(':memory:');
    try {
      const history = new ContextHistory(store, 'agent:A');
      const seeded = structuredClone(entries);
      seeded[0].harnessSnapshot = {prompt: 'old', version: 1};
      history.log.append(seeded);
      new ContextHistory(store, 'agent:B').log.append(seeded);
      const options = {keepRecentTokens: 5, harnessSnapshot: () => ({prompt: 'new', version: 2}),
        transport: reply('## Goal\nmanual checkpoint')};
      const pinned = agent => ContextLog.active(store.database, agent).harnessSnapshot;
      await assert.rejects(history.compact(settings, {...options, beforeCommit() { throw new Error('cancelled'); }}), /cancelled/);
      await assert.rejects(history.compact({...settings, api: 'openai-responses'}, {...options,
        transport: async () => Response.json({error: {message: '密钥欠费', key: 'injected-test-key'}},
          {status: 402, statusText: 'Payment Required'})}), error => {
        assert.equal(error.code, 'http_402');
        assert.match(error.providerDetail, /密钥欠费/);
        assert.doesNotMatch(error.providerDetail, /injected-test-key/);
        return true;
      });
      assert.equal(history.metadata().checkpoint_count, 0);
      assert.equal(pinned('A').version, 1);
      assert.equal((await history.compact(settings, options)).status, 'compacted');
      assert.deepEqual(pinned('A'), options.harnessSnapshot());
      assert.equal(pinned('B').version, 1);
    } finally { store.close(); }
    assert(calls > 0);
    assert.equal(JSON.stringify(entries), original);
    await assert.rejects(compactEntries({...settings, length_retry_max_output: undefined}, entries,
      {keepRecentTokens: 5, transport: async () => choice('length', {content: 'partial checkpoint'})}),
    {code: 'compaction_length'});
    await assert.rejects(compactEntries(settings, entries,
      {keepRecentTokens: 5, transport: async () => choice('stop', {content: ' '})}), {code: 'compaction_empty'});
    assert.equal(JSON.stringify(entries), original);
  });
  await test('Pi1.7压缩准备沿用原生边界，不切断工具结果，阈值和重复压缩守卫一致', async () => {
    const pi = await piCompaction();
    const options = {...pi.DEFAULT_COMPACTION_SETTINGS, keepRecentTokens: 40};
    const entries = [];
    const append = message => entries.push({type: 'message', id: `entry-${entries.length}`,
      parentId: entries.at(-1)?.id ?? null, timestamp: new Date(0).toISOString(), message});
    append({role: 'user', content: [{type: 'text', text: 'old history '.repeat(100)}], timestamp: 0});
    append(assistant(settings, {content: 'old answer'}));
    append({role: 'user', content: [{type: 'text', text: 'recent request'}], timestamp: 0});
    append(assistant(settings, {content: null, tool_calls: [toolCall('compact-call', 'read', '{}')]},
      'tool_calls', new Map([['read', 'read']])));
    append({role: 'toolResult', toolCallId: 'compact-call', toolName: 'read',
      content: [{type: 'text', text: 'result '.repeat(100)}], isError: false, timestamp: 0});
    const original = JSON.stringify(entries);
    const prepared = pi.prepareCompaction(entries, options);
    assert(prepared);
    const kept = entries.findIndex(entry => entry.id === prepared.firstKeptEntryId);
    assert(kept > 0);
    assert.notEqual(entries[kept].message.role, 'toolResult');
    assert.equal(JSON.stringify(entries), original);
    assert.equal(pi.shouldCompact(900, 1000, {...options, reserveTokens: 100}), false);
    assert.equal(pi.shouldCompact(901, 1000, {...options, reserveTokens: 100}), true);
    entries.push({type: 'compaction', id: 'compact-1', parentId: entries.at(-1).id,
      timestamp: new Date(0).toISOString(), summary: 'fixture checkpoint',
      firstKeptEntryId: prepared.firstKeptEntryId, tokensBefore: prepared.tokensBefore});
    assert.equal(pi.prepareCompaction(entries, options), undefined);
  });
  await test('DeepSeek thinking 与工具调用历史完整回传，其他供应商不扩展协议', () => {
    const thinking = assistant(settings, {reasoning_content: 'fixture reasoning', content: null,
      tool_calls: [toolCall('think-tool', 'read', '{}')]}, 'tool_calls', new Map([['read', 'read']]));
    assert.equal(thinking.content[0].type, 'thinking');
    const context = {messages: [system(['read']), thinking]};
    const deepseek = wireRequest({...settings, provider_id: 'deepseek'}, context);
    assert.equal(deepseek.messages[1].reasoning_content, 'fixture reasoning');
    assert.equal(deepseek.messages[1].tool_calls[0].id, 'think-tool');
    const generic = wireRequest({...settings, provider_id: 'generic', base_url: 'https://example.invalid/v1'}, context);
    assert.equal(Object.hasOwn(generic.messages[1], 'reasoning_content'), false);
  });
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
    const retrySettings = {...settings, timeout_ms: 60, length_retry_max_output: 200, retries: 0};
    let admissions = 0;
    const resumed = await complete(retrySettings, context, undefined, async () =>
      admissions === 1 ? choice('length', {content: 'partial'}) : reply('resumed')(), {
      async beforeSend() { if (++admissions === 2) await delay(100); },
    });
    assert.equal(admissions, 2);
    assert.equal(resumed.content[0].text, 'resumed');
    const signals = [];
    await assert.rejects(complete(retrySettings, context, undefined, async (url, options) => {
      signals.push(options.signal);
      if (signals.length === 1) return choice('length', {content: 'partial'});
      await delay(500, undefined, {signal: options.signal});
      return reply()();
    }), {code: 'provider_timeout'});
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
    const fixtureFile = path.join(settings.workspace, 'teamharness.json');
    const {provider_id, base_url, api, credential_ref, network, ...model} = settings;
    const connection = {provider_id, base_url, api, credential_ref};
    fs.writeFileSync(fixtureFile, JSON.stringify({active: 'online', providers: {
      live: {...connection, network: true}, fixture: {...connection, network},
    }, profiles: {
      online: {...model, provider: 'live', max_output: 2048, length_retry_max_output: 4096},
      offline: {...model, provider: 'fixture'},
    }}));
    const live = loadConfig(fixtureFile, 'online');
    assert.equal(live.max_output, 2048);
    assert.equal(live.length_retry_max_output, 4096);
    assert.equal(loadConfig(fixtureFile, 'offline').length_retry_max_output, undefined);
    for (const value of [0, -1, 0.1, '200', 262145, null]) {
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

test('Chat Completions provider contract', async context => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'th-provider-'));
  context.after(() => fs.rmSync(workspace, {recursive: true, force: true}));
  await providerTests((name, run) => context.test(name, run), settingsFor(workspace));
});
