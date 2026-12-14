import assert from 'node:assert/strict';
import path from 'node:path';
import {readFileSync, writeFileSync} from 'node:fs';
import {randomUUID} from 'node:crypto';
import {ConversationApplication} from '../src/application/conversations.mjs';
import {ledgerTools} from '../src/application/ledger-tools.mjs';
import {Store} from '../src/infrastructure/store.mjs';
import {handle, server} from '../src/interfaces/http/server.mjs';
import {seedLibraryMembers} from './accept.mjs';
import {callReply, reply} from './accept.mjs';

const conversations = '/api/v2/conversations';
const marker = 'SYNTHETIC_PRIVATE_TEXT';
const defaultTrace = `${conversations}/default/trace`;
const schema = JSON.parse(readFileSync(new URL('../contracts/trace.schema.json', import.meta.url), 'utf8'));

function assertSafe(history) {
  const definition = schema.$defs.event;
  assert.deepEqual(Object.keys(history).sort(), [...schema.required].sort());
  for (const event of history.events) {
    assert(definition.required.every(field => Object.hasOwn(event, field)));
    assert(Object.keys(event).every(field => Object.hasOwn(definition.properties, field)));
    assert(definition.properties.kind.enum.includes(event.kind));
    if (event.code) assert(definition.properties.code.enum.includes(event.code));
  }
  assert(!JSON.stringify(history).includes(marker));
}

function fixture(directory, name, settings, transport) {
  const databasePath = path.join(directory, `${name}.sqlite`);
  const profile = {...settings, tools: ['read', ...ledgerTools(null, {actor: 'A'}).map(tool => tool.name)]};
  const open = () => {
    const store = new Store(databasePath);
    const app = new ConversationApplication(store, profile, {databasePath, transport});
    seedLibraryMembers(app);
    return {app, store, close() { app.closeConversations(); store.close(); }};
  };
  return open;
}

export async function traceTests(stage, test, settings, directory) {
  if (!['all', 'trace'].includes(stage)) return;
  await test('轨迹：因果链、跨页续读、会话隔离与重开后稳定', async () => {
    writeFileSync(path.join(directory, 'trace-fixture.txt'), marker);
    let turns = 0;
    const open = fixture(directory, 'trace-live', settings, async () => turns++ === 0 ?
      callReply('read', {path: 'trace-fixture.txt'}, marker) : reply(marker)());
    const first = open();
    let route;
    let history;
    try {
      const {id} = await first.app.dispatch('POST', conversations, {title: '轨迹', agents: ['A']});
      route = `${conversations}/${id}/trace`;
      assert.deepEqual(await first.app.dispatch('GET', route), {events: [], next_cursor: 0});
      const run = await first.app.dispatch('POST', `${conversations}/${id}/run`, {agent: 'A', prompt: marker});
      assert.equal(run.status, 'ended');
      const firstPage = await handle(first.app, {method: 'GET', path: `${route}?limit=2`});
      assert.equal(firstPage.status, 200);
      assert.equal(firstPage.body.events.length, 2);
      const secondPage = await first.app.dispatch('GET', `${route}?after=${firstPage.body.next_cursor}&limit=2`);
      history = await first.app.dispatch('GET', route);
      assertSafe(history);
      assert.deepEqual([...firstPage.body.events, ...secondPage.events], history.events);
      assert.deepEqual(history.events.map(event => event.kind),
        ['run_started', 'tool_started', 'tool_finished', 'run_finished']);
      const [root, toolStart, toolEnd, end] = history.events;
      assert(history.events.every(event => event.run_id === run.session && event.agent_id === 'A'));
      assert.deepEqual(history.events.map(event => event.seq), [1, 2, 3, 4]);
      assert.equal(root.run_id, root.step_id);
      assert.equal(root.parent_step_id, null);
      assert.equal(toolStart.parent_step_id, root.step_id);
      assert.equal(toolStart.step_id, toolEnd.step_id);
      assert.equal(toolEnd.tool_name, 'read');
      assert.equal(end.step_id, root.step_id);
      const recent = await new Promise(resolve => {
        const instance = server(first.app, directory);
        const request = Object.assign((async function* () {})(), {method: 'GET',
          url: `${route}?recent=1&limit=2`, headers: {host: '127.0.0.1:8765'}});
        let status;
        instance.emit('request', request, {
          writeHead(value) { status = value; },
          end(body) { resolve({status, body: JSON.parse(body)}); },
        });
      });
      assert.deepEqual(recent, {status: 200, body: {events: history.events.slice(-2), next_cursor: 4}});
      assert.deepEqual(await first.app.dispatch('GET', `${route}?recent=1&after=0&limit=2`), firstPage.body);
      assert.deepEqual(await first.app.dispatch('GET', `${route}?after=4`), {events: [], next_cursor: 4});
      assert.deepEqual(await first.app.dispatch('GET', defaultTrace), {events: [], next_cursor: 0});
      assert.equal((await handle(first.app, {method: 'GET', path: `${route}?limit=201`})).body.error, 'trace_query');
      await assert.rejects(first.app.dispatch('GET', `${route}?after=1&after=2`), {code: 'trace_query'});
      await assert.rejects(first.app.dispatch('GET', `${conversations}/${randomUUID()}/trace`), {code: 'not_found'});
    } finally { first.close(); }
    const reopened = open();
    try { assert.deepEqual(await reopened.app.dispatch('GET', route), history); }
    finally { reopened.close(); }
  });

  await test('轨迹：区分供应商错误、工具参数错误、工具失败、输出触限和用户取消', async () => {
    const malformed = {
      ok: true, json: async () => ({choices: [{message: {tool_calls: [
        {id: 'bad-call', type: 'function', function: {name: 'read', arguments: `{${marker}`}}
      ]}}]})
    };
    const cases = [
      {code: 'provider_error', terminal: 'provider_error',
        responses: [{ok: false, status: 503, json: () => { throw new Error(marker); }}]},
      {code: 'malformed_tool_arguments', terminal: 'malformed_tool_arguments', responses: [malformed]},
      // 参数类型错误可被修复，运行会继续；随后读取受保护的凭据名，确认仍以工具失败收尾。
      {code: 'invalid_tool_arguments', terminal: 'tool_error',
        responses: [callReply('read', {path: 7}), callReply('read', {path: 'tokens.json'})]},
      {code: 'tool_error', terminal: 'tool_error', responses: [callReply('read', {path: 'tokens.json'})]},
      {code: 'output_limit', terminal: 'output_limit',
        responses: [{ok: true, json: async () => ({choices: [{message: {content: marker}, finish_reason: 'length'}]})}]}
    ];
    let entered;
    const providerEntered = new Promise(resolve => { entered = resolve; });
    const openCase = (index, responses) => fixture(directory, `trace-failures-${index}`,
      {...settings, timeout_ms: 1000}, async (url, {signal}) => {
        if (responses.length) return responses.shift();
        entered();
        return new Promise((resolve, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason), {once: true});
        });
      })();
    try {
      for (const [index, item] of cases.entries()) {
        const current = openCase(index, [...item.responses]);
        try {
          const run = await current.app.dispatch('POST', '/api/v2/run', {agent: 'A', prompt: marker});
          assert.equal(run.status, 'error');
          const history = await current.app.dispatch('GET', defaultTrace);
          assertSafe(history);
          const events = history.events.filter(event => event.run_id === run.session);
          assert.equal(events.at(-1).code, item.terminal, item.code);
          assert(events.some(event => event.code === item.code), `${item.code} 应出现在轨迹中`);
          if (item.code === 'malformed_tool_arguments') {
            assert.deepEqual(events.map(event => event.kind), ['run_started', 'run_failed']);
            assert.equal(events.at(-1).tool_name, 'read');
          }
          const failed = events.filter(event => event.kind === 'tool_failed' && event.code === item.code);
          if (failed.length) assert.equal(failed[0].step_id, events[1].step_id);
        } finally { current.close(); }
      }
      const cancel = openCase('cancel', []);
      try {
        const pending = cancel.app.dispatch('POST', '/api/v2/run', {agent: 'A', prompt: marker});
        await providerEntered;
        await cancel.app.dispatch('POST', `${conversations}/default/stop`);
        await pending;
        const history = await cancel.app.dispatch('GET', defaultTrace);
        assertSafe(history);
        assert.equal(history.events.at(-1).kind, 'run_cancelled');
        assert.equal(history.events.at(-1).code, 'user_cancelled');
      } finally { cancel.close(); }
    } finally { /* 每个用例自行关闭 */ }
  });

  await test('轨迹：历史记录回填一次，旧接口与原始记录保持兼容', async () => {
    const open = fixture(directory, 'trace-history', settings);
    const first = open();
    const id = first.app.runtime.session(first.app.settings).id;
    const session = {...first.store.get(`session:${id}`), actor: 'A', status: 'error',
      error: `response: 工具参数不是JSON ${marker}`, messages: [{role: 'user', content: marker}],
      events: [{type: 'agent_start', at: 100}, {type: 'agent_end', at: 101}]};
    first.store.put(`session:${id}`, session);
    const history = await first.app.dispatch('GET', defaultTrace);
    assertSafe(history);
    assert.deepEqual(history.events.map(event => [event.seq, event.kind, event.at, event.code]),
      [[1, 'run_started', 100, undefined], [2, 'run_failed', 101, 'malformed_tool_arguments']]);
    assert.equal(history.events[0].run_id, id);
    assert.deepEqual(first.store.get(`session:${id}`), session);
    assert.deepEqual((await first.app.dispatch('GET', `/api/sessions/${id}`)).messages, session.messages);
    first.close();
    const reopened = open();
    try { assert.deepEqual(await reopened.app.dispatch('GET', defaultTrace), history); }
    finally { reopened.close(); }
  });
}
