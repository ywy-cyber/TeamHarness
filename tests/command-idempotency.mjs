import assert from 'node:assert/strict';
import path from 'node:path';
import {handle} from '../src/interfaces/http/server.mjs';
import {ConversationApplication} from '../src/application/conversations.mjs';
import {Store} from '../src/infrastructure/store.mjs';
import {sqliteCommandReceipts} from '../src/infrastructure/sqlite-command-receipts.mjs';
import {seedLibraryMembers} from './accept.mjs';

const base = '/api/v2/conversations';

export async function commandIdempotencyTests(stage, test, settings, directory) {
  if (!['all', 'command-idempotency'].includes(stage)) return;

  function open(name) {
    const databasePath = path.join(directory, `${name}.sqlite`);
    const store = new Store(databasePath);
    const app = new ConversationApplication(store, settings, {databasePath,
      transport: () => { throw new Error('此回归禁止调用传输'); }});
    seedLibraryMembers(app, ['A', 'B', 'C'], {join: true, silent: true});
    return {
      app, store,
      post: (pathname, body) => app.dispatch('POST', pathname, body),
      state: session => app.dispatch('GET', `${base}/${session}/state`),
      close() { app.closeConversations(); store.close(); },
    };
  }

  await test('新任务幂等：双连接重试、数据库重开、同键冲突与会话隔离', async () => {
    let fixture = open('command-replay');
    const request = {text: '/new_task 原始任务 @A', request_id: 'task:one', run: false};
    try {
      const left = await fixture.post(base, {title: '甲', agents: ['A', 'B']});
      const right = await fixture.post(base, {title: '乙', agents: ['B']});
      const endpoint = `${base}/${left.id}/chat`;
      const peer = open('command-replay');
      let first;
      try {
        const [created, replay] = await Promise.all([
          fixture.post(endpoint, request),
          peer.post(endpoint, {...request, text: `  ${request.text}  `}),
        ]);
        first = created;
        assert.equal(first.replayed, undefined);
        assert.deepEqual(replay, {...first, replayed: true});
      } finally { peer.close(); }
      const state = await fixture.state(left.id);
      assert.equal(state.tasks.length, 1);
      assert.equal(state.messages.length, 1);
      assert.deepEqual(state.stream.map(entry => entry.kind), ['user', 'task_created']);
      const before = fixture.app.conversationApps.get(left.id).application.teamService.generation.current();

      const differentInput = await handle(fixture.app, {method: 'POST', path: endpoint,
        body: {...request, text: '/new_task 改过内容 @A'}});
      assert.equal(differentInput.status, 400);
      assert.equal(differentInput.body.error, 'idempotency_conflict');
      await assert.rejects(fixture.post(endpoint, {...request, run: true}), {code: 'idempotency_conflict'});
      assert.equal(fixture.app.conversationApps.get(left.id).application.teamService.generation.current(), before);
      assert.deepEqual(await fixture.state(left.id), state);

      const separate = await fixture.post(`${base}/${right.id}/chat`, {...request, text: '/new_task 乙任务 @B'});
      assert.equal(separate.task.owner, 'B');
      assert.equal(separate.task.id, first.task.id);
      const defaultTask = await fixture.post('/api/v2/chat', request);
      assert.deepEqual(await fixture.post(`${base}/default/chat`, request), {...defaultTask, replayed: true});

      fixture.close();
      fixture = open('command-replay');
      await fixture.post(endpoint, {text: '/remove_agent @A'});
      assert.deepEqual(await fixture.post(endpoint, request), {...first, replayed: true});
      assert.equal((await fixture.state(left.id)).tasks.length, 1);
      const unkeyed = {text: '/new_task 旧客户端 @B', run: false};
      const legacy = await fixture.post(endpoint, unkeyed);
      assert.notEqual((await fixture.post(endpoint, unkeyed)).task.id, legacy.task.id);
      for (const body of [
        {...request, request_id: ''}, {...request, request_id: null},
        {...request, request_id: 'two words'}, {...request, request_id: 'a'.repeat(129)},
        {...request, text: '/help'}, {...request, text: '普通聊天'},
      ]) await assert.rejects(fixture.post(endpoint, body), {code: 'request_id'});
      assert.equal((await fixture.state(left.id)).tasks.length, 3);
    } finally { fixture.close(); }
  });

  await test('新任务幂等：合法键独立于文本脱敏，摘要键与旧回执兼容', async () => {
    const fixture = open('command-key-redaction');
    try {
      const endpoint = `${base}/default/chat`;
      const encodedKeys = fixture.store.database.prepare("SELECT key, value FROM records WHERE key LIKE 'command-receipt%'");
      const masked = {text: '/new_task sample @A', request_id: 'mask-sk-fixture', run: false};
      const first = await fixture.post(endpoint, masked);
      assert.deepEqual(await fixture.post(endpoint, masked), {...first, replayed: true});
      await assert.rejects(fixture.post(endpoint, {...masked, text: '/new_task changed @A'}),
        {code: 'idempotency_conflict'});
      const second = await fixture.post(endpoint, {...masked, request_id: 'mask-sk-other'});
      assert.notEqual(second.task.id, first.task.id);

      const uuid = '3b5d4538-c5fa-4bbc-8ac8-2c65a78a6d9d';
      const uuidRequest = {...masked, request_id: uuid};
      const uuidResponse = await fixture.post(endpoint, uuidRequest);
      assert.deepEqual(await fixture.post(endpoint, uuidRequest), {...uuidResponse, replayed: true});
      const rows = encodedKeys.all();
      assert.equal(rows.length, 3);
      for (const {key, value} of rows) {
        assert.match(key, /^command-receipt-v2:[a-f0-9]{64}$/);
        assert(!`${key}${value}`.includes('mask-sk-'));
        assert(!`${key}${value}`.includes(uuid));
      }

      const legacy = {...masked, request_id: 'old.client:1'};
      const receipt = sqliteCommandReceipts(fixture.store).read(uuid);
      fixture.store.put(`command-receipt:${legacy.request_id}`, receipt);
      assert.deepEqual(await fixture.post(endpoint, legacy), {...uuidResponse, replayed: true});
      await assert.rejects(fixture.post(endpoint, {...legacy, run: true}), {code: 'idempotency_conflict'});
      assert.equal((await fixture.state('default')).tasks.length, 3);
    } finally { fixture.close(); }
  });

  await test('新任务幂等：回执失败回滚全量写入，重放只读，派发在提交后', async () => {
    const fixture = open('command-rollback');
    try {
      const endpoint = `${base}/default/chat`;
      const service = fixture.app.teamService;
      const database = fixture.store.database;
      const receipts = sqliteCommandReceipts(fixture.store);
      const generation = service.generation.current();
      const dispatches = [];
      service.scheduleDispatch = next => {
        assert.equal(database.isTransaction, false);
        assert(receipts.read('rollback'));
        dispatches.push({pending: service.dispatches.pending(next).map(({agent, context}) => ({agent, context})),
          generation: next});
      };
      const controller = new AbortController();
      fixture.store.put('session:fixture-running', {id: 'fixture-running', actor: 'A', status: 'running'});
      fixture.app.runtime.active.set('fixture-running', controller);
      service.dispatches.enqueue(generation, 'B', {});
      const request = {text: '/new_task Bearer fixture-one @A', request_id: 'rollback'};
      database.exec(`CREATE TEMP TRIGGER fail_command_receipt BEFORE INSERT ON records
        WHEN NEW.key GLOB 'command-receipt-v2:*' BEGIN SELECT RAISE(ABORT, 'fixture receipt failure'); END`);
      await assert.rejects(fixture.post(endpoint, request), /fixture receipt failure/);
      for (const table of ['ledger_task', 'ledger_grant', 'ledger_message', 'stream', 'ledger_search']) {
        assert.equal(database.prepare(`SELECT count(*) AS total FROM ${table}`).get().total, 0, table);
      }
      assert.equal(receipts.read('rollback'), undefined);
      assert.equal(service.generation.current(), generation);
      assert.equal(fixture.store.get('session:fixture-running').status, 'running');
      assert.equal(controller.signal.aborted, false);
      assert.deepEqual(service.dispatches.pending(generation).map(row => row.agent), ['B']);
      assert.deepEqual(service.dispatches.pending(generation + 1), []);
      assert.deepEqual(dispatches, []);

      database.exec('DROP TRIGGER fail_command_receipt');
      const first = await fixture.post(endpoint, request);
      assert.equal(first.task.id, 'T-0001');
      assert.deepEqual(first.stopped, ['fixture-running']);
      assert.equal(controller.signal.aborted, true);
      assert.equal(first.dispatched, true);
      assert.deepEqual(service.dispatches.pending(generation), []);
      assert.deepEqual(dispatches, [{pending: [{agent: 'A', context: {taskId: first.task.id}}],
        generation: generation + 1}]);
      assert(!JSON.stringify(receipts.read('rollback')).includes('fixture-one'));

      service.dispatches.enqueue(generation + 1, 'B', {});
      const pending = service.dispatches.pending(generation + 1);
      const replay = await fixture.post(endpoint, {...request, run: true});
      assert.deepEqual(replay, {...first, stopped: [], dispatched: false, replayed: true});
      await assert.rejects(fixture.post(endpoint, {...request, text: '/new_task Bearer fixture-two @A'}),
        {code: 'idempotency_conflict'});
      assert.equal(service.generation.current(), generation + 1);
      assert.deepEqual(service.dispatches.pending(generation + 1), pending);
      assert.equal(dispatches.length, 1);
    } finally { fixture.close(); }
  });
}
