import assert from 'node:assert/strict';
import {mkdirSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {Application} from '../src/application/api.mjs';
import {ledgerTools} from '../src/application/ledger-tools.mjs';
import {Store} from '../src/infrastructure/store.mjs';
import {callReply, reply, seedPermission} from './accept.mjs';

const tools = ledgerTools(null, {actor: 'A'}).map(tool => tool.name);
const route = '/api/v2';
const hold = () => Promise.withResolvers();

async function barrier(promise) {
  const timer = new AbortController();
  try {
    return await Promise.race([promise, delay(2000, undefined, {signal: timer.signal})
      .then(() => assert.fail('并发屏障未到达'))]);
  } finally {
    timer.abort();
  }
}

function fixture(directory, name, settings, options = {}) {
  const databasePath = path.join(directory, `${name}.sqlite`);
  const store = new Store(databasePath);
  seedPermission(store);
  // Application 默认不再有参与者（成员只能来自 Agent 库），夹具显式给出 A/B/C。
  const app = new Application(store, {...settings, tools, timeout_ms: 5000},
    {participants: ['A', 'B', 'C'], ...options});
  return {app, store, databasePath,
    post: (resource, body) => app.dispatch('POST', `${route}/${resource}`, body)};
}

export async function sessionBroadcastTests(stage, test, settings, directory) {
  if (!['all', 'session-broadcast'].includes(stage)) return;
  await test('派发补位计入仍在执行的成员，四人队伍始终不超过并发上限', async () => {
    const gates = new Map();
    const twoStarted = hold();
    const threeStarted = hold();
    let active = 0;
    let peak = 0;
    let finishing = false;
    const {app, store, post} = fixture(directory, 'dispatch-concurrency-budget', settings, {
      participants: ['A', 'B', 'C', 'D'], maxConcurrency: 2,
      settingsForAgent: agent => ({...settings, tools, model: `limit-${agent}`, timeout_ms: 5000}),
      transport: async (url, request) => {
        const agent = JSON.parse(request.body).model.replace('limit-', '');
        const gate = hold();
        gates.set(agent, gate);
        active += 1;
        peak = Math.max(peak, active);
        if (gates.size >= 2) twoStarted.resolve();
        if (gates.size >= 3) threeStarted.resolve();
        try {
          if (!finishing) await gate.promise;
          return callReply('stop_working', {action: 'stop', reason: '限流验证完成'}, `limit-${agent}`);
        } finally { active -= 1; }
      }});
    try {
      await post('chat', {text: '执行并发容量验证'});
      await barrier(twoStarted.promise);
      assert.equal(gates.size, 2);
      gates.get('A').resolve();
      await barrier(threeStarted.promise);
      await delay(20);
      assert.equal(gates.size, 3, '释放一个名额只能启动一个等待成员');
      assert.equal(peak, 2);
    } finally {
      finishing = true;
      for (const gate of gates.values()) gate.resolve();
      await app.teamService.work;
      store.close();
    }
    assert.equal(gates.size, 4);
    assert.equal(peak, 2);
  });

  await test('会话问候：中英文均并行唤醒全员，每位可运行成员各显式回应一次', async () => {
    const requests = [];
    const status = new Map();
    const chinese = '你们好！';
    const english = 'hello';
    const firstRequests = new Map([chinese, english].map(greeting => [greeting, {agents: new Set(), both: hold()}]));
    const {app, store, post} = fixture(directory, 'greeting-reply', settings, {participants: ['A', 'B', 'C'],
      settingsForAgent: agent => agent === 'A' ? undefined :
        {...settings, tools, model: `fixture-${agent}`, timeout_ms: 5000},
      transport: async (url, request) => {
        const wire = JSON.parse(request.body);
        requests.push(wire);
        const body = wire.messages.map(message => message.content ?? '');
        assert(body.some(text => text.includes('面向用户的所有发言都须调用 broadcast_to_team')));
        const greeting = wire.messages.filter(message => message.role === 'user' &&
          /^\[user #\d+\] /.test(message.content)).at(-1).content.endsWith(english) ? english : chinese;
        const agent = wire.model.replace('fixture-', '');
        const key = `${greeting}:${agent}`;
        const turn = (status.get(key) ?? 0) + 1;
        status.set(key, turn);
        const speech = greeting === english ? `Hello from ${agent}!` : `${agent} 向您问好！`;
        const stop = () => callReply('stop_working', {action: 'stop', reason: '本轮结束'}, `${turn}-stop`);
        if (turn === 1) {
          const first = firstRequests.get(greeting);
          first.agents.add(agent);
          if (first.agents.size === 2) first.both.resolve();
          await barrier(first.both.promise);
          assert(body.some(text => text.includes('问候') && text.includes('audience=user')));
          return greeting === english ? stop() : reply('藏在内部的裸回复')();
        }
        if (turn === 2) {
          assert(body.some(text => greeting === english ? text.includes('greeting_reply_required') :
            text.includes('Harness 内部提醒')));
        }
        const lastTool = wire.messages.filter(message => message.role === 'tool').at(-1);
        if (turn === 2 || lastTool?.content.includes('channel_conflict')) {
          assert(turn <= 3);
          return callReply('broadcast_to_team', {audience: 'user', text: speech}, `${turn}-reply`);
        }
        return stop();
      }});
    try {
      for (const greeting of [chinese, english]) {
        const accepted = await post('chat', {text: greeting});
        assert.deepEqual(accepted.message.targets, ['A', 'B', 'C']);
        await barrier(app.teamService.work);
        assert.deepEqual([...firstRequests.get(greeting).agents].sort(), ['B', 'C']);
      }
      const state = app.teamService.state();
      assert.deepEqual(state.messages.filter(message => message.kind === 'user').map(message => message.body),
        [chinese, english]);
      assert.deepEqual(state.messages.filter(message => message.kind === 'speech')
        .map(({source, body}) => `${source}:${body}`).sort(),
      ['B:B 向您问好！', 'B:Hello from B!', 'C:C 向您问好！', 'C:Hello from C!']);
      assert(requests.every(wire => ['fixture-B', 'fixture-C'].includes(wire.model)));
      assert(state.agents.every(agent => agent.state === 'idle'));
      assert.doesNotMatch(JSON.stringify(state.stream), /藏在内部的裸回复/);
    } finally { await app.teamService.work; store.close(); }
  });

  for (const withSibling of [false, true]) {
    const mode = withSibling ? '同轮重发、停止与普通广播' : '仅冲突工具';
    await test(`公开发言信道：${mode}时冲突工具响应与相关公开发言紧邻`, async () => {
      const bothStarted = hold();
      const publicCommitted = hold();
      const releaseStale = hold();
      const turns = new Map();
      const firstRequests = new Set();
      const receivedWires = new Map();
      const speechA = 'A 的公开答复甲';
      const speechB = 'B 的公开答复乙';
      const repeatedSpeech = 'B 同批过期的第二条公开答复';
      const shared = '本轮另有普通广播';
      const stop = id => callReply('stop_working', {action: 'stop', reason: 'done'}, id);
      const publish = (text, id) => callReply('broadcast_to_team', {audience: 'user', text}, id);
      const {app, store, post} = fixture(directory, `public-channel-${withSibling}`, settings, {
        participants: ['A', 'B'],
        settingsForAgent: agent => ({...settings, tools, model: agent, timeout_ms: 5000}),
        transport: async (url, request) => {
          const wire = JSON.parse(request.body);
          const agent = wire.model;
          const turn = (turns.get(agent) ?? 0) + 1;
          turns.set(agent, turn);
          receivedWires.set(`${agent}:${turn}`, wire.messages);
          if (turn === 1) {
            firstRequests.add(agent);
            if (firstRequests.size === 2) bothStarted.resolve();
            await barrier(bothStarted.promise);
            if (agent === 'A') return publish(speechA, 'a-public');
            await barrier(releaseStale.promise);
            const stale = publish(speechB, 'b-stale');
            if (!withSibling) return stale;
            const response = await stale.json();
            for (const extra of [callReply('view', {query: ''}, 'b-sibling'),
              publish(repeatedSpeech, 'b-stale-repeat'), stop('b-stale-stop')]) {
              const {choices} = await extra.json();
              response.choices[0].message.tool_calls.push(...choices[0].message.tool_calls);
            }
            return {ok: true, json: async () => response};
          }
          if (agent === 'A') {
            publicCommitted.resolve();
            return stop('a-stop');
          }
          if (turn === 2) return publish(speechB, 'b-retry');
          return stop('b-stop');
        }});
      try {
        const accepted = await post('chat', {text: '请完成当前并行工作'});
        assert.equal(accepted.deferred, false);
        await barrier(publicCommitted.promise);
        assert.deepEqual([...firstRequests].sort(), ['A', 'B']);
        assert.deepEqual(app.teamService.state().messages.filter(message => message.kind === 'speech')
          .map(({source, body}) => [source, body]), [['A', speechA]]);
        if (withSibling) app.ledger.appendMessage({kind: 'team_broadcast', source: 'A', targets: ['B'], text: shared});
        releaseStale.resolve();
        await barrier(app.teamService.work);
        const second = receivedWires.get('B:2');
        assert(second, 'B 须在下一次模型请求中收到信道冲突');
        const conflict = second.findIndex(message => message.role === 'tool' && message.tool_call_id === 'b-stale');
        assert(conflict >= 0, 'B 的下一请求须包含冲突工具响应');
        assert.match(second[conflict].content, /channel_conflict/);
        assert.match(second[conflict].content, /信道冲突/);
        const delivered = second[conflict + 1];
        assert.equal(delivered?.role, 'user');
        assert(delivered.content.includes('Agent A 向用户回复'));
        assert(delivered.content.includes(speechA));
        assert.equal(second.filter(message => message.role === 'user' && message.content.includes(speechA)).length, 1);
        if (withSibling) {
          const assistant = second.findIndex(message => message.tool_calls?.some(call => call.id === 'b-stale'));
          assert(assistant >= 0 && assistant < conflict);
          assert.deepEqual(second[assistant].tool_calls.map(call => call.id),
            ['b-stale', 'b-sibling', 'b-stale-repeat', 'b-stale-stop']);
          const results = second.slice(assistant + 1, conflict + 1);
          assert.deepEqual(results.map(message => [message.role, message.tool_call_id]),
            [['tool', 'b-sibling'], ['tool', 'b-stale-repeat'], ['tool', 'b-stale-stop'], ['tool', 'b-stale']]);
          assert.deepEqual(results.filter(message => message.content.includes('channel_conflict'))
            .map(message => message.tool_call_id), ['b-stale']);
          for (const result of results.slice(1, 3)) {
            assert.match(result.content, /已跳过，请先处理本批次的公开发言冲突/);
          }
          assert(second.slice(conflict + 2).some(message => message.role === 'user' && message.content.includes(shared)));
        }
        assert.deepEqual(app.teamService.state().messages.filter(message => message.kind === 'speech')
          .map(({source, body}) => [source, body]), [['A', speechA], ['B', speechB]]);
        assert.deepEqual([...turns.entries()].sort(), [['A', 2], ['B', 3]]);
        assert.equal(receivedWires.get('B:3').filter(message => message.role === 'user' &&
          message.content.includes(speechA)).length, 1);
        for (const [key, body] of [['A:2', speechA], ['B:3', speechB]]) {
          assert(!receivedWires.get(key).some(message => message.role === 'user' && message.content.includes(body)));
        }
        assert(app.teamService.state().agents.every(agent => agent.state === 'idle'));
      } finally { releaseStale.resolve(); await app.teamService.work; store.close(); }
    });
  }

  await test('会话广播：先提交完整花名册及意图，回执不等模型，A/B 在同一屏障到达', async () => {
    const releases = hold();
    const bothStarted = hold();
    const seen = new Set();
    const profiles = Object.fromEntries(['A', 'B', 'C'].map(agent =>
      [agent, {...settings, tools, model: `fixture-${agent}`, timeout_ms: 5000}]));
    const {app, store, databasePath, post} = fixture(directory, 'roster-barrier', settings, {
      settingsForAgent: agent => agent === 'C' ? undefined : profiles[agent],
      transport: async (url, request) => {
        const wire = JSON.parse(request.body);
        assert(wire.messages.some(message => message.role === 'user' &&
          message.content.includes('用户直接向你提问时') && message.content.includes('audience=user')));
        seen.add(wire.model);
        if (seen.size === 2) bothStarted.resolve();
        await releases.promise;
        return reply(wire.model)();
      }
    });
    const observe = new Store(databasePath);
    try {
      const epoch = app.teamService.generation.current();
      const accepted = await barrier(post('chat', {text: 'Hello, can you review this plan?', targets: ['A']}));
      assert.deepEqual(accepted.message.targets, ['A', 'B', 'C']);
      assert.equal(accepted.deferred, false);
      assert.equal(observe.database.prepare("SELECT count(*) AS count FROM ledger_message WHERE kind='user'")
        .get().count, 1);
      assert.deepEqual(observe.database.prepare('SELECT agent FROM team_dispatch WHERE generation=? ORDER BY id')
        .all(epoch).map(row => row.agent), ['A', 'B', 'C']);
      await barrier(bothStarted.promise);
      assert.deepEqual([...seen].sort(), ['fixture-A', 'fixture-B']);
      assert.deepEqual((await post('run', {agent: 'A'})).status, 'busy');
      assert.equal(app.ledger.listMessages().filter(message => message.kind === 'speech').length, 0);
    } finally {
      releases.resolve();
      await app.teamService.work;
      observe.close();
      store.close();
    }
  });

  await test('会话广播：最后一个派发写入失败，代次、消息及此前意图全回滚', async () => {
    const {app, store, post} = fixture(directory, 'roster-rollback', settings);
    try {
      const epoch = app.teamService.generation.current();
      store.database.exec(`CREATE TEMP TRIGGER fixture_dispatch_failure BEFORE INSERT ON team_dispatch
        WHEN NEW.agent='C' BEGIN SELECT RAISE(ABORT, 'fixture insert failure'); END`);
      await assert.rejects(post('chat', {text: '不完整的广播不能提交'}), /fixture insert failure/);
      assert.equal(app.teamService.generation.current(), epoch);
      assert.deepEqual(app.ledger.listMessages(), []);
      assert.deepEqual(app.teamService.dispatches.pending(epoch + 1), []);
    } finally { store.close(); }
  });

  await test('会话广播：忙时按序重试，参与者身份绑定，广播与正式回复隔离，停止无需下一模型轮', async () => {
    const recipientStarted = hold();
    const allowRecipient = hold();
    const workspace = path.join(directory, 'broadcast-workspace');
    mkdirSync(workspace);
    writeFileSync(path.join(workspace, 'AGENTS.md'), 'fixture AGENTS marker');
    const turns = new Map();
    const {app, store, post} = fixture(directory, 'tools-broadcast', {...settings, workspace}, {
      participants: ['A', 'B', 'C'],
      settingsForAgent: agent => agent === 'C' ? undefined :
        {...settings, workspace, tools, model: `fixture-${agent}`, timeout_ms: 5000},
      transport: async (url, request) => {
        const wire = JSON.parse(request.body);
        const turn = (turns.get(wire.model) || 0) + 1;
        turns.set(wire.model, turn);
        const body = request.body;
        assert.match(body, /fixture AGENTS marker/);
        if (wire.model === 'fixture-A') {
          if (turn === 1) {
            await recipientStarted.promise;
            return callReply('broadcast_to_team', {text: 'explicit shared marker'}, 'broadcast-one');
          }
          assert.doesNotMatch(body, /\[team_broadcast/);
          if (turn === 2 || turn === 4) return reply('private final marker')();
          assert(wire.messages.some(message => message.role === 'user' &&
            message.content.includes('Harness 内部提醒')));
          return callReply('broadcast_to_team', {text: 'explicit public marker', audience: 'user'}, 'announce');
        }
        if (turn === 1) {
          recipientStarted.resolve();
          await allowRecipient.promise;
          return callReply('view', {query: ''}, 'continue-recipient');
        }
        assert.match(body, /\[team_broadcast #\d+ A\] explicit shared marker/);
        assert.doesNotMatch(body, /private final marker/);
        return callReply('stop_working', {action: 'stop', reason: '完成工作'}, 'silent-stop');
      }
    });
    const broadcastWritten = hold();
    const append = app.ledger.appendMessage.bind(app.ledger);
    let attempts = 0;
    app.ledger.appendMessage = input => {
      if (input.kind === 'team_broadcast' && ++attempts === 1) {
        throw Object.assign(new Error('fixture SQLITE_BUSY'), {errcode: 5});
      }
      return append(input);
    };
    const recordFinal = app.ledger.putAgentState.bind(app.ledger);
    app.ledger.putAgentState = (agent, patch) => {
      const result = recordFinal(agent, patch);
      if (agent === 'A' && patch.state === 'idle' && attempts === 2) broadcastWritten.resolve();
      return result;
    };
    try {
      const unauthenticated = ledgerTools(app.ledger, {actor: 'A'}).find(tool => tool.name === 'broadcast_to_team');
      assert.equal((await unauthenticated.execute('fake', {text: '伪造'})).details.code, 'permission');
      await barrier(post('chat', {text: 'user before team'}));
      await barrier(broadcastWritten.promise);
      assert.equal(attempts, 2);
      assert.equal(app.ledger.agentState('C').state, 'idle');
      assert.deepEqual(app.ledger.listMessages().map(message => [message.kind, message.source]),
        [['user', 'user'], ['team_broadcast', 'A'], ['speech', 'A']]);
      assert.deepEqual(app.ledger.listMessages()[1].targets, ['B', 'C']);
      assert.equal(app.ledger.preloadBroadcasts('A').messages.length, 0);
      assert.equal(app.ledger.view({query: 'private final marker', agentContext: true}).hits.length, 0);
      assert.equal(app.ledger.view({query: 'private final marker'}).hits.length, 0);
      assert.equal(app.ledger.view({query: 'explicit public marker'}).hits.length, 1);
      assert.match(JSON.stringify(app.teamService.latestSession('A').messages), /private final marker/);
      const visible = await app.dispatch('GET', `/api/sessions/${app.teamService.latestSession('A').id}`);
      assert.doesNotMatch(JSON.stringify(visible.messages), /private final marker|Harness 内部提醒/);
      allowRecipient.resolve();
      await barrier(app.teamService.work);
      assert.equal(app.ledger.agentState('B').state, 'idle');
      assert.equal(app.teamService.latestSession('B').status, 'ended');
      assert.deepEqual([...turns].sort(), [['fixture-A', 4], ['fixture-B', 2]]);
      assert.deepEqual(app.ledger.listMessages().filter(message => message.kind === 'speech')
        .map(message => message.source), ['A']);
    } finally {
      recipientStarted.resolve();
      allowRecipient.resolve();
      await app.teamService.work;
      store.close();
    }
  });

  await test('会话广播：队友可显式读取非正式记录，用户仍可读取原文', async () => {
    const {app, store, post} = fixture(directory, 'peer-transcript', settings);
    const textMessage = (role, text, extra = {}) => ({role, content: [{type: 'text', text}], ...extra});
    const mixed = (text, name, id) => textMessage('assistant', text, {stopReason: 'toolUse',
      content: [{type: 'text', text}, {type: 'toolCall', id, name, arguments: {}}]});
    try {
      const peer = {id: 'peer-run', actor: 'B', created_at: 1, messages: [
        textMessage('assistant', 'EARLIER_FINAL', {stopReason: 'stop'}),
        textMessage('user', '[speech #9] LEGACY_PREFILL_FINAL'),
        textMessage('user', 'peer user input'),
        mixed('intermediate planning', 'team_task', 'step'),
        textMessage('toolResult', 'task evidence', {toolName: 'team_task', toolCallId: 'step'}),
        mixed('intermediate lookup', 'view', 'lookup'),
        textMessage('toolResult', JSON.stringify({hits: [{summary: 'shared evidence'}],
          sessions: [{messages: [{text: 'EMBEDDED_PEER_FINAL'}]}]}), {toolName: 'view', toolCallId: 'lookup'}),
        textMessage('assistant', 'AMBIGUOUS_LEGACY_FINAL'),
        mixed('MIXED_WAIT_PROSE', 'stop_working', 'stop'),
        textMessage('toolResult', 'waiting', {toolName: 'stop_working', toolCallId: 'stop'})
      ]};
      store.put(`session:${peer.id}`, peer);
      app.ledger.appendMessage({kind: 'speech', source: 'B', text: 'EARLIER_FINAL'});
      const view = actor => ledgerTools(app.ledger, {actor, participants: ['A', 'B'],
        sessions: {latest: name => app.teamService.latestSession(name)}}).find(tool => tool.name === 'view');
      const result = await view('A').execute('peer-view', {include_session: ['B']});
      assert.equal(result.details.ok, true);
      const contents = result.content[0].text;
      assert.match(contents, /peer user input/);
      assert.match(contents, /intermediate planning/);
      assert.match(contents, /task evidence/);
      assert.match(contents, /shared evidence/);
      assert.match(contents, /waiting/);
      assert.doesNotMatch(contents, /EARLIER_FINAL|LEGACY_PREFILL_FINAL|EMBEDDED_PEER_FINAL|AMBIGUOUS_LEGACY_FINAL|MIXED_WAIT_PROSE/);
      const own = await view('B').execute('own-view', {include_session: ['B']});
      assert.match(own.content[0].text, /EARLIER_FINAL/);
      const user = await post('view', {include_session: ['B'], query: 'EARLIER_FINAL'});
      assert.match(JSON.stringify(user.sessions), /EARLIER_FINAL/);
      assert.match(JSON.stringify(user.sessions), /AMBIGUOUS_LEGACY_FINAL/);
      assert.equal(user.hits[0].kind, 'speech');
    } finally { store.close(); }
  });

  await test('会话广播：相同毫秒的点对点、共享广播和用户消息按 stream seq 预装', () => {
    const {app, store} = fixture(directory, 'preload-stream-sequence', settings);
    const originalNow = Date.now;
    try {
      Date.now = () => 1700000000000;
      app.ledger.writeStream({kind: 'system', source: 'harness', summary: 'sequence gap'});
      const direct = app.ledger.appendMessage({kind: 'direct', source: 'A', targets: ['B'], text: 'private first'});
      const shared = app.ledger.appendMessage({kind: 'team_broadcast', source: 'A', targets: ['B'], text: 'shared second'});
      const user = app.ledger.userBroadcast({text: 'user third', targets: ['B']});
      assert.equal(new Set([direct, shared, user].map(message => message.created_at)).size, 1);
      const {messages, ...cursors} = app.ledger.preload('B');
      const prefills = messages.map(message => message.content[0].text);
      assert.deepEqual(prefills.filter(body => /private first|shared second|user third/.test(body))
        .map(body => body.match(/private first|shared second|user third/)[0]),
      ['private first', 'shared second', 'user third']);
      assert.deepEqual(app.ledger.preload('B', cursors).messages, []);
    } finally {
      Date.now = originalNow;
      store.close();
    }
  });

  await test('会话广播：同轮先写正文再成功 stop_working 只进入空闲', async () => {
    let calls = 0;
    const {app, store, post} = fixture(directory, 'mixed-stop', settings, {participants: ['A'],
      transport: async () => {
        calls += 1;
        const response = await callReply('stop_working', {action: 'stop', reason: '等下一项'}, 'mixed-stop').json();
        response.choices[0].message.content = 'MIXED_STOP_NOT_FORMAL';
        return {ok: true, json: async () => response};
      }});
    try {
      const result = await post('run', {agent: 'A'});
      assert.equal(calls, 1);
      assert.equal(result.status, 'ended');
      assert.equal(result.speech, null);
      assert.equal(app.ledger.agentState('A').state, 'idle');
      assert.equal(app.ledger.listMessages().some(message => message.kind === 'speech'), false);
      const run = app.runtime.get(result.session);
      assert.equal(run.terminatedBy, 'stop_working');
      assert.match(JSON.stringify(run.messages), /MIXED_STOP_NOT_FORMAL/);
    } finally { store.close(); }
  });

  await test('会话广播：直接聊天只展示显式公告，同轮重发与裸客套不重复展示', async () => {
    const requests = [];
    const {app, store, post} = fixture(directory, 'duplicate-courtesy', settings, {participants: ['A'],
      transport: async (url, request) => {
        requests.push(JSON.parse(request.body).messages);
        if (requests.length <= 2) return callReply('broadcast_to_team',
          {audience: 'user', text: 'one explicit result'}, `announce-${requests.length}`);
        return reply('one explicit result and bare courtesy')();
      }});
    try {
      await post('chat', {text: 'reply directly'});
      await barrier(app.teamService.work);
      assert.equal(requests.length, 4);
      assert.equal(requests[3].filter(message => message.role === 'user' &&
        message.content.includes('Harness 内部提醒')).length, 1);
      const {messages, stream} = app.teamService.state();
      assert.deepEqual(messages.map(entry => entry.body), ['reply directly', 'one explicit result']);
      assert.equal(stream.filter(entry => entry.kind === 'speech').length, 1);
      assert.equal(app.ledger.agentState('A').state, 'idle');
      const session = app.teamService.latestSession('A');
      assert.equal(session.messages.filter(message => message.teamInternal && message.role === 'assistant').length, 2);
      assert.doesNotMatch(JSON.stringify(app.runtime.view(session.id).messages), /bare courtesy|Harness 内部提醒/);
    } finally { store.close(); }
  });

  await test('点对点：空闲收件人立即唤醒，忙碌发送者在同次运行收回复且不额外派发', async () => {
    const senderContinued = hold();
    const releaseSender = hold();
    const recipientDone = hold();
    const requests = [];
    const stop = id => callReply('stop_working', {action: 'stop', reason: 'done'}, id);
    const {app, store, post} = fixture(directory, 'async-direct', settings, {participants: ['A', 'B', 'C'],
      settingsForAgent: agent => ({...settings, tools, model: agent, timeout_ms: 5000}),
      transport: async (url, request) => {
        const wire = JSON.parse(request.body);
        const turn = requests.filter(previous => previous.model === wire.model).length;
        requests.push(wire);
        if (wire.model === 'A') {
          if (turn === 0) return callReply('send_message_to_team_member',
            {action: 'send', targets: ['B'], text: 'private request'}, 'shared-call-id');
          if (turn === 1) {
            senderContinued.resolve();
            await releaseSender.promise;
            return callReply('view', {}, 'a-view');
          }
          const replies = wire.messages.filter(message => message.role === 'user' &&
            message.content.includes('private reply'));
          assert.deepEqual(replies.map(message => message.content.split('\n').at(-1)),
            ['自由信息: private reply 1', '自由信息: private reply 2']);
          return stop('a-stop');
        }
        if (turn === 0) {
          const inbound = wire.messages.find(message => message.role === 'user' &&
            message.content.includes('private request'));
          assert(inbound);
          const messageId = app.ledger.inbox('B')[0].id;
          const responses = await Promise.all(['shared-call-id', 'b-reply-2'].map(async (callId, index) =>
            (await callReply('reply_message', {action: 'reply', message_id: messageId,
              text: `private reply ${index + 1}`}, callId).json()).choices[0].message.tool_calls[0]));
          return {ok: true, json: async () => ({choices: [
            {finish_reason: 'tool_calls', message: {tool_calls: responses}}
          ]})};
        }
        recipientDone.resolve();
        return stop('b-stop');
      }});
    try {
      const generation = app.teamService.generation.current();
      app.teamService.persistDispatch(['A'], {}, generation);
      app.teamService.scheduleDispatch(generation);
      await barrier(Promise.all([senderContinued.promise, recipientDone.promise]));
      assert.equal(app.ledger.agentWait('A'), undefined);
      assert.deepEqual(app.ledger.inbox('A').map(message => message.body), ['private reply 1', 'private reply 2']);
      releaseSender.resolve();
      await barrier(app.teamService.work);
      assert.deepEqual(requests.map(wire => wire.model).sort(), ['A', 'A', 'A', 'B', 'B']);
      assert.equal(app.teamService.latestSession('A').status, 'ended');
      assert.equal(app.teamService.latestSession('B').status, 'ended');
      assert.equal(app.ledger.agentState('A').inbox_cursor, app.ledger.inbox('A').at(-1).seq);
      assert.deepEqual(app.teamService.state().queued, []);
      assert.doesNotMatch(JSON.stringify(app.teamService.state().stream), /private request|private reply/);
      assert.doesNotMatch(JSON.stringify(app.ledger.preload('C')), /private request|private reply/);
      const view = ledgerTools(app.ledger, {actor: 'C', participants: ['A', 'B', 'C'],
        sessions: {latest: name => app.teamService.latestSession(name)}}).find(tool => tool.name === 'view');
      const peer = await view.execute('peer', {include_session: ['A', 'B']});
      assert.equal(peer.details.ok, true);
      assert.doesNotMatch(JSON.stringify(peer), /private request|private reply/);
    } finally { releaseSender.resolve(); await app.teamService.work; store.close(); }
  });

  await test('点对点：末轮来信走持久化补偿，重开恢复且旧回复等待解除，核查等待保留', async () => {
    const recipientStarted = hold();
    const releaseRecipient = hold();
    const stop = id => callReply('stop_working', {action: 'stop', reason: 'done'}, id);
    const requests = [];
    const options = {participants: ['A', 'B', 'C'],
      settingsForAgent: agent => ({...settings, tools, model: agent, timeout_ms: 5000}),
      transport: async (url, request) => {
        const wire = JSON.parse(request.body);
        const turn = requests.filter(previous => previous.model === wire.model).length;
        requests.push(wire);
        if (wire.model === 'B' && turn === 0) {
          recipientStarted.resolve();
          await releaseRecipient.promise;
          return stop('b-old-stop');
        }
        if (wire.model === 'A' && turn === 0) return callReply('send_message_to_team_member',
          {action: 'send', targets: ['B'], text: 'after final request'}, 'send');
        if (wire.model === 'B') assert.equal(wire.messages.filter(message => message.role === 'user' &&
          message.content.includes('after final request')).length, 1);
        return stop(`${wire.model}-stop`);
      }};
    let handle = fixture(directory, 'async-direct-recovery', settings, options);
    try {
      let {app, post} = handle;
      app.teamService.scheduleDispatch = () => {};
      const busyRun = post('run', {agent: 'B'});
      await barrier(recipientStarted.promise);
      assert.equal((await post('run', {agent: 'A'})).status, 'ended');
      assert.equal(app.teamService.state().queued[0][1].inboxSeq, app.ledger.inbox('B')[0].seq);
      releaseRecipient.resolve();
      assert.equal((await busyRun).status, 'ended');
      assert.equal(app.ledger.agentState('B').inbox_cursor, 0);
      const deadline = Date.now() + 10000;
      app.ledger.beginWait('B', 'reply', 'M-0001', deadline);
      app.ledger.putAgentState('B', {state: 'waiting'});
      app.ledger.beginWait('C', 'review', 'R-0001', deadline);
      app.ledger.putAgentState('C', {state: 'waiting'});
      handle.store.close();
      handle = fixture(directory, 'async-direct-recovery', settings, options);
      ({app} = handle);
      app.teamService.recoverDispatch();
      await barrier(app.teamService.work);
      assert.equal(requests.filter(wire => wire.model === 'B').length, 2);
      assert.equal(app.teamService.latestSession('B').status, 'ended');
      assert.equal(app.ledger.agentState('B').inbox_cursor, app.ledger.inbox('B')[0].seq);
      assert.equal(app.ledger.agentWait('B'), undefined);
      assert.equal(app.ledger.agentWait('C').kind, 'review');
      assert.equal(app.ledger.agentState('C').state, 'waiting');
      assert.deepEqual(app.teamService.state().queued, []);
    } finally {
      releaseRecipient.resolve();
      await handle.app.teamService.work;
      if (handle.store.database.isOpen) handle.store.close();
    }
  });
}
