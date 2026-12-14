import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {Application} from '../src/application/api.mjs';
import {Store} from '../src/infrastructure/store.mjs';
import {handle} from '../src/interfaces/http/server.mjs';
import {reply, callReply} from './accept.mjs';
import {schemaCall} from './provider.mjs';
import {payload, row, taskInput} from './coordination.mjs';

export async function entrypointTests(stage, test, settings, directory, root) {
  if (!['P1', 'P4', 'P5', 'P6', 'P7', 'P8', 'all'].includes(stage)) return;
  const filename = path.join(directory, 'entrypoints.sqlite');
  const store = new Store(filename);
  store.put('conversation-permission', 'full-access');
  try {
    if (['P1', 'P7', 'all'].includes(stage)) {
      await test('P1/P4/P7 合成秘密在CLI/API成功错误、模型工具消息及新持久记录中脱敏', async () => {
        const secrets = ['REVIEWER_SYNTHETIC_ONLY_20261207', 'sk-SYNTHETIC_ONLY_20261207'];
        const text = `Bearer ${secrets[0]} ${secrets[1]}`;
        const clean = value => secrets.forEach(secret => assert(!JSON.stringify(value).includes(secret)));
        const app = new Application(store, {...settings, tools: ['read']});
        const configFile = path.join(directory, 'redaction-profiles.json');
        fs.writeFileSync(configFile, JSON.stringify({active: 'fixture', profiles: {fixture: settings}}));
        const output = execFileSync(process.execPath, [path.join(root, 'src/interfaces/cli/main.mjs'), 'api',
          '--file', configFile, '--db', filename, '--method', 'POST', '--path', '/api/tasks',
          '--body', JSON.stringify(taskInput({goal: text, authorized: false}))], {encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe']});
        clean(output);
        const created = JSON.parse(output);
        clean(await app.dispatch('GET', `/api/tasks/${created.id}`));
        clean(await handle(app, {method: 'POST', path: '/api/config', body: {profile: text}}));
        await assert.rejects(app.dispatch('POST', '/api/config', {profile: text}), error => {
          clean(error.message);
          return true;
        });
        fs.writeFileSync(path.join(directory, 'synthetic-secret.txt'), text);
        let index = 0;
        app.transport = async () => index++ === 0 ?
          callReply('read', {path: 'synthetic-secret.txt'}) : reply(text)();
        const session = await app.dispatch('POST', '/api/sessions', {});
        const result = await handle(app, {method: 'POST', path: `/api/sessions/${session.id}/prompt`,
          body: {prompt: text}});
        assert.equal(result.body.status, 'ended');
        assert(result.body.messages.some(message => message.role === 'toolResult'));
        clean(result);
        clean(await app.dispatch('GET', `/api/sessions/${session.id}`));
        clean(store.database.prepare('SELECT value FROM records').all());
        assert.equal(fs.readFileSync(path.join(directory, 'synthetic-secret.txt'), 'utf8'), text);
      });
      await test('P1/P7 同一CLI/API选择既有profile、持久保存且脱敏，工具只能收紧', async () => {
        const profiles = {one: settings, two: {...settings, model: 'second-fixture', tools: ['read']}};
        const configFile = path.join(directory, 'profiles.json');
        fs.writeFileSync(configFile, JSON.stringify({active: 'one', profiles}));
        const cli = (...args) => JSON.parse(execFileSync(process.execPath,
          [path.join(root, 'src/interfaces/cli/main.mjs'), 'api', '--file', configFile, '--db', filename, ...args],
          {encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe']}));
        const selected = cli('--method', 'POST', '--path', '/api/config', '--body', '{"profile":"two"}');
        assert.equal(selected.active_profile, 'two');
        assert.equal(selected.credential_ref, 'env:[REDACTED]');
        assert.equal(cli('--path', '/api/config').model, 'second-fixture');
        const app = new Application(store, settings, {profiles, defaultProfile: 'one', transport: reply()});
        assert.equal((await handle(app, {method: 'GET', path: '/api/config'})).body.active_profile, 'two');
        const session = await app.dispatch('POST', '/api/sessions', {allowed_tools: []});
        assert.equal(session.settings.model, 'second-fixture');
        assert.deepEqual(session.settings.tools, []);
        await app.dispatch('POST', '/api/config', {profile: 'one'});
        assert.equal((await app.dispatch('GET', `/api/sessions/${session.id}`)).settings.model, 'second-fixture');
        await assert.rejects(app.dispatch('POST', '/api/config', {profile: 'absent'}), /不存在/);
        await assert.rejects(app.dispatch('POST', '/api/config', {profile: 'one', network: true}), /只允许/);
        await assert.rejects(app.dispatch('POST', '/api/sessions', {allowed_tools: ['write']}), /扩大/);
        assert.equal((await app.dispatch('POST', `/api/sessions/${session.id}/prompt`, {prompt: 'first'})).status, 'ended');
        const reopened = new Application(store, settings, {profiles, transport: reply('continued')});
        const result = await reopened.dispatch('POST', `/api/sessions/${session.id}/prompt`, {prompt: 'second'});
        assert.equal(result.status, 'ended');
        assert(JSON.stringify(result.messages).includes('first'));
        assert(JSON.stringify(result.messages).includes('second'));
      });
    }
    if (['P4', 'P8', 'all'].includes(stage)) {
      await test('P4/P5/P8 执行过的任务禁止换目标复用旧会话，元数据可改且历史保留', async () => {
        const local = new Store(path.join(directory, 'unchanged-task.sqlite'));
        local.put('conversation-permission', 'full-access');
        try {
          const app = new Application(local, settings, {transport: reply('original result')});
          const task = await app.dispatch('POST', '/api/tasks', taskInput({goal: '原始目标'}));
          await app.dispatch('POST', `/api/tasks/${task.id}/run`, {});
          const old = app.tasks.get(task.id);
          const messages = app.runtime.get(old.sessionId).messages;
          await app.dispatch('POST', `/api/tasks/${task.id}/control`, {action: 'rework'});
          for (const patch of [{goal: '新目标'}, {acceptance: '新验收'}, {deps: []}, {resources: ['new']}]) {
            await assert.rejects(app.dispatch('PATCH', `/api/tasks/${task.id}`, patch), /旧上下文/);
          }
          const updated = await app.dispatch('PATCH', `/api/tasks/${task.id}`, {owner: 'B', priority: 3});
          assert.equal(updated.goal, '原始目标');
          assert.equal(updated.sessionId, old.sessionId);
          assert.deepEqual(app.runtime.get(old.sessionId).messages, messages);
          assert.equal(updated.status, 'todo');
        } finally { local.close(); }
      });
      await test('P4/P8 旧执行进程退出且无工具挂起可核对恢复任务，不盲重放', async () => {
        const app = new Application(store, settings, {transport: reply('resumed')});
        const task = await app.dispatch('POST', '/api/tasks', taskInput({}));
        const session = app.runtime.session(settings);
        const deadPid = Number(execFileSync(process.execPath, ['-e', 'console.log(process.pid)'], {encoding: 'utf8'}).trim());
        session.status = 'running'; session.execution_pid = deadPid; session.taskId = task.id;
        store.put(`session:${session.id}`, session);
        task.status = 'running'; task.sessionId = session.id;
        store.put(`task:${task.id}`, task);
        await assert.rejects(app.dispatch('POST', `/api/tasks/${task.id}/run`, {}), /不确定|运行/);
        await assert.rejects(app.dispatch('POST', `/api/sessions/${session.id}/reconcile`, {evidence: ''}), /证据/);
        await app.dispatch('POST', `/api/sessions/${session.id}/reconcile`,
          {evidence: '确认该测试子进程已退出；没有工具写入，输出文件已核对'});
        assert.equal(app.tasks.get(task.id).status, 'blocked');
        assert.equal(app.runtime.get(session.id).messages.length, 0);
        await app.dispatch('POST', `/api/tasks/${task.id}/control`, {action: 'resume'});
        const result = await app.dispatch('POST', `/api/tasks/${task.id}/run`, {});
        assert.equal(result.session.status, 'ended');
        assert.equal(result.task.status, 'review');
      });
    }
    if (['P5', 'P8', 'all'].includes(stage)) {
      await test('P5/P8 资源路径别名归一去重，根资源与全部子路径互斥', async () => {
        const local = new Store(path.join(directory, 'resource-alias.sqlite'));
        local.put('conversation-permission', 'full-access');
        try {
          let finish;
          const app = new Application(local, settings, {transport: () => new Promise(resolve => { finish = resolve; })});
          const first = await app.dispatch('POST', '/api/tasks', taskInput({resources: ['same/./file', 'same/file']}));
          assert.deepEqual(first.resources, ['same/file']);
          const running = app.dispatch('POST', `/api/tasks/${first.id}/run`, {});
          for (let count = 0; !finish && count < 100; count++) await new Promise(resolve => setImmediate(resolve));
          assert(finish, '执行必须进入受控传输');
          const alias = await app.dispatch('POST', '/api/tasks', taskInput({resources: ['same/file/']}));
          const whole = await app.dispatch('POST', '/api/tasks', taskInput({resources: ['./'], priority: 100}));
          assert.equal(whole.resources[0], '.');
          const ready = await app.dispatch('GET', '/api/ready');
          assert(!ready.some(task => [alias.id, whole.id].includes(task.id)));
          await assert.rejects(app.dispatch('POST', `/api/tasks/${alias.id}/run`, {}), /锁/);
          finish(await reply()());
          await running;
          finish = undefined;
          const rootRun = app.dispatch('POST', `/api/tasks/${whole.id}/run`, {});
          for (let count = 0; !finish && count < 100; count++) await new Promise(resolve => setImmediate(resolve));
          assert(finish);
          assert(!(await app.dispatch('GET', '/api/ready')).some(task => task.id === alias.id));
          finish(await reply()());
          await rootRun;
        } finally { local.close(); }
      });
    }
    if (['P6', 'P7', 'all'].includes(stage)) {
      await test('P6/P7 用户讨论入口携原任务/可见三段schema，最小权限与并发上限不绕过', async () => {
        const app = new Application(store, {...settings, tools: ['team.open', 'team.reply', 'team.read']});
        const task = await app.dispatch('POST', '/api/tasks', taskInput({goal: '原始目标标记'}));
        const rows = [row('I001', '独立核验资料')];
        let calls = 0;
        app.transport = async (url, request) => {
          const body = JSON.parse(request.body);
          assert(JSON.stringify(body.messages).includes('原始目标标记'));
          for (const tool of body.tools.filter(entry => entry.function.parameters.properties.payload)) {
            const schema = tool.function.parameters.properties.payload;
            assert.deepEqual(schema.required, ['观点表', '新任务信息表', '自由信息']);
            assert.deepEqual(schema.properties.观点表.items.properties.态度.enum, ['agree', 'disagree']);
          }
          return calls++ === 0 ? schemaCall(request, {submission_id: 'first', payload: payload(rows)}) : reply()();
        };
        const result = await app.dispatch('POST', `/api/tasks/${task.id}/discuss`,
          {actor: 'A', peer: 'B', prompt: '独立提出列表'});
        assert.equal(result.status, 'ended');
        assert.equal(app.teams.get(app.tasks.get(task.id).teamId).version, 1);
        await assert.rejects(app.dispatch('POST', `/api/tasks/${task.id}/discuss`,
          {actor: 'A', peer: 'B', prompt: 'bad', allowed_tools: ['write']}), /扩大/);
        const before = store.list('session:').length;
        const controller = new AbortController();
        for (let index = 0; index < app.maxConcurrency; index++) {
          app.runtime.active.set(`fixture-active-${index}`, controller);
        }
        await assert.rejects(app.dispatch('POST', `/api/tasks/${task.id}/discuss`,
          {actor: 'B', peer: 'A', prompt: 'over capacity'}), /并发/);
        assert.equal(store.list('session:').length, before);
        app.runtime.active.clear();
        const pending = await app.dispatch('POST', '/api/tasks',
          taskInput({items: [{id: 'I001', independent: true}]}));
        await assert.rejects(app.dispatch('POST', `/api/tasks/${pending.id}/run`, {}), /先经原生讨论/);
        assert.equal(app.tasks.get(pending.id).status, 'todo');
      });
    }
  } finally { store.close(); }
}
