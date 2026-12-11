import assert from 'node:assert/strict';
import {spawn, spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {ConversationApplication} from '../src/application/conversations.mjs';
import {parseCommand} from '../src/application/commands.mjs';
import {newTaskFingerprint} from '../src/application/new-task-command.mjs';
import {redact} from '../src/infrastructure/config.mjs';
import {sqliteCommandReceipts} from '../src/infrastructure/sqlite-command-receipts.mjs';
import {Store} from '../src/infrastructure/store.mjs';
import {settingsFor} from './accept.mjs';

assert.equal(process.platform, 'darwin', 'test commit gate uses macOS dyld');
assert.equal(process.argv.length, 2, 'test takes no external database path');
const root = fs.realpathSync(fileURLToPath(new URL('../', import.meta.url)));
const tmp = path.join(root, 'tmp');
assert.equal(fs.realpathSync(tmp), tmp);
const directory = fs.mkdtempSync(path.join(tmp, 'rust-new-task-recovery-'));
const target = path.join(tmp, 'rust-new-task-target');
const probe = path.join(directory, 'commit-gate.dylib');
const binary = path.join(target, 'debug/teamharness-sqlite-new-task');
const request = {text: '/new_task 合成回执恢复 @A @B', request_id: 'recovery.same-key', run: true};
const fingerprint = newTaskFingerprint(request.text, request.run);
const key = `command-receipt-v2:${createHash('sha256').update(request.request_id).digest('hex')}`;
const parsed = parseCommand(request.text);
const input = JSON.stringify({
  team: 'default', at: 1_800_000_030_000, body: redact(parsed.raw).trim(),
  title: redact(parsed.title).trim(), goal: redact(parsed.goal).trim(), acceptance: redact(parsed.acceptance).trim(),
  agents: parsed.agents, run: request.run, status: 'ready', dispatchAgents: ['A', 'B', 'C'], key, fingerprint,
});
const env = {...process.env, TEAMHARNESS_COMMAND_PARSER: 'js'};
process.env.TEAMHARNESS_COMMAND_PARSER = 'js';
delete env.DYLD_INSERT_LIBRARIES;
delete env.TEAMHARNESS_NEW_TASK_TEST_GATE;

function build(command, args) {
  const result = spawnSync(command, args, {cwd: root, env, encoding: 'utf8', timeout: 60_000});
  if (result.error) throw result.error;
  assert.equal(result.status, 0, result.stderr);
}
build(process.env.CARGO || 'cargo', ['build', '--offline', '--locked', '--manifest-path',
  'src/prototypes/sqlite-new-task/Cargo.toml', '--target-dir', target]);
build('cc', ['-Wall', '-Wextra', '-Werror', '-dynamiclib', 'tests/fixtures/sqlite-new-task-gate.c', '-lsqlite3', '-o', probe]);

async function withApp(file, action) {
  const store = new Store(file);
  try {
    const app = new ConversationApplication(store, settingsFor(directory), {databasePath: file,
      transport: () => assert.fail('model execution is forbidden')});
    app.teamService.scheduleDispatch = () => assert.fail('Node replay must not schedule');
    try {
      return await action(app, store);
    } finally {
      app.closeConversations();
    }
  } finally {
    store.close();
  }
}

const seed = path.join(directory, 'seed.sqlite');
await withApp(seed, (_app, store) => store.put('fixture:rust-new-task', true));
assert(!fs.existsSync(`${seed}-wal`));
function copy(name) {
  const file = path.join(directory, `${name}.new-task-fixture.sqlite`);
  fs.copyFileSync(seed, file, fs.constants.COPYFILE_EXCL);
  return file;
}

const children = new Set();
function launch(file, phase) {
  const child = spawn(binary, [file], {cwd: root, stdio: ['pipe', 'pipe', 'pipe', 'pipe'], env: phase ?
    {...env, DYLD_INSERT_LIBRARIES: probe, TEAMHARNESS_NEW_TASK_TEST_GATE: phase} : env});
  children.add(child);
  const entered = Promise.withResolvers();
  let stdout = '';
  let stderr = '';
  const timeout = setTimeout(() => child.kill('SIGKILL'), 10_000);
  const exited = new Promise(resolve => {
    let launchError;
    child.once('error', error => { launchError = error; });
    child.once('close', (code, signal) => {
      clearTimeout(timeout);
      children.delete(child);
      resolve({code, signal, stdout, stderr, launchError});
    });
  });
  child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
  child.stderr.setEncoding('utf8').on('data', chunk => {
    stderr += chunk;
    if (phase && stderr.includes(`NEW_TASK_${phase.toUpperCase()}_COMMIT\n`)) entered.resolve();
  });
  child.stdin.on('error', () => {});
  child.stdio[3].on('error', () => {});
  child.stdin.end(input);
  return {
    child, exited,
    async waitAtGate() {
      const exit = await Promise.race([entered.promise, exited]);
      assert.equal(exit, undefined, JSON.stringify(exit));
    },
    release: () => child.stdio[3].end('G'),
  };
}

function reply(result) {
  assert.ifError(result.launchError);
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.signal, null);
  return JSON.parse(result.stdout);
}

async function snapshot(file) {
  return withApp(file, (_app, store) => {
    const rows = sql => store.database.prepare(sql).all().map(row => ({...row}));
    assert.deepEqual(rows('PRAGMA integrity_check'), [{integrity_check: 'ok'}]);
    return {
      receipts: rows("SELECT * FROM records WHERE key LIKE 'command-receipt%' ORDER BY key"),
      generation: store.get('control:run-generation'),
      counters: rows('SELECT * FROM ledger_counter ORDER BY name'),
      tasks: rows('SELECT * FROM ledger_task ORDER BY id'),
      grants: rows('SELECT * FROM ledger_grant ORDER BY id'),
      messages: rows('SELECT * FROM ledger_message ORDER BY seq'),
      stream: rows('SELECT * FROM stream ORDER BY seq'),
      search: rows('SELECT rowid,* FROM ledger_search ORDER BY rowid'),
      dispatch: rows('SELECT * FROM team_dispatch ORDER BY id'),
    };
  });
}

async function verifyReplay(file, committed) {
  assert.equal(committed.generation, 1);
  assert.deepEqual(committed.counters, ['G', 'M', 'T'].map(name => ({name, value: 1})));
  assert.deepEqual(committed.tasks.map(row => row.id), ['T-0001']);
  assert.deepEqual(committed.grants.map(row => [row.id, row.used_by]), [['G-0001', 'user']]);
  assert.deepEqual(committed.messages.map(row => row.id), ['M-0001']);
  assert.deepEqual(committed.stream.map(row => row.kind), ['user', 'task_created']);
  assert.equal(committed.search.length, 2);
  assert.deepEqual(committed.dispatch.map(row => [row.agent, row.generation, row.status, JSON.parse(row.context)]),
    ['A', 'B'].map(agent => [agent, 1, 'pending', {taskId: 'T-0001'}]));
  assert.deepEqual(committed.receipts.map(row => row.key), [key]);
  const stored = await withApp(file, (_app, store) => sqliteCommandReceipts(store).read(request.request_id));
  assert.equal(stored.fingerprint, fingerprint);
  assert.equal(stored.result.task.id, 'T-0001');
  assert.equal(stored.result.grant.id, 'G-0001');
  const expected = {...stored.result, stopped: [], dispatched: false, replayed: true};
  const rustReplay = reply(await launch(file).exited);
  assert.deepEqual(rustReplay, expected);
  const nodeReplay = await withApp(file, app => app.dispatch('POST', '/api/v2/conversations/default/chat', request));
  assert.deepEqual(nodeReplay, expected);
  assert.deepEqual(await snapshot(file), committed);
  return stored;
}

try {
  const contested = copy('contested');
  const winner = launch(contested, 'before');
  await winner.waitAtGate();
  const contender = launch(contested);
  assert.notEqual(contender.child.pid, winner.child.pid);
  const busy = await contender.exited;
  assert.ifError(busy.launchError);
  assert.equal(busy.code, 1);
  assert.equal(busy.stdout, '');
  assert.match(busy.stderr, /SQLite status 5: database is locked/);
  winner.release();
  const created = reply(await winner.exited);
  assert.equal(created.task.id, 'T-0001');
  assert.equal(created.dispatched, true);
  assert.equal(created.replayed, undefined);
  const committed = await snapshot(contested);
  const retained = await verifyReplay(contested, committed);
  assert.deepEqual(created, {...retained.result, stopped: [], dispatched: true});
  console.log('same-key competition: second Rust PID hit SQLITE_BUSY; after commit, Rust and Node replayed one receipt');

  const lost = copy('lost-response');
  const writer = launch(lost, 'after');
  await writer.waitAtGate();
  assert(writer.child.kill('SIGKILL'));
  const killed = await writer.exited;
  assert.ifError(killed.launchError);
  assert.deepEqual([killed.code, killed.signal, killed.stdout], [null, 'SIGKILL', '']);
  const reopened = await snapshot(lost);
  assert.deepEqual(reopened, committed);
  await verifyReplay(lost, reopened);
  console.log('lost response: SIGKILL after SQLite committed and before stdout; both retries kept the original writes');
  fs.writeFileSync(path.join(directory, 'committed.json'), JSON.stringify(reopened, null, 2));
  console.log(`2/2 real-process scenarios; artifacts ${directory}`);
} finally {
  for (const child of children) child.kill('SIGKILL');
}
