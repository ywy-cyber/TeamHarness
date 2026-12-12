import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {Store} from '../src/infrastructure/store.mjs';
import {Application} from '../src/application/api.mjs';

function source(root, ...parts) {
  return fs.readFileSync(path.join(root, 'src/interfaces/web', ...parts), 'utf8');
}

export async function controlUiTests(stage, test, settings, directory, root) {
  if (!['all', 'P7'].includes(stage)) return;

  await test('P7/F02 聊天原语入口：动态成员、建任务、结项走 /api/v2/chat', async () => {
    const store = new Store(path.join(directory, 'control-ui.sqlite'));
    try {
      const app = new Application(store, settings, {participants: ['A', 'B', 'C']});
      const added = await app.dispatch('POST', '/api/v2/chat', {text: '/add_agent @D'});
      assert.equal(added.kind, 'add_agent');
      let state = await app.dispatch('GET', '/api/v2/state');
      assert.deepEqual(state.participants, ['A', 'B', 'C', 'D']);

      const created = await app.dispatch('POST', '/api/v2/chat', {text: '/new_task 核对界面 @A @B'});
      assert.equal(created.kind, 'new_task');
      state = await app.dispatch('GET', '/api/v2/state');
      const task = state.tasks.find(entry => entry.title === '核对界面');
      assert(task, '聊天原语未建立任务');
      assert.equal(task.owner, 'A');
      assert.deepEqual(task.participants, ['A', 'B']);

      const closed = await app.dispatch('POST', '/api/v2/chat',
        {text: `/satisfy_task ${task.id} 界面证据`});
      assert.equal(closed.kind, 'satisfy_task');
      state = await app.dispatch('GET', '/api/v2/state');
      assert.equal(state.tasks.find(entry => entry.id === task.id).status, 'done');
      assert.equal(state.tasks.find(entry => entry.id === task.id).close_evidence, '界面证据');
      assert(state.stream.some(entry => entry.kind === 'task_closed' && entry.task_id === task.id));
    } finally {
      store.close();
    }
  });

  await test('P7 用户界面：单聊天入口、轮询签名去重、无旧弹窗', async () => {
    const composer = source(root, 'components/harness/composer.tsx');
    assert(composer.includes('/new_task'));
    assert(composer.includes('onKeyDown'));
    assert(!composer.includes('id="targets"') && !composer.includes('id="modal"'));
    const api = source(root, 'lib/harness-api.ts');
    assert(api.includes('v2/conversations/${encodeURIComponent(sessionId)}'));
    assert(api.includes('${prefix}/chat'));
    assert(api.includes('${prefix}/state'));
    const hook = source(root, 'components/harness/use-harness.ts');
    assert(hook.includes('nextSignature === previous.current'));
    const consoleSource = source(root, 'components/harness/harness-console.tsx');
    assert(consoleSource.includes('工作交互流'));
    assert(consoleSource.includes('ChatStream'));
    const page = source(root, 'app/page.tsx');
    assert(page.includes('HarnessConsole'));

    const store = new Store(path.join(directory, 'control-ui-user.sqlite'));
    try {
      const app = new Application(store, settings, {participants: ['A', 'B', 'C']});
      const first = await app.dispatch('GET', '/api/v2/state');
      const second = await app.dispatch('GET', '/api/v2/state');
      assert.deepEqual(second.stream.map(entry => entry.seq), first.stream.map(entry => entry.seq));
      const roster = await app.dispatch('GET', '/api/v2/roster');
      assert.deepEqual(roster.map(entry => entry.agent), ['A', 'B', 'C']);
    } finally {
      store.close();
    }
  });
}
