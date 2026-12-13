import assert from 'node:assert/strict';
import path from 'node:path';
import {ConversationApplication} from '../src/application/conversations.mjs';
import {ledgerTools} from '../src/application/ledger-tools.mjs';
import {Store} from '../src/infrastructure/store.mjs';
import {callReply, reply, seedLibraryMembers} from './accept.mjs';

const route = '/api/v2/conversations/default';

function fixture(directory, filename, settings, transport, participants) {
  const databasePath = path.join(directory, filename);
  const store = new Store(databasePath);
  const tools = ledgerTools(null, {actor: 'A'}).map(tool => tool.name);
  const app = new ConversationApplication(store, {...settings, tools, timeout_ms: 5000},
    {databasePath, transport, participants});
  // 成员只能来自 Agent 库：按本用例期望的成员建档并入队（构造函数只用库 id 播种）。
  seedLibraryMembers(app, participants?.length ? participants : ['A', 'B', 'C']);
  return {app, store, post: (resource, body = {}) => app.dispatch('POST', `${route}/${resource}`, body),
    get: resource => app.dispatch('GET', `${route}/${resource}`)};
}

function heldResponse() {
  const started = Promise.withResolvers();
  const result = Promise.withResolvers();
  return {
    started: started.promise,
    finish: result.resolve,
    hold: request => {
      started.resolve(request);
      return result.promise;
    }
  };
}

export async function cancelGenerationTests(stage, test, settings, directory) {
  if (!['all', 'cancel-generation'].includes(stage)) return;
  await test('硬停止：用户新消息推进代次，旧回合不能覆盖替代回合', async () => {
    const old = heldResponse();
    const replacement = heldResponse();
    let calls = 0;
    const {app, store, post, get} = fixture(directory, 'cancel-chat.sqlite', settings, (url, request) => {
      calls += 1;
      if (calls === 3) {
        assert.match(request.body, /只做新目标/);
        return callReply('stop_working', {action: 'stop', reason: '完成'}, 'replacement-stop');
      }
      assert(calls <= 2, '旧回合不得重新执行');
      return (calls === 1 ? old : replacement).hold(request);
    }, ['A']);
    try {
      await post('chat', {text: '旧目标'});
      const oldWork = app.teamService.work;
      const oldRequest = await old.started;
      const before = await get('state');
      assert.deepEqual(before.running, ['A']);
      assert.deepEqual(before.queued, []);
      const stopped = await post('chat', {text: '@all 只做新目标'});
      assert.equal(stopped.stopped.length, 1);
      assert(oldRequest.signal.aborted);
      const currentRequest = await replacement.started;
      assert.match(currentRequest.body, /只做新目标/);
      const newRunState = app.ledger.agentState('A');
      assert.equal(newRunState.state, 'running');
      const oldSession = app.runtime.get(stopped.stopped[0]);
      old.finish(await reply('迟到的旧正式回复')());
      await oldWork;
      assert.deepEqual(app.runtime.get(oldSession.id), oldSession);
      assert.deepEqual(app.ledger.agentState('A'), newRunState);
      assert.deepEqual((await get('state')).running, ['A']);
      assert.deepEqual((await get('state')).queued, []);
      assert.equal((await get('state')).messages.some(message => message.kind === 'speech'), false);
      replacement.finish(callReply('broadcast_to_team', {audience: 'user', text: '当前显式公告'}, 'replacement'));
      await app.waitForTeamWork();
      const state = await get('state');
      assert.equal(state.messages.filter(message => message.kind === 'speech').length, 1);
      assert.match(JSON.stringify(state.messages), /当前显式公告/);
      assert.equal(calls, 3);
      const trace = (await get('trace')).events.filter(event => event.run_id === oldSession.id);
      assert.deepEqual(trace.map(event => event.kind), ['run_started', 'run_cancelled']);
    } finally {
      old.finish(await reply()());
      replacement.finish(await reply()());
      await app.waitForTeamWork();
      store.close();
    }
  });

  await test('普通广播唤醒空闲成员，@A 只中断 A，忙碌成员预装后不重复派发', async () => {
    const oldA = heldResponse();
    const firstB = heldResponse();
    const replacement = heldResponse();
    const seen = [];
    const {app, store, post, get} = fixture(directory, 'cancel-mention.sqlite', settings, (url, request) => {
      const messages = JSON.parse(request.body).messages;
      const body = messages.map(message => message.content).join('\n');
      seen.push(body);
      if (messages.filter(message => message.role === 'user').at(-1)?.content === '初始仅 A') return oldA.hold(request);
      if (body.includes('你是Agent A')) return replacement.hold(request);
      if (!body.includes('定向调整')) return firstB.hold(request);
      return callReply('stop_working', {action: 'stop', reason: '完成'}, 'b-stop');
    }, ['A', 'B']);
    const original = post('run', {agent: 'A', prompt: '初始仅 A'});
    try {
      const requestA = await oldA.started;
      const plain = await post('chat', {text: '补充背景：a@all.example'});
      assert.deepEqual(plain.stopped, []);
      assert.deepEqual(plain.message.targets, ['A', 'B']);
      const requestB = await firstB.started;
      assert(!requestA.signal.aborted);
      const targeted = await post('chat', {text: '@A @A 定向调整'});
      assert.equal(targeted.stopped.length, 1);
      assert(requestA.signal.aborted);
      assert(!requestB.signal.aborted);
      assert.deepEqual(targeted.message.targets, ['A', 'B']);
      const replacementRequest = await replacement.started;
      assert.match(replacementRequest.body, /补充背景/);
      replacement.finish(callReply('stop_working', {action: 'stop', reason: '完成'}, 'a-stop'));
      oldA.finish(await reply()());
      firstB.finish(callReply('broadcast_to_team', {audience: 'user', text: 'B 进度'}, 'b-progress'));
      await original;
      await app.waitForTeamWork();
      assert.equal(seen.filter(body => body.includes('你是Agent B')).length, 2);
      assert(seen.some(body => body.includes('你是Agent B') && body.includes('定向调整')));
      assert.deepEqual((await get('state')).queued, []);
    } finally {
      for (const response of [oldA, firstB, replacement]) response.finish(await reply()());
      await Promise.allSettled([original, app.waitForTeamWork()]);
      store.close();
    }
  });

  await test('硬停止：另一 SQLite 连接停止，已发出的结果保留，旧工具无写入或派发权', async () => {
    const pending = heldResponse();
    const filename = 'cancel-shared.sqlite';
    const runner = fixture(directory, filename, settings, async (url, request) => pending.hold(request));
    const stopper = fixture(directory, filename, settings);
    let capturedTools;
    const prompt = runner.app.runtime.prompt.bind(runner.app.runtime);
    runner.app.runtime.prompt = (id, text, options) => {
      capturedTools = options.extraTools;
      return prompt(id, text, options);
    };
    const run = runner.post('run', {agent: 'A', prompt: '工作'});
    try {
      const request = await pending.started;
      const send = capturedTools.find(tool => tool.name === 'send_message_to_team_member');
      const event = capturedTools.find(tool => tool.name === 'team_event');
      const committed = await event.execute('before-stop', {action: 'create', kind: 'item', title: '已提交的事项'});
      assert.equal(committed.details.ok, true);
      const stopResponse = await stopper.post('stop');
      assert.equal(stopResponse.stopped.length, 1);
      assert.equal(request.signal.aborted, false, '另一连接不会持有原进程的 AbortController');
      assert.equal((await stopper.get('state')).agents.find(agent => agent.agent === 'A').state, 'idle');
      assert.equal((await runner.get('state')).running.length, 0);
      const snapshot = await stopper.get('state');
      const rejected = await send.execute('after-stop', {action: 'send', targets: ['B'], text: '迟到的点对点'});
      assert.equal(rejected.details.code, 'control_stop');
      pending.finish(callReply('team_event', {action: 'create', kind: 'item', title: '迟到的事项'}));
      const result = await run;
      assert.equal(result.status, 'interrupted');
      assert.equal(result.speech, null);
      await runner.app.waitForTeamWork();
      const after = await stopper.get('state');
      assert.deepEqual(after, snapshot);
      assert.deepEqual(after.events.map(entry => entry.title), ['已提交的事项']);
      assert.equal(after.messages.filter(message => message.kind === 'direct').length, 0);
      assert.deepEqual(runner.app.teamService.state().queued, []);
      const trace = (await stopper.get('trace')).events.filter(event => event.run_id === result.session);
      assert.deepEqual(trace.map(event => event.kind), ['run_started', 'run_cancelled']);
    } finally {
      pending.finish(await reply()());
      await run;
      await runner.app.waitForTeamWork();
      runner.store.close();
      stopper.store.close();
    }
  });

  await test('硬停止：聊天 /stop 与 HTTP stop 共用入口且清除待派发工作', async () => {
    const waiting = heldResponse();
    const {app, store, get, post} = fixture(directory, 'cancel-command.sqlite', settings,
      (url, request) => waiting.hold(request));
    try {
      await post('chat', {text: '启动待停队伍', targets: ['A', 'B']});
      const request = await waiting.started;
      const stopped = await post('chat', {text: '/stop'});
      assert.equal(stopped.stopped.length, 1);
      assert(request.signal.aborted);
      const state = await get('state');
      assert.deepEqual(state.running, []);
      assert.deepEqual(state.queued, []);
      assert.equal(state.messages.some(message => JSON.stringify(message).includes('/stop')), false);
    } finally {
      waiting.finish(await reply('停止后返回')());
      await app.waitForTeamWork();
      store.close();
    }
  });
}
