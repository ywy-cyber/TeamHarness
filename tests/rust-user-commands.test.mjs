import assert from 'node:assert/strict';
import {spawn, spawnSync} from 'node:child_process';
import {once} from 'node:events';
import {mkdirSync, mkdtempSync} from 'node:fs';
import {join} from 'node:path';
import {createInterface} from 'node:readline';
import {setTimeout as sleep} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';
import test from 'node:test';
import {Runtime} from '../src/application/runtime.mjs';
import {TeamService} from '../src/application/team-service.mjs';
import {Ledger} from '../src/infrastructure/ledger.mjs';
import {SqliteDispatch} from '../src/infrastructure/sqlite-dispatch.mjs';
import {Store} from '../src/infrastructure/store.mjs';
import {Trace} from '../src/infrastructure/trace.mjs';
import {providerConfigEnv} from '../src/prototypes/team-runtime-host/provider-settings.mjs';
import {settingsFor} from './accept.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const work = mkdtempSync(join(root, 'tmp/g109-commands-'));
const target = join(root, 'tmp/g86-build');
const [front, host, worker] = ['r5-sealed-api', 'team-runtime-host', 'sqlite-manual-dispatch'].map(crate => {
  const built = spawnSync(process.env.CARGO ?? join(process.env.HOME, '.cargo/bin/cargo'),
    ['build', '--offline', '--locked', '--target-dir', target, '--manifest-path', `src/prototypes/${crate}/Cargo.toml`],
    {cwd: root, encoding: 'utf8', timeout: 90000});
  assert.ifError(built.error);
  assert.equal(built.status, 0, built.stderr);
  return join(target, 'debug', `teamharness-${crate}`);
});
process.env.TEAMHARNESS_COMMAND_PARSER = 'js';
const teamId = 'fixture';
const participants = ['A', 'B'];

function fixture(name) {
  const directory = join(work, `${name}.r5-runtime`);
  mkdirSync(directory);
  const file = join(directory, 'seed.manual-dispatch-fixture.sqlite');
  const inspect = fn => {
    const store = new Store(file);
    try { return fn(store, new Ledger(store, {teamId})); } finally { store.close(); }
  };
  inspect((store, ledger) => {
    for (const marker of ['rust-r4-candidate', 'rust-manual-dispatch', 'r5-runtime-writer']) store.put(`fixture:${marker}`, true);
    store.put('fixture:rust-r4-recovery-team', teamId);
    store.put('control:run-generation', 7);
    participants.forEach(agent => ledger.addAgent(agent));
    const task = ledger.createTask({title: '合成任务', goal: '目标', acceptance: '验收', owner: 'A',
      grantId: ledger.issueGrant({kind: 'new_task', message: '合成建任务授权'}).id});
    ledger.createEvent({title: '既有未结事项', taskId: task.id, assignee: ['A'], createdBy: 'user'});
    const dispatches = new SqliteDispatch(store);
    dispatches.enqueue(7, 'A', {taskId: task.id});
    new Trace(store).initialize();
  });
  return {file, inspect};
}

function comparable(value) {
  if (Array.isArray(value)) return value.map(comparable);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key,
    /^(created_at|closed_at|expires_at|used_at|updated_at|at)$/.test(key) && typeof item === 'number' ? 'clock' : comparable(item)]));
}

async function runNode(file, commands) {
  const store = new Store(file);
  const ledger = new Ledger(store, {teamId});
  const runtime = new Runtime(store);
  const team = new TeamService({store, ledger, runtime, participants, settingsOf: () => settingsFor(work),
    transport: () => assert.fail('model transport forbidden in this fixture')});
  team.scheduleDispatch = () => {};
  try {
    const receipts = [];
    for (const [text, run] of commands) receipts.push(await team.command(text, {run}));
    return receipts;
  } finally { store.close(); }
}

function launch(context, database) {
  const env = {...process.env, TEAMHARNESS_FIXTURE_EXIT_ON_STDIN_EOF: '1'};
  delete env[providerConfigEnv];
  const child = spawn(front, ['serve-runtime', database, host, worker, '--pi-node', process.execPath],
    {cwd: root, env, stdio: ['pipe', 'pipe', 'pipe']});
  const closed = once(child, 'close');
  let diagnostics = '';
  child.stderr.on('data', data => { diagnostics += data; });
  context.after(async () => {
    child.stdin.end();
    const guard = setTimeout(() => child.kill(), 3000);
    try { await closed; } finally { clearTimeout(guard); }
  });
  const output = createInterface({input: child.stdout});
  return {
    async request(path, text, run) {
      const [line] = await (this.ready ??= Promise.race([once(output, 'line', {signal: AbortSignal.timeout(5000)}),
        closed.then(() => assert.fail(diagnostics))]));
      const {address} = JSON.parse(line);
      assert.match(address, /^127\.0\.0\.1:\d+$/);
      assert.notEqual(address, '127.0.0.1:8765');
      const response = await fetch(`http://${address}${path}`, {signal: AbortSignal.timeout(6000),
        ...(text === undefined ? {} : {method: 'POST', headers: {'Content-Type': 'application/json'},
          body: JSON.stringify({text, run})})});
      return {status: response.status, body: await response.json()};
    },
    diagnostics: () => diagnostics,
  };
}

function snapshot(fixture) {
  return fixture.inspect((store, ledger) => ({generation: store.get('control:run-generation'),
    messages: ledger.listMessages(), tasks: ledger.listTasks(), events: ledger.listEvents(),
    stream: ledger.recentStream(), grants: store.database.prepare('SELECT * FROM ledger_grant ORDER BY id').all(),
    dispatches: store.database.prepare('SELECT generation,agent,context,status FROM team_dispatch ORDER BY id').all()}));
}

const close = '/satisfy_task T-0001 独立验收记录 @正文';
const unlinked = '/event 新独立事项 | 正文含 @字符 以及说明 @B';
const linked = '/event 关联已结任务 | 保留旧事项 @A --task T-0001';

test('real Node commands and Rust candidate HTTP agree on task close and event records', {timeout: 20000}, async context => {
  const node = fixture('node');
  const rust = fixture('rust');
  const candidate = launch(context, rust.file);
  const commands = [[close, true], [unlinked, false], [linked, false]];
  const expected = await runNode(node.file, commands);
  for (const [index, [text, run]] of commands.entries()) {
    const result = await candidate.request('/api/v2/conversations/default/chat', text, run);
    assert.equal(result.status, 200, JSON.stringify(result.body));
    assert.deepEqual(comparable(result.body), comparable(expected[index]));
  }
  const actual = snapshot(rust);
  assert.deepEqual(comparable(actual), comparable(snapshot(node)));
  assert.equal(actual.grants.at(-1).kind, 'satisfy_task');
  assert.equal(actual.grants.at(-1).task_id, 'T-0001');
  assert.equal(actual.grants.at(-1).used_by, 'user');
  assert.equal(actual.tasks[0].close_evidence, '独立验收记录 @正文');
  assert.equal(actual.events.find(event => event.id === 'E-0001').status, 'proposed');
  assert.deepEqual(actual.dispatches.map(row => row.status), ['discarded']);
  const again = await candidate.request('/api/v2/chat', close);
  assert.equal(again.status, 400);
  assert.equal(again.body.error, 'task');
  assert.deepEqual(snapshot(rust), actual);
  const state = await candidate.request('/api/v2/state');
  assert.deepEqual(state.body.tasks, actual.tasks);
  assert.deepEqual(state.body.events.map(event => event.id).sort(), ['E-0001', 'E-0002', 'E-0003']);
});

test('grant and dispatch faults roll back command effects before the host refreshes', {timeout: 20000}, async context => {
  const rust = fixture('rollback');
  const candidate = launch(context, rust.file);
  assert.equal((await candidate.request('/api/v2/state')).status, 200);
  for (let attempt = 0; attempt < 150 && !candidate.diagnostics().includes('pi_waiting'); attempt++) await sleep(20);
  assert(candidate.diagnostics().includes('pi_waiting'));
  const before = snapshot(rust);
  for (const [trigger, text] of [
    ["BEFORE UPDATE ON ledger_task WHEN NEW.status='done'", close],
    ['BEFORE INSERT ON team_dispatch WHEN NEW.generation=8', unlinked],
  ]) {
    rust.inspect(store => store.database.exec(`CREATE TRIGGER injected ${trigger}
      BEGIN SELECT RAISE(ABORT,'synthetic failure'); END`));
    const failure = await candidate.request('/api/v2/chat', text, true);
    assert.equal(failure.status, 400);
    assert.match(failure.body.message, /synthetic failure/);
    assert.deepEqual(snapshot(rust), before);
    rust.inspect(store => store.database.exec('DROP TRIGGER injected'));
  }
  const event = await candidate.request('/api/v2/chat', unlinked, true);
  assert.equal(event.status, 200, JSON.stringify(event.body));
  assert.equal(event.body.dispatched, true);
  const actual = snapshot(rust);
  assert.equal(actual.generation, 8);
  assert.equal(actual.dispatches[0].status, 'discarded');
  assert.deepEqual(actual.dispatches.slice(1).map(row => [row.generation, row.agent, JSON.parse(row.context)]),
    [[8, 'B', {taskId: null, eventId: 'E-0002'}]]);
});
