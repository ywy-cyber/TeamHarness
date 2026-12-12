import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import path from 'node:path';
import {ConversationApplication} from '../src/application/conversations.mjs';
import {ledgerTools} from '../src/application/ledger-tools.mjs';
import {Store} from '../src/infrastructure/store.mjs';
import {callReply, reply, seedLibraryMembers} from './accept.mjs';

const base = '/api/v2/conversations';

export async function dispatchRecoveryTests(stage, test, settings, directory) {
  if (!['dispatch-recovery', 'all'].includes(stage)) return;
  const tools = ledgerTools(null, {actor: 'A'}).map(tool => tool.name);
  const open = (name, transport = reply()) => {
    const databasePath = path.join(directory, `${name}.sqlite`);
    const store = new Store(databasePath);
    const app = new ConversationApplication(store, {...settings, tools}, {databasePath, transport});
    seedLibraryMembers(app);
    return {store, app, close() { app.closeConversations(); store.close(); }};
  };
  const post = (app, session, text, request_id) =>
    app.dispatch('POST', `${base}/${session}/chat`, {text, request_id});
  const state = (app, session) => app.dispatch('GET', `${base}/${session}/state`);

  await test('持久化派发：重开恢复未认领，未知认领隔离且不会重放', async () => {
    let fixture = open('durable-dispatch');
    const left = (await fixture.app.dispatch('POST', base, {title: '左', agents: ['A', 'B']})).id;
    const right = (await fixture.app.dispatch('POST', base, {title: '右', agents: ['A']})).id;
    const leftService = fixture.app.conversationApps.get(left).application.teamService;
    const rightService = fixture.app.conversationApps.get(right).application.teamService;
    leftService.scheduleDispatch = () => {};
    rightService.scheduleDispatch = () => {};
    fixture.app.teamService.scheduleDispatch = () => {};
    await post(fixture.app, left, '/new_task 左侧独有 @A @B', 'same');
    await post(fixture.app, right, '/new_task 右侧独有 @A', 'same');
    await post(fixture.app, 'default', '/new_task 默认独有 @A', 'same');
    const epoch = leftService.generation.current();
    const claimed = leftService.dispatches.pending(epoch).find(row => row.agent === 'A');
    const claimWorker = `
      import {Store} from ${JSON.stringify(new URL('../src/infrastructure/store.mjs', import.meta.url).href)};
      import {SqliteDispatch} from ${JSON.stringify(new URL('../src/infrastructure/sqlite-dispatch.mjs', import.meta.url).href)};
      const [filename, id, generation] = process.argv.slice(1);
      const store = new Store(filename);
      const won = new SqliteDispatch(store).claim(Number(id), Number(generation));
      store.close();
      process.exitCode = Number(!won);
    `;
    execFileSync(process.execPath, ['--input-type=module', '-e', claimWorker,
      path.join(fixture.app.directory, `${left}.sqlite`), String(claimed.id), String(epoch)]);
    assert.equal(leftService.dispatches.claim(claimed.id, epoch), false);
    leftService.dispatches.enqueue(epoch, 'A', {taskId: 'T-0001'});
    fixture.close();

    const calls = [];
    fixture = open('durable-dispatch', (url, request) => {
      calls.push(JSON.parse(request.body).messages);
      return callReply('stop_working', {action: 'stop', reason: '恢复后处理完毕'});
    });
    try {
      assert.equal(calls.length, 0);
      fixture.app.recoverTeamDispatch();
      await fixture.app.waitForTeamWork();
      const leftState = await state(fixture.app, left);
      const rightState = await state(fixture.app, right);
      const defaultState = await state(fixture.app, 'default');
      assert.deepEqual(leftState.dispatch_needs_check.map(row => row.agent), ['A']);
      assert.deepEqual(leftState.queued.map(([agent]) => agent), ['A']);
      assert.deepEqual(rightState.dispatch_needs_check, []);
      assert.deepEqual(rightState.queued, []);
      assert.deepEqual(defaultState.queued, []);
      for (const snapshot of [leftState, rightState, defaultState]) {
        assert.equal(snapshot.messages.some(row => row.kind === 'speech'), false);
        assert.equal(snapshot.running.length, 0);
      }
      assert.equal(calls.length, 3);
      for (const messages of calls) {
        const serialized = JSON.stringify(messages);
        assert.equal(['左侧独有', '右侧独有', '默认独有'].filter(text => serialized.includes(text)).length, 1);
      }
      const duplicate = await post(fixture.app, left, '/new_task 左侧独有 @A @B', 'same');
      assert.equal(duplicate.replayed, true);
      fixture.app.recoverTeamDispatch();
      await fixture.app.waitForTeamWork();
      assert.equal(calls.length, 3);
      await fixture.app.dispatch('POST', `${base}/${left}/stop`);
      assert.deepEqual((await state(fixture.app, left)).queued, []);
      assert.equal((await state(fixture.app, left)).dispatch_needs_check.length, 1);
    } finally { fixture.close(); }
  });

  await test('持久化派发：意图失败回滚业务与回执，硬停止废弃旧代次', async () => {
    const fixture = open('dispatch-rollback');
    const service = fixture.app.teamService;
    service.scheduleDispatch = () => {};
    const {database} = fixture.store;
    const generation = service.generation.current();
    const text = '/new_task 原子提交 @A @B';
    try {
      database.exec(`CREATE TEMP TRIGGER fail_dispatch BEFORE INSERT ON team_dispatch
        WHEN NEW.agent = 'B' BEGIN SELECT RAISE(ABORT, 'fixture dispatch failure'); END`);
      await assert.rejects(post(fixture.app, 'default', text, 'atomic'), /fixture dispatch failure/);
      assert.equal(service.generation.current(), generation);
      assert.equal(service.commandReceipts.read('atomic'), undefined);
      assert.deepEqual((await state(fixture.app, 'default')).tasks, []);
      assert.deepEqual((await state(fixture.app, 'default')).messages, []);
      assert.deepEqual(service.dispatches.pending(generation + 1), []);
      database.exec('DROP TRIGGER fail_dispatch');
      const first = await post(fixture.app, 'default', text, 'atomic');
      assert.equal(first.dispatched, true);
      assert.equal(service.dispatches.pending(generation + 1).length, 2);
      const claimed = service.dispatches.pending(generation + 1)[0];
      assert(service.dispatches.claim(claimed.id, generation + 1));
      await fixture.app.dispatch('POST', `${base}/default/stop`);
      assert.deepEqual(database.prepare('SELECT status FROM team_dispatch ORDER BY id').all()
        .map(row => row.status), ['discarded', 'discarded']);
      const replay = await post(fixture.app, 'default', text, 'atomic');
      assert.equal(replay.replayed, true);
      assert.equal(replay.dispatched, false);
      assert.deepEqual((await state(fixture.app, 'default')).queued, []);
    } finally { fixture.close(); }
  });

  await test('持久化派发：另一个 SQLite 连接恢复时保留仍存活的认领', async () => {
    let calls = 0;
    const fixture = open('dispatch-live-owner');
    const second = open('dispatch-live-owner', () => {
      calls += 1;
      return reply()();
    });
    try {
      const service = fixture.app.teamService;
      service.scheduleDispatch = () => {};
      await post(fixture.app, 'default', '/new_task 仍有执行者 @A', 'owner');
      const generation = service.generation.current();
      const [intent] = service.dispatches.pending(generation);
      assert(service.dispatches.claim(intent.id, generation));
      service.dispatches.enqueue(generation, 'A', {taskId: 'T-0001'});
      second.app.recoverTeamDispatch();
      await second.app.waitForTeamWork();
      const observed = await state(second.app, 'default');
      assert.deepEqual(observed.dispatch_needs_check, []);
      assert.deepEqual(observed.queued.map(([agent]) => agent), ['A']);
      assert.equal(calls, 0);
    } finally {
      second.close();
      fixture.close();
    }
  });
}
