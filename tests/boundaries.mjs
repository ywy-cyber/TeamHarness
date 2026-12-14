import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {Store} from '../src/infrastructure/store.mjs';
import {Application} from '../src/application/api.mjs';
import {runProcess, ToolPool, objectSchema} from '../src/infrastructure/tools.mjs';
import {handle} from '../src/interfaces/http/server.mjs';
import {reply, seedPermission, settingsFor, skipped} from './accept.mjs';
import {schemaCall, checkedWire} from './provider.mjs';
import {payload, row, taskInput} from './coordination.mjs';

const delay = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));
async function until(check, label) {
  const limit = Date.now() + 8000;
  while (!check()) {
    assert(Date.now() < limit, `等待超时: ${label}`);
    await delay(10);
  }
}

async function cliApi(root, database, method, route, body = {}) {
  const child = spawn(process.execPath, [path.join(root, 'src/interfaces/cli/main.mjs'), 'api',
    '--db', database, '--method', method, '--path', route, '--body', JSON.stringify(body)],
  {stdio: ['ignore', 'pipe', 'pipe']});
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', chunk => { stdout += chunk; });
  child.stderr.on('data', chunk => { stderr += chunk; });
  return new Promise((resolve, reject) => {
    child.on('error', reject);
    child.on('close', code => {
      try {
        assert.equal(code, 0, stderr);
        resolve(JSON.parse(stdout));
      } catch (error) { reject(error); }
    });
  });
}

export async function boundaryWorker(root) {
  const filename = fs.realpathSync(process.env.HARNESS_BOUNDARY_FILE);
  assert(filename.startsWith(`${fs.realpathSync(path.join(root, 'tmp'))}${path.sep}`));
  const input = JSON.parse(fs.readFileSync(filename, 'utf8'));
  const directory = path.dirname(filename);
  const store = new Store(path.join(directory, 'claims.sqlite'));
  seedPermission(store);
  try {
    if (input.mode === 'lock') {
      store.transaction(() => {
        fs.writeFileSync(path.join(directory, 'locked'), 'locked');
        const deadline = Date.now() + 8000;
        while (!fs.existsSync(path.join(directory, 'unlock'))) {
          assert(Date.now() < deadline, '锁测试超时');
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
        }
      });
      return {locked: true};
    }
    const app = new Application(store, {...settingsFor(directory), timeout_ms: 10000}, {
      transport: async () => {
        fs.appendFileSync(path.join(directory, 'entered'), `${input.worker}\n`);
        await until(() => fs.existsSync(path.join(directory, 'finish')), '释放实际执行');
        return reply()();
      }
    });
    fs.writeFileSync(path.join(directory, `ready-${input.worker}`), 'ready');
    await until(() => fs.existsSync(path.join(directory, 'go')), '并发起跑');
    fs.writeFileSync(path.join(directory, `attempt-${input.worker}`), 'attempt');
    try {
      return await app.dispatch('POST', `/api/tasks/${input.id}/run`, {});
    } catch (error) { return {error: error.code, message: error.message}; }
  } finally { store.close(); }
}

export async function boundaryTests(stage, test, settings, directory, root) {
  if (['P2', 'all'].includes(stage)) {
    await test('P2 真实进程组取消/超时：父子PID消失、回执后无延迟文件副作用', async () => {
      if (process.platform === 'win32') throw skipped('Windows 不支持 POSIX 进程组停止（runProcess 仅 POSIX）');
      for (const mode of ['cancel', 'timeout']) {
        const pidfile = path.join(directory, `${mode}-pids.json`);
        const sideEffect = path.join(directory, `${mode}-late.txt`);
        const childSource = `const fs=require('node:fs');process.on('SIGTERM',()=>{});setTimeout(()=>fs.writeFileSync(${JSON.stringify(sideEffect)},'late'),1200);setInterval(()=>{},1000)`;
        const parentSource = `const fs=require('node:fs');const {spawn}=require('node:child_process');process.on('SIGTERM',()=>{});const child=spawn(process.execPath,['-e',${JSON.stringify(childSource)}],{stdio:'inherit'});fs.writeFileSync(${JSON.stringify(pidfile)},JSON.stringify([process.pid,child.pid]));setInterval(()=>{},1000)`;
        const controller = new AbortController();
        const running = runProcess(process.execPath, ['-e', parentSource], {
          cwd: directory, signal: controller.signal, timeout_ms: mode === 'timeout' ? 400 : 5000
        }).then(result => ({result}), error => ({error}));
        await until(() => fs.existsSync(pidfile), '父子进程已启动');
        const pids = JSON.parse(fs.readFileSync(pidfile, 'utf8'));
        for (const pid of pids) process.kill(pid, 0);
        if (mode === 'cancel') controller.abort();
        const {error} = await running;
        assert(error);
        assert.equal(error.stopped, true);
        for (const pid of pids) assert.throws(() => process.kill(pid, 0), {code: 'ESRCH'});
        await delay(1250);
        assert(!fs.existsSync(sideEffect));
      }
      const pool = new ToolPool({...settings, timeout_ms: 30, tools: ['exec']});
      pool.register('exec', '真实停止runner', objectSchema({}), async (args, signal) =>
        runProcess(process.execPath, ['-e', 'setInterval(()=>{},1000)'],
          {cwd: directory, signal, timeout_ms: 30}), {waitForStop: true});
      const result = await pool.invoke('exec', {});
      assert.equal(result.ok, false);
      assert.equal(result.stopped, true);
      assert.equal(result.unknown, false);
    });
    await test('P2 Runtime取消受理不等于停止，实际exec结束后才清pending', async () => {
      if (process.platform === 'win32') throw skipped('Windows 不支持 POSIX 进程组停止（runProcess 仅 POSIX）');
      const database = path.join(directory, 'exec-runtime.sqlite');
      const store = new Store(database);
      seedPermission(store);
      try {
        const app = new Application(store, settings);
        const runtime = app.runtime;
        const session = runtime.session({...settings, tools: ['fixture.exec'], timeout_ms: 5000});
        let started;
        const startedPromise = new Promise(resolve => { started = resolve; });
        const source = 'setInterval(()=>{},1000)';
        const tool = {name: 'fixture.exec', label: 'fixture.exec', description: '隔离真实进程fixture', parameters: objectSchema({}),
          execute: async (id, args, signal) => {
            const result = runProcess(process.execPath, ['-e', source], {cwd: directory, signal, timeout_ms: 5000});
            started();
            try { return {content: [{type: 'text', text: JSON.stringify(await result)}], details: {ok: true}}; }
            catch (error) { return {content: [{type: 'text', text: error.message}],
              details: {ok: false, unknown: !error.stopped, stopped: error.stopped}}; }
          }};
        let calls = 0;
        const running = runtime.prompt(session.id, 'cancel real process', {extraTools: [tool],
          transport: async (url, request) => {
            checkedWire(request);
            return calls++ === 0 ? schemaCall(request, {}) : reply()();
          }});
        await startedPromise;
        const route = `/api/sessions/${session.id}`;
        const active = await cliApi(root, database, 'GET', route);
        assert.equal(active.stopStatus, 'pending');
        assert.equal(active.stopped, false);
        assert.equal(active.pendingTools.length, 1);
        const remote = await cliApi(root, database, 'POST', `${route}/control`, {action: 'cancel'});
        assert.equal(remote.status, 'cancel_requested');
        assert.equal(remote.stopStatus, 'pending');
        assert.equal(remote.stopped, false);
        const response = await handle(app, {method: 'POST', path: `${route}/control`, body: {action: 'cancel'}});
        assert.equal(response.status, 200);
        const accepted = response.body;
        assert.equal(accepted.status, 'cancel_requested');
        assert.equal(accepted.stopped, false);
        assert.equal(accepted.stopStatus, 'pending');
        const result = await running;
        assert.equal(result.status, 'cancelled');
        assert.deepEqual(result.pendingTools, []);
        assert.equal(result.stopped, true);
        assert.equal(result.unknown, false);
        assert.equal(result.stopStatus, 'stopped');
        assert.equal(runtime.active.size, 0);
        for (const action of ['cancel', 'pause', 'cancel']) {
          const stopped = await cliApi(root, database, 'POST', `${route}/control`, {action});
          assert.equal(stopped.stopped, true);
          assert.equal(stopped.stopStatus, 'stopped');
          assert.equal(stopped.unknown, false);
          assert.deepEqual(stopped.pendingTools, []);
          const fetched = await handle(app, {method: 'GET', path: route});
          assert.equal(fetched.body.status, stopped.status);
          assert.equal(fetched.body.stopStatus, stopped.stopStatus);
          assert.equal(fetched.body.stopped, stopped.stopped);
        }
        const completed = app.runtime.session({...settings, tools: []});
        const ended = await app.runtime.prompt(completed.id, 'ordinary completion', {transport: reply()});
        assert.equal(ended.status, 'ended');
        assert.equal(ended.stopped, true);
        const cancelled = await cliApi(root, database, 'POST', `/api/sessions/${completed.id}/control`,
          {action: 'cancel'});
        assert.equal(cancelled.status, 'cancelled');
        assert.equal(cancelled.stopped, true);
        assert.equal(cancelled.unknown, false);
        assert.deepEqual(cancelled.pendingTools, []);
      } finally { store.close(); }
    });
    await test('P2 R6正式CLI与UI同源：unknown取消不冒报停止，重复控制保留pending并阻止重放', async () => {
      for (const mode of ['error', 'cancelled']) {
        const database = path.join(directory, `control-unknown-${mode}.sqlite`);
        const store = new Store(database);
        seedPermission(store);
        try {
          const app = new Application(store, settings);
          const session = app.runtime.session({...settings, tools: ['fixture.unknown']});
          const route = `/api/sessions/${session.id}`;
          let started;
          let release;
          const entered = new Promise(resolve => { started = resolve; });
          const gate = new Promise(resolve => { release = resolve; });
          const tool = {name: 'fixture.unknown', label: 'fixture.unknown', description: '未知副作用fixture',
            parameters: objectSchema({}), execute: async () => {
              started();
              await gate;
              return {content: [{type: 'text', text: '无法确认副作用'}], details: {ok: false, unknown: true}};
            }};
          const running = app.runtime.prompt(session.id, 'unknown tool', {extraTools: [tool],
            transport: async (url, request) => schemaCall(request, {})});
          await entered;
          if (mode === 'cancelled') {
            const requested = await handle(app, {method: 'POST', path: `${route}/control`,
              body: {action: 'cancel'}});
            assert.equal(requested.body.stopped, false);
            assert.equal(requested.body.stopStatus, 'pending');
          }
          release();
          const result = await running;
          assert.equal(result.status, mode === 'cancelled' ? 'unknown' : 'error');
          if (mode === 'error') assert.match(result.error, /tool_error: fixture\.unknown/);
          assert.equal(result.unknown, true);
          assert.equal(result.stopped, false);
          const pending = result.pendingTools;
          assert.equal(pending.length, 1);
          for (const action of ['cancel', 'cancel', 'pause']) {
            const controlled = await cliApi(root, database, 'POST', `${route}/control`, {action});
            assert.equal(controlled.status, 'unknown');
            assert.equal(controlled.stopped, false);
            assert.equal(controlled.unknown, true);
            assert.equal(controlled.stopStatus, 'unknown');
            assert.match(controlled.stopMessage, /副作用未知.*必须先核对/);
            assert.deepEqual(controlled.pendingTools, pending);
            const fetched = await cliApi(root, database, 'GET', route);
            const ui = await handle(app, {method: 'POST', path: `${route}/control`, body: {action}});
            assert.equal(ui.status, 200);
            for (const key of ['status', 'stopped', 'unknown', 'stopStatus', 'stopMessage', 'pendingTools']) {
              assert.deepEqual(fetched[key], controlled[key]);
              assert.deepEqual(ui.body[key], controlled[key]);
            }
            assert.match(fetched.error, /副作用未知/);
          }
          const resume = await handle(app, {method: 'POST', path: `${route}/control`, body: {action: 'resume'}});
          assert.equal(resume.status, 400);
          const prompt = await handle(app, {method: 'POST', path: `${route}/prompt`, body: {prompt: 'do not replay'}});
          assert.equal(prompt.status, 400);
          assert.deepEqual(app.runtime.get(session.id).pendingTools, pending);
          const reconciled = await handle(app, {method: 'POST', path: `${route}/reconcile`,
            body: {evidence: 'fixture无外部副作用，执行器已退出，核对完成'}});
          assert.equal(reconciled.status, 200);
          assert.equal(reconciled.body.stopped, true);
          assert.equal(reconciled.body.unknown, false);
          assert.deepEqual(reconciled.body.pendingTools, []);
        } finally { store.close(); }
      }
    });
  }
  if (['P3', 'P6', 'all'].includes(stage)) {
    await test('P3/P6 原生team非法schema及协议错误可反馈限次修复、不耗有效握手轮', async () => {
      const store = new Store(path.join(directory, 'repair.sqlite'));
      seedPermission(store);
      const app = new Application(store, {...settings, tools: ['team.open', 'team.reply', 'team.read']});
      try {
        const task = await app.dispatch('POST', '/api/tasks', taskInput({}));
        const rows = [row('I001', '核对原材料')];
        let calls = 0;
        app.transport = async (url, request) => {
          const body = checkedWire(request);
          if (calls++) {
            const results = body.messages.filter(message => message.role === 'tool');
            assert(results.length);
            if (calls <= 3) assert(results.at(-1).content.length > 0);
          }
          if (calls === 1) {
            const declaration = body.tools.find(tool => tool.function.parameters.properties.submission_id &&
              !tool.function.parameters.properties.interaction_id);
            return {ok: true, json: async () => ({choices: [{message: {tool_calls: [{
              id: 'schema-error', type: 'function', function: {name: declaration.function.name, arguments: '{}'}
            }]}}]})};
          }
          if (calls === 2) return schemaCall(request, {submission_id: 'invalid', payload: payload(rows, ['I001'])});
          if (calls === 3) {
            assert(!app.tasks.get(task.id).teamId);
            return schemaCall(request, {submission_id: 'valid', payload: payload(rows)});
          }
          return reply('submitted')();
        };
        const result = await app.dispatch('POST', `/api/tasks/${task.id}/discuss`,
          {actor: 'A', peer: 'B', prompt: '纠正错误再提交'});
        assert.equal(result.status, 'ended');
        const team = app.teams.get(app.tasks.get(task.id).teamId);
        assert.equal(team.version, 1);
        assert.equal(team.messages.length, 1);
        assert.equal(team.rounds, 0);
        assert.equal(result.messages.filter(message => message.role === 'toolResult').length, 3);
        calls = 0;
        app.transport = async (url, request) => {
          calls++;
          const before = app.teams.get(team.id);
          assert.equal(before.version, calls <= 2 ? 1 : 2);
          assert.equal(before.messages.length, calls <= 2 ? 1 : 2);
          if (calls === 1) return schemaCall(request, {interaction_id: team.id, previous_version: 1,
            submission_id: 'bad-reply', payload: payload(rows)});
          if (calls === 2) return schemaCall(request, {interaction_id: team.id, previous_version: 1,
            submission_id: 'good-reply', payload: payload(rows, ['I001'])});
          return reply('replied')();
        };
        const answered = await app.dispatch('POST', `/api/tasks/${task.id}/discuss`,
          {actor: 'B', peer: 'A', prompt: '修正遗漏观点'});
        assert.equal(answered.status, 'ended');
        assert.equal(app.teams.get(team.id).version, 2);
        assert.equal(app.teams.get(team.id).rounds, 1);
        assert.equal(app.teams.get(team.id).state, 'agreed');
      } finally { store.close(); }
    });
    await test('P3/P6 无修复普通final不掩盖、连续错误限次、权限错误不可恢复', async () => {
      for (const mode of ['final', 'limit', 'permission', 'fatal', 'unknown', 'impostor']) {
        const store = new Store(path.join(directory, `repair-${mode}.sqlite`));
        seedPermission(store);
        try {
          const app = new Application(store, {...settings, tools: ['team.open', 'team.reply', 'team.read']});
          const task = app.tasks.create(taskInput({}));
          const unrelated = app.tasks.create(taskInput({}));
          const foreign = app.teams.open(unrelated.id, 'A', 'B', 'foreign', payload([row('I001', 'foreign')]));
          if (['fatal', 'unknown', 'impostor'].includes(mode)) {
            app.teams.tools = () => [{name: 'team.open', label: 'team.open', description: '非恢复错误fixture',
              parameters: objectSchema({}), execute: async () => ({
                content: [{type: 'text', text: 'fatal fixture'}],
                details: {ok: false, code: 'fixture_fatal', unknown: mode === 'unknown',
                  recoverable: mode === 'unknown' || mode === 'impostor'}
              })}];
          }
          let calls = 0;
          app.transport = async (url, request) => {
            calls++;
            if (mode === 'final' && calls > 1) return reply('pretend success')();
            if (['fatal', 'unknown', 'impostor'].includes(mode)) return schemaCall(request, {});
            if (mode === 'permission') return schemaCall(request, {interaction_id: foreign.id,
              previous_version: 1, submission_id: 'bad', payload: payload([])});
            return schemaCall(request, {submission_id: 'bad', payload: payload([row('I001', 'x')], ['I001'])});
          };
          const result = await app.dispatch('POST', `/api/tasks/${task.id}/discuss`,
            {actor: 'A', peer: 'B', prompt: 'must fail'});
          assert.equal(result.status, 'error');
          assert.equal(calls, mode === 'final' ? 2 : mode === 'limit' ? 3 : 1);
          if (mode === 'unknown') assert.equal(result.pendingTools.length, 1);
          assert(!app.tasks.get(task.id).teamId);
        } finally { store.close(); }
      }
    });
  }
  if (['P5', 'all'].includes(stage)) {
    await test('P5 跨进程BEGIN IMMEDIATE竞争：同任务唯一执行、路径锁不双执行', async () => {
      for (const mode of ['same-task', 'same-resource']) {
        const folder = fs.mkdtempSync(path.join(directory, mode === 'same-task' ? 'identical-' : 'overlap-'));
        const store = new Store(path.join(folder, 'claims.sqlite'));
        seedPermission(store);
        const app = new Application(store, settings);
        const first = await app.dispatch('POST', '/api/tasks', taskInput({resources: ['same/file']}));
        const second = mode === 'same-task' ? first : await app.dispatch('POST', '/api/tasks',
          taskInput({resources: ['same/./file']}));
        store.close();
        const children = [];
        const launch = (worker, input) => {
          const file = path.join(folder, `${worker}.json`);
          fs.writeFileSync(file, JSON.stringify({...input, worker}));
          const child = spawn(process.execPath, [path.join(root, 'src/interfaces/cli/main.mjs'), 'accept', '--stage', 'boundary-worker'],
            {env: {...process.env, HARNESS_BOUNDARY_FILE: file}, stdio: ['ignore', 'pipe', 'pipe']});
          let stdout = '';
          let stderr = '';
          child.stdout.on('data', chunk => { stdout += chunk; });
          child.stderr.on('data', chunk => { stderr += chunk; });
          const handle = {child, done: false};
          handle.result = new Promise((resolve, reject) => {
            child.on('error', reject);
            child.on('close', code => {
              handle.done = true;
              if (code !== 0) reject(new Error(stderr));
              else { try { resolve(JSON.parse(stdout)); } catch (error) { reject(error); } }
            });
          });
          handle.result.catch(() => {});
          children.push(handle);
          return handle;
        };
        try {
          const left = launch('left', {id: first.id});
          const right = launch('right', {id: second.id});
          await until(() => fs.existsSync(path.join(folder, 'ready-left')) &&
            fs.existsSync(path.join(folder, 'ready-right')), '两进程就绪');
          const lock = launch('lock', {mode: 'lock'});
          await until(() => fs.existsSync(path.join(folder, 'locked')), '第三进程持有事务锁');
          fs.writeFileSync(path.join(folder, 'go'), 'go');
          await until(() => fs.existsSync(path.join(folder, 'attempt-left')) &&
            fs.existsSync(path.join(folder, 'attempt-right')), '两竞争者已发起run');
          await delay(100);
          assert(!fs.existsSync(path.join(folder, 'entered')));
          fs.writeFileSync(path.join(folder, 'unlock'), 'unlock');
          await lock.result;
          await until(() => fs.existsSync(path.join(folder, 'entered')) || left.done && right.done, '唯一执行进入provider');
          if (left.done && right.done) assert.fail(JSON.stringify(await Promise.all([left.result, right.result])));
          await until(() => left.done || right.done, '竞争者拒绝');
          const entries = fs.readFileSync(path.join(folder, 'entered'), 'utf8').trim().split('\n');
          assert.equal(entries.length, 1);
          fs.writeFileSync(path.join(folder, 'finish'), 'finish');
          const results = await Promise.all([left.result, right.result]);
          assert.equal(results.filter(result => result.error === 'not_ready').length, 1);
          assert.equal(results.filter(result => result.session?.status === 'ended').length, 1);
          assert.equal(fs.readFileSync(path.join(folder, 'entered'), 'utf8').trim().split('\n').length, 1);
        } finally {
          for (const marker of ['go', 'finish', 'unlock']) fs.writeFileSync(path.join(folder, marker), 'cleanup');
          await Promise.allSettled(children.map(handle => handle.result));
        }
      }
    });
  }
}
