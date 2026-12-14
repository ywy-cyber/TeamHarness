import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {Store} from '../src/infrastructure/store.mjs';
import {Tasks} from '../src/domain/tasks.mjs';
import {Teams} from '../src/domain/team.mjs';
import {Runtime} from '../src/application/runtime.mjs';
import {Application} from '../src/application/api.mjs';
import {taskInput, payload, row} from './coordination.mjs';

const reply = content => async () => ({ok: true, json: async () => ({
  choices: [{message: {content}, finish_reason: 'stop'}]})});

export async function routingTests(stage, test, settings, directory, root) {
  if (!['P6', 'all'].includes(stage)) return;
  const store = new Store(path.join(directory, 'routing.sqlite'));
  const tasks = new Tasks(store);
  const teams = new Teams(store, tasks);
  try {
    await test('P6 类型化路由：群聊、移交、交还用户与用户恢复', () => {
      const task = tasks.create(taskInput({items: [{id: 'I001', independent: true}]}));
      const team = teams.open(task.id, 'A', 'B', 'open',
        payload([row('I001', 'fixture item')]));
      assert.deepEqual(teams.routingState(team.id).next_actor, 'B');
      const auto = teams.userChat(team.id, '自动交给下一棒');
      assert.equal(auto.routing.next_actor, 'B');
      assert.equal(auto.handoff.target, 'B');

      teams.chat(team.id, 'A', 'A的进度');
      const fromA = teams.chatContext(team.id, 'B', 0);
      assert(fromA.messages.some(message => message.content[0].text.includes('A的进度')));
      assert(!teams.chatContext(team.id, 'A', 0).messages
        .some(message => message.content[0].text.includes('A的进度')));

      teams.handoff(team.id, 'A', 'B', '请复核这一版');
      assert.deepEqual(teams.routingState(team.id).next_actor, 'B');
      teams.consumeNextActor(team.id, 'B');
      assert.equal(teams.routingState(team.id).next_actor, null);

      teams.handoff(team.id, 'B', 'user', '需要用户决定风险');
      assert.deepEqual(teams.routingState(team.id), {next_actor: null, last_agent: 'B',
        awaiting_user: true, suspended_by: 'B'});
      assert.throws(() => teams.handoff(team.id, 'A', 'B', '重复接管'), /已在用户/);
      assert.throws(() => teams.handoff(team.id, 'A', 'A', '自移交'), /移交给自己/);
      assert.throws(() => teams.handoff(team.id, 'A', 'C', '未知目标'), /参与者或user/);
      assert.throws(() => teams.chat(team.id, 'C', '非参与者'), /参与者/);

      const resumed = teams.userChat(team.id, '继续，但先补证据');
      assert.equal(resumed.routing.awaiting_user, false);
      assert.equal(resumed.routing.next_actor, 'B');
      assert.equal(resumed.handoff.source, 'user');
      assert.equal(resumed.handoff.target, 'B');
      const forB = teams.chatContext(team.id, 'B', 0);
      assert(forB.messages.some(message => message.content[0].text.includes('继续，但先补证据')));
      assert(forB.messages.some(message => message.content[0].text.includes('user -> B')));

      const broadcast = teams.userChat(team.id, '全员注意', 'all');
      assert.equal(broadcast.handoff, undefined);
      assert.equal(broadcast.routing.next_actor, null);
      const directed = teams.userChat(team.id, '只找A', 'A');
      assert.equal(directed.routing.next_actor, 'A');
      assert.equal(directed.handoff.target, 'A');
    });

    await test('P6 原生team.chat/handoff工具与非法目标回执', async () => {
      const task = tasks.create(taskInput({items: [{id: 'I001', independent: true}]}));
      const team = teams.open(task.id, 'A', 'B', 'open2',
        payload([row('I001', 'fixture item')]));
      const tools = teams.tools(task.id, 'A', 'B');
      assert(tools.some(tool => tool.name === 'team.chat'));
      assert(tools.some(tool => tool.name === 'team.handoff'));
      const chat = tools.find(tool => tool.name === 'team.chat');
      const handoff = tools.find(tool => tool.name === 'team.handoff');
      assert.equal((await chat.execute('call-chat', {text: '原生聊天'})).details.ok, true);
      assert((teams.get(team.id).stream || []).some(message =>
        message.type === 'chat' && message.text === '原生聊天'));
      const bad = await handoff.execute('call-handoff', {target: 'C', reason: '未知目标'});
      assert.equal(bad.details.ok, false);
      assert.equal(bad.details.code, 'handoff');
      assert.equal(teams.routingState(team.id).next_actor, 'B');
    });

    await test('P6 预装聊天上下文实际进入provider请求且排除本人消息', async () => {
      const task = tasks.create(taskInput({items: [{id: 'I001', independent: true}]}));
      const team = teams.open(task.id, 'A', 'B', 'open3',
        payload([row('I001', 'fixture item')]));
      teams.chat(team.id, 'B', 'B的进度');
      const context = teams.chatContext(team.id, 'A', 0);
      assert.equal(context.messages.length, 1);
      let sent;
      store.put('conversation-permission', 'full-access');
      const runtime = new Runtime(store);
      const session = runtime.session(settings);
      const result = await runtime.prompt(session.id, '继续执行', {transport: async (url, request) => {
        sent = JSON.parse(request.body);
        return reply('fixture ok')();
      }, preloaded: context.messages, chatCursor: context.cursor});
      assert.equal(result.status, 'ended');
      assert(sent.messages.some(message => message.role === 'user' && message.content.includes('B的进度')));
      assert.equal(runtime.get(session.id).chatCursor, context.cursor);
    });

    await test('P7 用户群聊API发布消息并恢复交还状态', async () => {
      const apiStore = new Store(path.join(directory, 'routing-api.sqlite'));
      const app = new Application(apiStore, settings, {transport: reply('unused')});
      const task = await app.dispatch('POST', '/api/tasks', taskInput({items: [{id: 'I001', independent: true}]}));
      const team = app.teams.open(task.id, 'A', 'B', 'api-open', payload([row('I001', 'fixture item')]));
      app.teams.handoff(team.id, 'A', 'user', '请用户选择');
      const waiting = await app.dispatch('GET', `/api/team/${team.id}`);
      assert.equal(waiting.routing.awaiting_user, true);
      const result = await app.dispatch('POST', `/api/team/${team.id}/chat`, {text: '按方案一继续'});
      assert.equal(result.message.source, 'user');
      assert.equal(result.routing.awaiting_user, false);
      assert.equal(result.routing.next_actor, 'A');
      await assert.rejects(app.dispatch('POST', `/api/team/${team.id}/chat`, {text: 'x', actor: 'B'}), /字段不合法/);
      const loaded = await app.dispatch('GET', `/api/team/${team.id}`);
      assert(loaded.stream.some(message => message.type === 'chat' && message.source === 'user'));
      apiStore.close();
    });

  } finally {
    store.close();
  }
}
