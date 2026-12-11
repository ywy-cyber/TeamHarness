import assert from 'node:assert/strict';
import {spawn, spawnSync} from 'node:child_process';
import {once} from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import {createInterface} from 'node:readline';
import {setTimeout as delay} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';
import {ConversationApplication} from '../src/application/conversations.mjs';
import {Ledger} from '../src/infrastructure/ledger.mjs';
import {Store} from '../src/infrastructure/store.mjs';
import {settingsFor} from './accept.mjs';

assert.equal(process.argv.length, 2);
const root = fs.realpathSync(fileURLToPath(new URL('../', import.meta.url)));
const tmp = path.join(root, 'tmp');
assert.equal(fs.realpathSync(tmp), tmp);
const directory = fs.mkdtempSync(path.join(tmp, 'r5-saved-writers-'));
const fixture = path.join(directory, 'fixture.r5-runtime');
fs.mkdirSync(fixture);
const database = path.join(fixture, 'root.manual-dispatch-fixture.sqlite');
const target = path.join(tmp, 'r5-runtime-composition-target');
for (const crate of ['r5-sealed-api', 'team-runtime-host', 'sqlite-manual-dispatch']) {
  const build = spawnSync(process.env.CARGO || 'cargo', ['build', '--offline', '--locked', '--manifest-path',
    `src/prototypes/${crate}/Cargo.toml`, '--target-dir', target], {cwd: root, encoding: 'utf8', timeout: 60_000});
  assert.ifError(build.error);
  assert.equal(build.status, 0, build.stderr);
}
const binary = name => path.join(target, 'debug', `teamharness-${name}`);
const serve = ['serve-runtime', database, binary('team-runtime-host'), binary('sqlite-manual-dispatch'),
  '--pi-node', process.execPath];

function nodeApp() {
  const store = new Store(database);
  const app = new ConversationApplication(store, settingsFor(directory), {
    databasePath: database, transport: () => assert.fail('unexpected Node transport'),
  });
  return {app, close() { app.closeConversations(); store.close(); }};
}
const setup = nodeApp();
let left;
let right;
try {
  left = setup.app.createConversation({title: '合成左侧', agents: ['A']});
  right = setup.app.createConversation({title: '合成右侧', agents: ['B']});
} finally { setup.close(); }
const fileOf = id => id === 'default' ? database : path.join(`${database}.conversations`, `${id}.sqlite`);
const cases = [
  {id: 'default', agents: ['A', 'B', 'C'], text: '默认会话独立正文'},
  {id: left.id, agents: ['A'], text: '左侧会话独立正文'},
  {id: right.id, agents: ['B'], text: '右侧会话独立正文'},
];
for (const {id, agents} of cases) {
  const store = new Store(fileOf(id));
  try {
    store.put('fixture:rust-r4-recovery-team', 'fixture');
    store.put('fixture:r5-runtime-writer', true);
    if (id !== 'default') store.put('fixture:r5-runtime-conversation', id);
    new Ledger(store, {teamId: 'fixture', participants: agents});
  } finally { store.close(); }
}

function bootRejected(pattern) {
  const rejected = spawnSync(binary('r5-sealed-api'), serve, {cwd: root, encoding: 'utf8', timeout: 5000});
  assert.ifError(rejected.error);
  assert.equal(rejected.status, 1, rejected.stderr);
  assert.equal(rejected.stdout, '');
  assert.match(rejected.stderr, pattern);
}

const leftPath = fileOf(left.id);
const rightPath = fileOf(right.id);
const spare = `${leftPath}.spare`;
const taskKey = 'ui-retry:same-key';
const taskInput = [
  {id: 'default', agent: 'C', title: '默认任务'},
  {id: left.id, agent: 'A', title: '保存任务'},
].map(item => ({...item, body: {text: `\uFEFF/New_Task ${item.title} 😀 | 目标 | 验收 @${item.agent}\u00a0`,
  run: true, request_id: taskKey}}));
const taskReceipts = new Map();
fs.renameSync(leftPath, spare);
try {
  fs.linkSync(rightPath, leftPath);
  bootRejected(/isolated writable runtime fixture/);
  fs.unlinkSync(leftPath);
  fs.symlinkSync(rightPath, leftPath);
  bootRejected(/isolated writable runtime fixture/);
  fs.unlinkSync(leftPath);
  fs.copyFileSync(rightPath, leftPath);
  bootRejected(/saved writer conversation identity mismatch/);
} finally {
  if (fs.existsSync(leftPath)) fs.unlinkSync(leftPath);
  fs.renameSync(spare, leftPath);
}
console.log('3/3 saved writer startup guards: hardlink, symlink, wrong conversation marker');

const child = spawn(binary('r5-sealed-api'), serve, {cwd: root, detached: true, stdio: ['pipe', 'pipe', 'pipe'],
  env: {...process.env, TEAMHARNESS_FIXTURE_EXIT_ON_STDIN_EOF: '1'}});
const closed = once(child, 'close');
const output = createInterface({input: child.stdout});
const diagnostics = createInterface({input: child.stderr});
const waiting = new Map();
let failures = '';
diagnostics.on('line', line => {
  try {
    const event = JSON.parse(line);
    if (event.event === 'pi_waiting') {
      const ids = waiting.get(event.session) ?? new Set();
      ids.add(event.id);
      waiting.set(event.session, ids);
    }
  } catch { failures += `${line}\n`; }
});
const terminate = () => {
  try { process.kill(-child.pid, 'SIGKILL'); } catch (error) { if (error.code !== 'ESRCH') throw error; }
};
const watchdog = setTimeout(terminate, 15_000);
try {
  const ready = await Promise.race([once(output, 'line'), closed.then(() => null)]);
  assert(ready, failures);
  const {address} = JSON.parse(ready[0]);
  assert.match(address, /^127\.0\.0\.1:[1-9]\d*$/);
  bootRejected(/fixture already has a host: physical database lock/);
  async function send(endpoint, body, status = 200) {
    const reply = await fetch(`http://${address}${endpoint}`, {signal: AbortSignal.timeout(5000),
      ...(body === undefined ? {} : {method: 'POST', body: JSON.stringify(typeof body === 'string' ? {text: body} : body)})});
    assert.equal(reply.status, status);
    return reply.json();
  }
  const prefix = id => `/api/v2/conversations/${id}`;
  const sent = await Promise.all(cases.map(({id, text}) =>
    send(id === 'default' ? '/api/v2/chat' : `${prefix(id)}/chat`, text)));
  for (const [index, receipt] of sent.entries()) {
    assert.equal(receipt.message.body, cases[index].text);
    assert.deepEqual(receipt.message.targets, cases[index].agents);
  }
  const timeout = Date.now() + 8000;
  while (!cases.every(({id, agents}) => waiting.get(id)?.size === agents.length) && Date.now() < timeout) await delay(15);
  for (const {id, text, agents} of cases) {
    assert.equal(waiting.get(id)?.size, agents.length, failures);
    const result = await send(`${prefix(id)}/state`);
    assert.deepEqual(result.running, agents);
    assert.deepEqual(result.messages.map(row => row.body), [text]);
  }

  fs.renameSync(leftPath, spare);
  try {
    fs.copyFileSync(spare, leftPath);
    assert.equal((await send(`${prefix(left.id)}/chat`, 'wrong inode', 400)).error, 'sealed_store');
    assert.deepEqual((await send(`${prefix(right.id)}/state`)).messages.map(row => row.body), [cases[2].text]);
  } finally {
    fs.unlinkSync(leftPath);
    fs.renameSync(spare, leftPath);
  }

  const defaultChat = '/api/v2/chat';
  const savedChat = `${prefix(left.id)}/chat`;
  assert.equal((await send(defaultChat, {text: '/new_task', request_id: 'usage'}, 400)).error, 'command');
  assert.equal((await send(savedChat, {text: '/new_task bad @B', request_id: 'bad-member'}, 400)).error, 'targets');
  assert.equal((await send(savedChat, {text: '/new_task invalid key', request_id: 'bad key'}, 400)).error, 'request_id');
  const beforeTasks = await send(`${prefix(left.id)}/state`);
  assert.deepEqual(beforeTasks.tasks, []);
  assert.deepEqual(beforeTasks.running, ['A']);

  for (const {id, agent, title, body} of taskInput) {
    const created = await send(id === 'default' ? defaultChat : savedChat, body);
    assert.equal(created.kind, 'new_task');
    assert.equal(created.task.title, `${title} 😀`);
    assert.deepEqual(created.agents, [agent]);
    assert.equal(created.dispatched, true);
    assert.equal(created.deferred, false);
    taskReceipts.set(id, created);
  }
  for (const {id, agent, body} of taskInput) {
    const created = taskReceipts.get(id);
    const retry = await send(`${prefix(id)}/chat`, body);
    assert.deepEqual(retry, {...created, stopped: [], dispatched: false, replayed: true});
    assert.equal((await send(`${prefix(id)}/chat`, {...body, run: false}, 400)).error, 'idempotency_conflict');
    const expectedStarts = cases.find(entry => entry.id === id).agents.length + 1;
    const taskDeadline = Date.now() + 5000;
    while (waiting.get(id)?.size !== expectedStarts && Date.now() < taskDeadline) await delay(15);
    assert.equal(waiting.get(id)?.size, expectedStarts, failures);
    const state = await send(`${prefix(id)}/state`);
    assert.deepEqual(state.running, [agent]);
    assert.deepEqual(state.tasks.map(task => task.id), [created.task.id]);
    assert.deepEqual(state.messages.map(message => message.body),
      [cases.find(entry => entry.id === id).text, body.text.trim()]);
  }

  const leftStopped = await send(`${prefix(left.id)}/stop`, {});
  assert.equal(leftStopped.stopped.length, 1);
  assert.match(leftStopped.stopped[0], /^dispatch:\d+$/);
  assert.deepEqual(await send(`${prefix(left.id)}/stop`, {}), {stopped: []});
  const leftState = await send(`${prefix(left.id)}/state`);
  assert.deepEqual(leftState.running, []);
  assert.deepEqual(leftState.queued, []);
  assert.deepEqual((await send(`${prefix('default')}/state`)).running, ['C']);
  assert.deepEqual((await send(`${prefix(right.id)}/state`)).running, ['B']);
  const defaultStopped = await send('/api/v2/stop', {});
  assert.equal(defaultStopped.stopped.length, 1);
  assert.deepEqual(await send(`${prefix('default')}/stop`, {}), {stopped: []});
  assert.deepEqual((await send(`${prefix('default')}/state`)).running, []);
  const slashStopped = await send(`${prefix(right.id)}/chat`, {text: '/stop', run: true});
  assert.equal(slashStopped.kind, 'stop');
  assert.equal(slashStopped.stopped.length, 1);
  assert.deepEqual((await send(`${prefix(right.id)}/state`)).running, []);
  child.stdin.end();
  assert.deepEqual(await closed, [0, null], failures);
} finally {
  clearTimeout(watchdog);
  terminate();
  await closed;
  output.close();
  diagnostics.close();
}

const reopened = nodeApp();
try {
  for (const {id, text} of cases) {
    const result = await reopened.app.dispatch('GET', `/api/v2/conversations/${id}/state`);
    const input = taskInput.find(item => item.id === id);
    assert.deepEqual(result.messages.map(row => row.body), input ? [text, input.body.text.trim()] : [text]);
    assert.deepEqual(result.running, []);
    assert.deepEqual(result.queued, []);
    if (input) {
      const created = taskReceipts.get(id);
      assert.deepEqual(result.tasks.map(task => task.id), [created.task.id]);
      assert.deepEqual(await reopened.app.dispatch('POST', `/api/v2/conversations/${id}/chat`, input.body),
        {...created, stopped: [], dispatched: false, replayed: true});
      await assert.rejects(reopened.app.dispatch('POST', `/api/v2/conversations/${id}/chat`, {...input.body, run: false}),
        {code: 'idempotency_conflict'});
      const store = new Store(fileOf(id));
      try {
        assert.equal(store.database.prepare('SELECT count(*) AS total FROM ledger_grant WHERE used_at IS NOT NULL').get().total, 1);
        assert.equal(store.database.prepare("SELECT count(*) AS total FROM team_dispatch WHERE json_extract(context,'$.taskId')=?")
          .get(created.task.id).total, 1);
      } finally { store.close(); }
    }
  }
} finally { reopened.close(); }
console.log(`3/3 saved writer runtime checks: second candidate lock, live inode drift, and three parallel Pi sessions with Node path reopen; ${directory}`);
console.log('2/2 HTTP new_task on default/saved: same-key replay and conflict, visible Pi, Node replay plus one grant and dispatch');
console.log('1/1 public stop and slash stop: cancelled only the selected session, idle retry and default aliases');
