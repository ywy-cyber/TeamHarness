import assert from 'node:assert/strict';
import {spawn, spawnSync} from 'node:child_process';
import {once} from 'node:events';
import {mkdirSync, mkdtempSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {createInterface} from 'node:readline';
import test from 'node:test';
import {setTimeout as sleep} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';
import {Runtime} from '../src/application/runtime.mjs';
import {TeamService} from '../src/application/team-service.mjs';
import {Ledger} from '../src/infrastructure/ledger.mjs';
import {SqliteDispatch} from '../src/infrastructure/sqlite-dispatch.mjs';
import {Store} from '../src/infrastructure/store.mjs';
import {Trace} from '../src/infrastructure/trace.mjs';
import {settingsFor} from './accept.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const work = mkdtempSync(join(root, 'tmp/g116-members-'));
const target = join(root, 'tmp/g116-target');
const built = ['r5-sealed-api', 'team-runtime-host', 'sqlite-manual-dispatch'].map(crate => {
  const result = spawnSync(process.env.CARGO ?? join(process.env.HOME, '.cargo/bin/cargo'),
    ['build', '--offline', '--locked', '--target-dir', target, '--manifest-path', `src/prototypes/${crate}/Cargo.toml`],
    {cwd: root, encoding: 'utf8', timeout: 90000});
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  return join(target, 'debug', `teamharness-${crate}`);
});
process.env.TEAMHARNESS_COMMAND_PARSER = 'js';
const [front, host, worker] = built;
const teamId = 'fixture';
const participants = ['A', 'B'];
const config = {active: 'default', profiles: {
  default: {model: 'fixture/default', network: false, tools: []},
  extra: {model: 'fixture/extra', network: false, tools: []},
}, agent_presets: {A: 'default', B: 'default', C: 'extra'}};

function fixture(name, pending = false) {
  const directory = join(work, `${name}.r5-runtime`);
  mkdirSync(directory);
  writeFileSync(join(directory, 'fixture-config.json'), JSON.stringify(config));
  const file = join(directory, 'seed.manual-dispatch-fixture.sqlite');
  const inspect = callback => {
    const store = new Store(file);
    try { return callback(store, new Ledger(store, {teamId})); } finally { store.close(); }
  };
  inspect((store, ledger) => {
    for (const marker of ['rust-r4-candidate', 'rust-manual-dispatch', 'r5-runtime-writer']) store.put(`fixture:${marker}`, true);
    store.put('fixture:rust-r4-recovery-team', teamId);
    store.put('control:run-generation', 7);
    participants.forEach(agent => ledger.addAgent(agent));
    const dispatches = new SqliteDispatch(store);
    if (pending) dispatches.enqueue(7, 'A', {});
    new Trace(store).initialize();
  });
  return {file, inspect};
}

function stripClock(input) {
  if (Array.isArray(input)) return input.map(stripClock);
  if (!input || typeof input !== 'object') return input;
  return Object.fromEntries(Object.entries(input).map(([key, value]) => [key,
    /^(at|created_at|joined_at|updated_at)$/.test(key) && typeof value === 'number' ? 'clock' : stripClock(value)]));
}

function projection(fix) {
  return fix.inspect((store, ledger) => ({
    generation: store.get('control:run-generation'),
    roster: ledger.listRoster({includeInactive: true}),
    messages: ledger.listMessages(),
    stream: ledger.recentStream(),
    dispatches: store.database.prepare('SELECT id,generation,agent,status FROM team_dispatch ORDER BY id').all(),
  }));
}

function launch(context, database) {
  const env = {HOME: process.env.HOME, PATH: process.env.PATH, TEAMHARNESS_FIXTURE_EXIT_ON_STDIN_EOF: '1'};
  const child = spawn(front, ['serve-runtime', database, host, worker, '--pi-node', process.execPath],
    {cwd: root, env, stdio: ['pipe', 'pipe', 'pipe']});
  child.stdin.on('error', () => {});
  const exited = once(child, 'close');
  const output = createInterface({input: child.stdout});
  let diagnostic = '';
  child.stderr.on('data', data => { diagnostic += data; });
  let closed;
  const close = () => closed ??= (async () => {
    child.stdin.end();
    const timer = setTimeout(() => child.kill(), 3000);
    try { assert.deepEqual(await exited, [0, null], diagnostic); }
    finally { clearTimeout(timer); }
  })();
  context.after(close);
  const ready = Promise.race([once(output, 'line', {signal: AbortSignal.timeout(5000)}), exited.then(() => {
    throw new Error(diagnostic || 'candidate exited');
  })]).then(([line]) => {
    const {address} = JSON.parse(line);
    assert.match(address, /^127\.0\.0\.1:\d+$/);
    assert.notEqual(address, '127.0.0.1:8765');
    return address;
  });
  return {
    diagnostic: () => diagnostic,
    close,
    async request(path, body) {
      const response = await fetch(`http://${await ready}/api/v2/${path}`, {signal: AbortSignal.timeout(6000),
        ...(body === undefined ? {} : {method: 'POST', headers: {'Content-Type': 'application/json'},
          body: JSON.stringify(typeof body === 'string' ? {text: body} : body)})});
      return {status: response.status, body: await response.json()};
    },
    command(text) { return this.request('conversations/default/chat', text); },
  };
}

test('member commands match Node receipts and SQLite projection and restore the roster on reopen', {timeout: 20000}, async context => {
  const left = fixture('node');
  const right = fixture('rust');
  const candidate = launch(context, right.file);
  const store = new Store(left.file);
  context.after(() => store.close());
  const ledger = new Ledger(store, {teamId});
  const baseline = new TeamService({store, ledger, runtime: new Runtime(store), participants,
    settingsOf: () => settingsFor(work),
    settingsForAgent: agent => config.profiles[config.agent_presets[agent]],
    transport: () => assert.fail('model forbidden')});
  for (const text of ['/help', '/list_agent', '/add_agent @C', '/list_agent', '/remove_agent @B', '/list_agent']) {
    const node = await baseline.command(text);
    const rust = await candidate.command(text);
    assert.equal(rust.status, 200, JSON.stringify(rust.body));
    assert.deepEqual(stripClock(rust.body), stripClock(node));
  }
  assert.deepEqual(stripClock(projection(right)), stripClock(projection(left)));
  const before = projection(right);
  const {body: settings, status} = await candidate.request('conversations');
  assert.equal(status, 200, JSON.stringify(settings));
  assert.equal(settings.presets.find(agent => agent.id === 'C').model, 'fixture/extra');
  const role = await candidate.request('conversations/default/agents/C/role');
  assert.equal(role.status, 200, JSON.stringify(role.body));
  assert.deepEqual(role.body, {agent_ref: null, workspace_prompt: null, workspace_prompt_available: false});
  const unknown = await candidate.command('/add_agent @Unknown');
  assert.equal(unknown.status, 400);
  assert.equal(unknown.body.error, 'agent');
  assert.deepEqual(projection(right), before);
  await candidate.close();
  const closed = projection(right);
  assert.deepEqual(closed, {...before, generation: before.generation + 1});
  const reopened = launch(context, right.file);
  const roster = await reopened.command('/list_agent');
  assert.equal(roster.status, 200);
  assert.deepEqual(roster.body.participants, ['A', 'C']);
  const after = projection(right);
  assert.deepEqual(after.messages, before.messages);
  assert.equal(after.generation, closed.generation);
  assert.deepEqual(after.roster, before.roster);
});

test('queries preserve claimed Pi work and simultaneous removals serialize with the hard stop', {timeout: 20000}, async context => {
  const right = fixture('working', true);
  const candidate = launch(context, right.file);
  assert.equal((await candidate.request('state')).status, 200);
  for (let attempt = 0; attempt < 150 && !candidate.diagnostic().includes('pi_waiting'); attempt++) await sleep(20);
  assert.match(candidate.diagnostic(), /pi_waiting/);
  const before = projection(right);
  assert.equal(before.dispatches[0].status, 'claimed');
  assert.equal((await candidate.command('/help')).status, 200);
  assert.equal((await candidate.command('/list_agent')).status, 200);
  assert.deepEqual(projection(right).dispatches, before.dispatches);
  assert.equal(projection(right).generation, before.generation);
  const results = await Promise.all([candidate.command('/remove_agent @A'), candidate.command('/remove_agent @A')]);
  assert.deepEqual(results.map(result => result.status).sort(), [200, 404]);
  assert.equal(results.find(result => result.status === 404).body.error, 'not_found');
  const after = projection(right);
  assert.equal(after.generation, before.generation + 1);
  assert.equal(after.dispatches[0].status, 'discarded');
  assert.deepEqual(after.roster.map(({agent, active}) => [agent, active]), [['A', false], ['B', true]]);
  assert.equal(after.messages.length, before.messages.length + 1);
  assert.equal(after.stream.filter(item => item.kind === 'agent_removed').length, 1);
  const denied = await candidate.command('/remove_agent @B');
  assert.equal(denied.status, 400);
  assert.equal(denied.body.error, 'agent');
  assert.deepEqual(projection(right), after);
  for (let attempt = 0; attempt < 150 && !candidate.diagnostic().includes('piConfirmed'); attempt++) await sleep(20);
  const interrupted = candidate.diagnostic().split('\n').filter(line => line.startsWith('{')).map(JSON.parse)
    .find(frame => frame.event === 'interrupted');
  const old = before.dispatches[0];
  assert.deepEqual(interrupted, {event: 'interrupted', session: 'default', generation: after.generation,
    cancelled: [old.id], piConfirmed: [old.id]});
  const stale = spawnSync(worker, [right.file, teamId, 'B', String(old.generation), '0', '{}'],
    {cwd: root, encoding: 'utf8', timeout: 5000});
  assert.ifError(stale.error);
  assert.equal(stale.status, 1, stale.stdout);
  assert.match(stale.stderr, /control_stop/);
  assert.deepEqual(projection(right), after);
});

test('a failed multi-member mutation rolls back the stop and stream together', {timeout: 20000}, async context => {
  const right = fixture('atomic', true);
  const candidate = launch(context, right.file);
  assert.equal((await candidate.request('state')).status, 200);
  for (let attempt = 0; attempt < 150 && !candidate.diagnostic().includes('pi_waiting'); attempt++) await sleep(20);
  assert.match(candidate.diagnostic(), /pi_waiting/);
  const before = projection(right);
  right.inspect(store => store.database.exec(`CREATE TRIGGER member_fault BEFORE INSERT ON ledger_roster
    WHEN NEW.agent='C' BEGIN SELECT RAISE(ABORT,'synthetic member insert failure'); END`));
  const failed = await candidate.command('/add_agent @A @C');
  assert.equal(failed.status, 400);
  assert.match(failed.body.message, /synthetic member insert failure/);
  assert.deepEqual(projection(right), before);
  right.inspect(store => store.database.exec('DROP TRIGGER member_fault'));
  const added = await candidate.command('/add_agent @A @C');
  assert.equal(added.status, 200, JSON.stringify(added.body));
  assert.deepEqual(added.body.participants, ['A', 'B', 'C']);
  assert.equal(projection(right).dispatches[0].status, 'discarded');
});

test('racing ordinary chat sees either complete roster and cannot queue removed work after the stop', {timeout: 20000}, async context => {
  const right = fixture('race');
  const candidate = launch(context, right.file);
  const [removal, chat] = await Promise.all([
    candidate.command('/remove_agent @A'), candidate.command('合成普通消息'),
  ]);
  assert.equal(removal.status, 200, JSON.stringify(removal.body));
  assert.equal(chat.status, 200, JSON.stringify(chat.body));
  const removalFirst = removal.body.message.seq < chat.body.message.seq;
  assert.deepEqual(chat.body.message.targets, removalFirst ? ['B'] : ['A', 'B']);
  const after = projection(right);
  assert.equal(after.generation, 8);
  assert.deepEqual(after.dispatches.filter(row => row.agent === 'A').map(row => [row.generation, row.status]),
    removalFirst ? [] : [[7, 'discarded']]);
});

test('saved conversation membership is local and bound to the configured preset across reopen', {timeout: 20000}, async context => {
  const right = fixture('saved');
  const before = projection(right);
  const candidate = launch(context, right.file);
  const created = await candidate.request('conversations', {title: '合成成员会话', agents: ['B']});
  assert.equal(created.status, 200, JSON.stringify(created.body));
  const saved = `conversations/${created.body.id}`;
  const added = await candidate.request(`${saved}/chat`, '/add_agent @C');
  assert.equal(added.status, 200, JSON.stringify(added.body));
  assert.deepEqual(added.body.participants, ['B', 'C']);
  const removed = await candidate.request(`${saved}/chat`, '/remove_agent @B');
  assert.equal(removed.status, 200, JSON.stringify(removed.body));
  assert.deepEqual(removed.body.participants, ['C']);
  assert.deepEqual(projection(right), before);
  await candidate.close();
  const closed = projection(right);
  assert.deepEqual(closed, {...before, generation: before.generation + 1});
  const reopened = launch(context, right.file);
  const state = await reopened.request(`${saved}/state`);
  assert.equal(state.status, 200, JSON.stringify(state.body));
  assert.deepEqual(state.body.agents.map(agent => agent.agent), ['C']);
  const role = await reopened.request(`${saved}/agents/C/role`);
  assert.equal(role.status, 200, JSON.stringify(role.body));
  assert.deepEqual(role.body, {agent_ref: null, workspace_prompt: null, workspace_prompt_available: false});
  assert.deepEqual(projection(right), closed);
});
