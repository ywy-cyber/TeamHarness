import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {Store} from '../src/infrastructure/store.mjs';
import {Application} from '../src/application/api.mjs';
import {ToolPool, basicTools, objectSchema} from '../src/infrastructure/tools.mjs';
import {settingsFor, callReply, reply} from './accept.mjs';

const delay = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));

export async function recoveryCli(root, directory, method, route, body = {}, expected = 0) {
  const child = spawn(process.execPath, [path.join(root, 'src/interfaces/cli/main.mjs'), 'api',
    '--file', path.join(directory, 'config.json'), '--db', path.join(directory, 'recovery.sqlite'),
    '--method', method, '--path', route, '--body', JSON.stringify(body)],
  {stdio: ['ignore', 'pipe', 'pipe']});
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', chunk => { stdout += chunk; });
  child.stderr.on('data', chunk => { stderr += chunk; });
  const exit = await new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code, signal) => resolve({code, signal}));
  });
  assert.equal(exit.code, expected, `${route}: ${stdout}\n${stderr}`);
  return JSON.parse(expected === 0 ? stdout : stderr.split('\n').find(line => line.startsWith('{"error":')));
}

export async function recoveryWorker(root) {
  const filename = fs.realpathSync(process.env.HARNESS_RECOVERY_FILE);
  assert(filename.startsWith(`${fs.realpathSync(path.join(root, 'tmp'))}${path.sep}`));
  const {session, mode} = JSON.parse(fs.readFileSync(filename, 'utf8'));
  const directory = path.dirname(filename);
  const settings = {...settingsFor(directory), timeout_ms: 30000, tools: ['fixture_write', 'write']};
  const store = new Store(path.join(directory, 'recovery.sqlite'));
  const app = new Application(store, settings);
  try {
    const pool = new ToolPool(settings);
    pool.register('fixture_write', '仅隔离回归的写回执屏障', objectSchema({}), async () => {
      if (mode === 'after-write') {
        const written = await basicTools(settings).invoke('write', {path: 'output.txt', content: 'written-once'});
        assert.equal(written.ok, true);
        fs.appendFileSync(path.join(directory, 'write-count.txt'), 'write\n');
      }
      fs.writeFileSync(path.join(directory, 'barrier.json'), JSON.stringify({pid: process.pid, mode}));
      await new Promise(() => {});
    });
    app.transport = async () => callReply('fixture_write', {}, 'crash-write');
    return await app.runtime.prompt(session, '保留目标：只写一次，核对实际文件再接续',
      {transport: app.transport, extraTools: pool.agentTools()});
  } finally { store.close(); }
}

export async function recoveryTests(stage, test, settings, directory, root) {
  if (!['P4', 'all'].includes(stage)) return;
  for (const mode of ['before-write', 'after-write']) {
    await test(`P4 真实SIGKILL ${mode}：CLI重开保目标消息、unknown阻断、不重放、证据核对`, async () => {
      const folder = fs.mkdtempSync(path.join(directory, 'crash-'));
      fs.writeFileSync(path.join(folder, 'config.json'), JSON.stringify({active: 'fixture', profiles: {
        fixture: {...settingsFor(folder), timeout_ms: 30000, tools: ['fixture_write', 'write']}
      }}));
      const api = (method, route, body, expected) => recoveryCli(root, folder, method, route, body, expected);
      const seed = new Store(path.join(folder, 'recovery.sqlite'));
      seed.put('conversation-permission', 'full-access');
      seed.close();
      const task = await api('POST', '/api/tasks', {goal: '崩溃后保留原始目标',
        acceptance: '写入一次且有实际文件核对', owner: 'A', authorized: true});
      const session = await api('POST', '/api/sessions');
      const input = path.join(folder, 'worker.json');
      fs.writeFileSync(input, JSON.stringify({mode, session: session.id}));
      const child = spawn(process.execPath, [path.join(root, 'src/interfaces/cli/main.mjs'),
        'accept', '--stage', 'recovery-worker'], {
        env: {...process.env, HARNESS_RECOVERY_FILE: input}, stdio: ['ignore', 'pipe', 'pipe']
      });
      let stderr = '';
      child.stderr.on('data', chunk => { stderr += chunk; });
      child.stdout.resume();
      const closed = new Promise((resolve, reject) => {
        child.once('error', reject);
        child.once('close', (code, signal) => resolve({code, signal}));
      });
      let killed;
      try {
        const deadline = Date.now() + 8000;
        while (!fs.existsSync(path.join(folder, 'barrier.json'))) {
          assert(child.exitCode === null && child.signalCode === null, stderr);
          assert(Date.now() < deadline, `工具屏障超时: ${stderr}`);
          await delay(10);
        }
        const barrier = JSON.parse(fs.readFileSync(path.join(folder, 'barrier.json'), 'utf8'));
        assert.equal(barrier.pid, child.pid);
        const alive = await api('GET', `/api/sessions/${session.id}`);
        assert.deepEqual(alive.pendingTools, ['crash-write']);
        assert(alive.events.some(event => event.type === 'tool_execution_start'));
        const liveReconcile = await api('POST', `/api/sessions/${session.id}/reconcile`,
          {evidence: '进程仍活，不能提前清账'}, 1);
        assert.equal(liveReconcile.error, 'control');
        assert(child.kill('SIGKILL'));
        killed = await closed;
        assert.deepEqual(killed, {code: null, signal: 'SIGKILL'});
        assert.throws(() => process.kill(child.pid, 0), {code: 'ESRCH'});
        const reopened = await api('GET', `/api/sessions/${session.id}`);
        assert.equal(reopened.stopStatus, 'unknown');
        assert.equal(reopened.stopped, false);
        assert.deepEqual(reopened.pendingTools, alive.pendingTools);
        assert.deepEqual(reopened.messages, alive.messages);
        assert(JSON.stringify(reopened.messages).includes('保留目标：只写一次'));
        assert(!reopened.events.some(event => event.type === 'tool_execution_end'));
        assert.deepEqual(await api('GET', `/api/tasks/${task.id}`), task);
        for (const action of ['resume', 'pause', 'cancel']) {
          const result = await api('POST', `/api/sessions/${session.id}/control`, {action},
            action === 'resume' ? 1 : 0);
          if (action === 'resume') assert.equal(result.error, 'reconcile');
          else {
            assert.equal(result.stopped, false);
            assert.equal(result.stopStatus, 'unknown');
          }
        }
        const blocked = await api('POST', `/api/sessions/${session.id}/prompt`, {prompt: '不得自动重写'}, 1);
        assert.equal(blocked.error, 'session_busy');
        const empty = await api('POST', `/api/sessions/${session.id}/reconcile`, {evidence: ''}, 1);
        assert.equal(empty.error, 'evidence');
        const effect = path.join(folder, 'output.txt');
        const count = path.join(folder, 'write-count.txt');
        const written = mode === 'after-write';
        assert.equal(fs.existsSync(effect), written);
        if (written) {
          assert.equal(fs.readFileSync(effect, 'utf8'), 'written-once');
          assert.equal(fs.readFileSync(count, 'utf8'), 'write\n');
        }
        const evidence = `测试PID ${child.pid} 已SIGKILL且ESRCH；独立读盘：${written ?
          'output.txt=written-once，write-count仅1次，不重放' : 'output.txt不存在，无写入，不重放'}`;
        const reconciled = await api('POST', `/api/sessions/${session.id}/reconcile`, {evidence});
        assert.equal(reconciled.status, 'idle');
        assert.deepEqual(reconciled.pendingTools, []);
        assert.equal(reconciled.reconciliation, evidence);
        const store = new Store(path.join(folder, 'recovery.sqlite'));
        try {
          let requests = 0;
          const app = new Application(store, settingsFor(folder), {transport: async (url, request) => {
            requests++;
            assert(request.body.includes('保留目标：只写一次'));
            return reply('已按核对结果继续，无重复写')();
          }});
          const continued = await app.dispatch('POST', `/api/sessions/${session.id}/prompt`, {prompt: '核对后继续'});
          assert.equal(continued.status, 'ended');
          assert.equal(requests, 1);
          assert.deepEqual(continued.messages.filter(message => message.role !== 'system')
            .slice(0, reopened.messages.length), reopened.messages);
        } finally { store.close(); }
        assert.equal(fs.existsSync(effect), written);
        if (written) assert.equal(fs.readFileSync(count, 'utf8'), 'write\n');
        fs.writeFileSync(path.join(folder, 'process-evidence.json'), JSON.stringify({
          pid: child.pid, mode, exit: killed, database: 'recovery.sqlite', session: session.id,
          task: task.id, before: alive, reopened, reconciliation: evidence,
          actualWrites: written ? 1 : 0, realProvider: false, httpOrUI: false
        }, null, 2));
      } finally {
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
        await closed;
      }
    });
  }
}
