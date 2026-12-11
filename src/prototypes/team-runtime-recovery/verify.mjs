import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdtempSync} from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {Ledger} from '../../infrastructure/ledger.mjs';
import {SqliteDispatch} from '../../infrastructure/sqlite-dispatch.mjs';
import {Store} from '../../infrastructure/store.mjs';

assert.equal(process.argv.length, 2, 'No external database inputs');
const root = fileURLToPath(new URL('../../../', import.meta.url));
const directory = mkdtempSync(path.join(root, 'tmp/r4-recovery-'));
const build = path.join(directory, 'build');
const host = process.pid;
const dead = host + 1_000_000;
const peer = host + 2_000_000;
const generation = 8;
const participants = ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H'];
const cargo = process.env.CARGO || path.join(process.env.HOME, '.cargo/bin/cargo');

function command(program, args, error) {
  const result = spawnSync(program, args, {cwd: root, encoding: 'utf8', timeout: 60_000});
  if (result.error) throw result.error;
  assert.equal(result.status, error ? 1 : 0, result.stderr);
  if (error) {
    assert.equal(result.stdout, '');
    assert.match(result.stderr.trim(), error);
  }
  return result.stdout;
}

command(cargo, ['build', '--offline', '--locked', '--target-dir', build, '--manifest-path',
  'src/prototypes/team-runtime-recovery/Cargo.toml']);
const binary = path.join(build, 'debug/teamharness-team-runtime-recovery');
const filename = name => path.join(directory, `${name}.recovery-fixture.sqlite`);

function withStore(file, action) {
  const store = new Store(file);
  try { return action(store); } finally { store.close(); }
}

function seed(name) {
  return withStore(filename(name), store => {
    store.put('fixture:rust-r4-recovery-team', 'default');
    store.put('control:run-generation', generation);
    const ledger = new Ledger(store, {participants});
    const dispatch = new SqliteDispatch(store);
    const enqueue = (agent, context = {}, epoch = generation) => dispatch.enqueue(epoch, agent, context);
    const claimed = (agent, pid, epoch = generation) => {
      const id = enqueue(agent, {}, epoch);
      assert(dispatch.claim(id, epoch));
      store.database.prepare('UPDATE team_dispatch SET claimant_pid=? WHERE id=?').run(pid, id);
      return id;
    };
    for (const [agent, kind, deadline] of [['C', 'review', 120], ['D', 'direct', 200]]) {
      ledger.beginWait(agent, kind, `ref-${agent}`, deadline);
      ledger.putAgentState(agent, {state: 'waiting', chat_cursor: 1});
    }
    ledger.putAgentState('H', {state: 'waiting', inbox_cursor: 3});
    ledger.putAgentState('G', {chat_cursor: 5, inbox_cursor: 9});
    const otherTeam = new Ledger(store, {teamId: 'other-team', participants: ['C']});
    otherTeam.beginWait('C', 'review', 'different team', 1);
    otherTeam.putAgentState('C', {state: 'waiting'});
    return {
      orphan: claimed('A', dead), blocked: enqueue('A'), pending: enqueue('B'), later: enqueue('B'),
      waiting: enqueue('C'), legacy: enqueue('D'), live: claimed('E', peer), unready: enqueue('F'),
      seenChat: enqueue('G', {chatSeq: 5}), seenInbox: enqueue('G', {inboxSeq: 9}), noWait: enqueue('H'),
      oldPending: enqueue('F', {}, 7), oldClaim: claimed('B', dead, 7),
    };
  });
}

function snapshot(name) {
  return withStore(filename(name), store => {
    const db = store.database;
    assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
    const rows = sql => db.prepare(sql).all().map(row => ({...row}));
    return {
      epoch: store.get('control:run-generation'),
      dispatches: rows('SELECT * FROM team_dispatch ORDER BY id'),
      waits: rows('SELECT * FROM ledger_agent_wait ORDER BY team_id, agent'),
      agents: rows('SELECT * FROM ledger_agent_state ORDER BY team_id, agent'),
    };
  });
}

const ids = seed('left');
seed('right');
const isolated = snapshot('right');
const initial = snapshot('left');
const foreignRows = state => [state.waits, state.agents].map(rows => rows.filter(row => row.team_id !== 'default'));
const ready = Object.values(ids).filter(id => id !== ids.unready);
const invoke = (epoch, operation, args, error, team = 'default') =>
  command(binary, [filename('left'), team, String(epoch), operation, ...args.map(String)], error);
const recover = (now, options = {}) => {
  const output = invoke(options.generation ?? generation, 'recover',
    [now, host, JSON.stringify(options.alive ?? [host, peer]), JSON.stringify(ready)], options.error, options.team);
  if (!options.error) return JSON.parse(output);
};
const finish = (id, epoch = generation, owner = host, error) => {
  const output = invoke(epoch, 'finish', [id, owner], error);
  if (!error) assert.deepEqual(JSON.parse(output), {finished: id});
};
const status = (state, id) => state.dispatches.find(row => row.id === id).status;
const calls = [];
function execute({claimed}) { calls.push(...claimed); }

recover(100, {generation: 7, error: /^control_stop$/});
recover(100, {team: 'other-team', error: /^fixture team marker mismatch$/});
assert.deepEqual(snapshot('left'), initial);
withStore(filename('left'), store => store.database.exec(`
  CREATE TRIGGER fixture_fail_claim BEFORE UPDATE OF status ON team_dispatch
  WHEN NEW.status = 'claimed' AND OLD.agent = 'D'
  BEGIN SELECT RAISE(ABORT, 'fixture claim failure'); END
`));
recover(100, {error: /fixture claim failure/});
assert.deepEqual(snapshot('left'), initial);
withStore(filename('left'), store => store.database.exec('DROP TRIGGER fixture_fail_claim'));
const first = recover(100);
assert.deepEqual(first, {claimed: [ids.pending, ids.legacy, ids.noWait], nextDeadline: 120});
execute(first);
const at100 = snapshot('left');
assert.equal(status(at100, ids.orphan), 'needs_check');
assert.equal(status(at100, ids.live), 'claimed');
for (const id of [ids.oldPending, ids.oldClaim]) assert.equal(status(at100, id), 'discarded');
for (const id of [ids.blocked, ids.later, ids.waiting, ids.unready]) assert.equal(status(at100, id), 'pending');
for (const id of [ids.seenChat, ids.seenInbox]) assert.equal(status(at100, id), 'finished');
assert.deepEqual(at100.waits.filter(row => row.team_id === 'default').map(row => row.agent), ['C']);
const agent = (state, name) => state.agents.find(row => row.team_id === 'default' && row.agent === name);
assert.equal(agent(at100, 'C').state, 'waiting');
assert.equal(agent(at100, 'D').state, 'idle');
assert.equal(agent(at100, 'D').chat_cursor, 1);
assert.equal(agent(at100, 'H').state, 'idle');
assert.equal(agent(at100, 'H').inbox_cursor, 3);
assert.deepEqual(foreignRows(at100), foreignRows(initial));

const duplicate = recover(119);
assert.deepEqual(duplicate, {claimed: [], nextDeadline: 120});
execute(duplicate);
assert.deepEqual(snapshot('left'), at100);
finish(ids.oldClaim, 7, dead, /^control_stop$/);
finish(ids.orphan, generation, dead, /^control_stop$/);
finish(ids.pending, generation, peer, /^control_stop$/);
assert.deepEqual(snapshot('left'), at100);
finish(ids.pending);
const deadline = recover(120);
assert.deepEqual(deadline, {claimed: [ids.later, ids.waiting], nextDeadline: null});
execute(deadline);
const at120 = snapshot('left');
assert.equal(agent(at120, 'C').state, 'idle');
assert.equal(agent(at120, 'C').chat_cursor, 1);
assert.equal(agent(at120, 'C').updated_at, 120);
const afterLoss = recover(121, {alive: [host]});
assert.deepEqual(afterLoss, {claimed: [], nextDeadline: null});
execute(afterLoss);
assert.equal(status(snapshot('left'), ids.live), 'needs_check');
for (const id of [ids.legacy, ids.noWait, ids.later, ids.waiting]) finish(id);
const final = snapshot('left');
const repeated = recover(122, {alive: [host]});
assert.deepEqual(repeated, {claimed: [], nextDeadline: null});
execute(repeated);
assert.deepEqual(snapshot('left'), final);
assert.deepEqual(calls, [ids.pending, ids.legacy, ids.noWait, ids.later, ids.waiting]);
assert.deepEqual(snapshot('right'), isolated);
assert.deepEqual(foreignRows(final), foreignRows(initial));
console.log('PASS restart classification, claim ownership, older-generation rejection, cursor deduplication and transactional rollback');
console.log('PASS wait expiry exactly at cutoff, ordered resumption, repeated restart without duplicate execution');
console.log('PASS independent SQLite conversation and ledger team isolation');
console.log(`Evidence SQLite: ${directory}`);
