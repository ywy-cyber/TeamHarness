import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {RunGeneration} from '../src/application/run-generation.mjs';
import {ensure} from '../src/infrastructure/config.mjs';
import {Ledger} from '../src/infrastructure/ledger.mjs';
import {SqliteDispatch} from '../src/infrastructure/sqlite-dispatch.mjs';
import {sqliteRunGeneration} from '../src/infrastructure/sqlite-run-generation.mjs';
import {Store} from '../src/infrastructure/store.mjs';

assert.equal(process.argv.length, 2, 'no external fixture inputs permitted');
const root = fs.realpathSync(fileURLToPath(new URL('../', import.meta.url)));
const tmp = path.join(root, 'tmp');
assert.equal(fs.realpathSync(tmp), tmp);
const directory = fs.mkdtempSync(path.join(tmp, 'rust-manual-dispatch-'));
const target = path.join(tmp, 'rust-manual-dispatch-target');
const team = 'synthetic';
const at = 1_800_000_000_000;
const context = {prompt: '合成 "派发" 🚦', taskId: null, eventId: null};

function run(file, args) {
  const result = spawnSync(file, args, {cwd: root, encoding: 'utf8', timeout: 60_000});
  if (result.error) throw result.error;
  return result;
}
const build = run(process.env.CARGO || 'cargo', ['build', '--offline', '--locked', '--manifest-path',
  'src/prototypes/sqlite-manual-dispatch/Cargo.toml', '--target-dir', target]);
assert.equal(build.status, 0, build.stderr);

function withStore(file, action, clock = at) {
  const store = new Store(file);
  const realClock = Date.now;
  Date.now = () => clock;
  try {
    return action(store, new Ledger(store, {teamId: team, participants: ['A', 'B']}),
      new SqliteDispatch(store), new RunGeneration(sqliteRunGeneration(store)));
  } finally {
    Date.now = realClock;
    store.close();
  }
}

function node(file, generation, body = context, agent = 'A') {
  return withStore(file, (_store, ledger, dispatch, control) => control.commit(generation, () => {
    ledger.expireWaits();
    if (ledger.agentWait(agent) || dispatch.hasOutstanding(generation, agent)) return null;
    const id = dispatch.enqueue(generation, agent, body);
    ensure(dispatch.claim(id, generation), 'session_busy', 'Agent 派发已被占用');
    return id;
  }));
}

function rust(file, generation, body = context, agent = 'A', error) {
  const result = run(path.join(target, 'debug/teamharness-sqlite-manual-dispatch'),
    [file, team, agent, String(generation), String(at), JSON.stringify(body)]);
  if (error) {
    assert.equal(result.status, 1, result.stdout || result.stderr);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, error);
    return;
  }
  assert.equal(result.status, 0, result.stderr);
  const reply = JSON.parse(result.stdout);
  if (reply) assert.equal(reply.pid, result.pid);
  return reply;
}

function image(file, normalizePid) {
  return withStore(file, store => {
    const rows = sql => store.database.prepare(sql).all().map(row => ({...row}));
    assert.deepEqual(rows('PRAGMA integrity_check'), [{integrity_check: 'ok'}]);
    return {
      records: rows('SELECT * FROM records ORDER BY key'),
      dispatch: rows('SELECT * FROM team_dispatch ORDER BY id').map(row => ({...row,
        claimant_pid: row.claimant_pid === normalizePid ? process.pid : row.claimant_pid})),
      states: rows('SELECT * FROM ledger_agent_state ORDER BY team_id,agent'),
      waits: rows('SELECT * FROM ledger_agent_wait ORDER BY team_id,agent'),
      stream: rows('SELECT * FROM stream ORDER BY seq'),
    };
  });
}

function fixtures(tag, customize = () => {}) {
  const source = path.join(directory, `${tag}-source.sqlite`);
  withStore(source, (store, ledger, dispatch, control) => {
    store.put('fixture:rust-manual-dispatch', true);
    store.put('keep', {value: '合成'});
    control.stop(() => {});
    ledger.putAgentState('A', {state: 'waiting', chat_cursor: 7, inbox_cursor: 9});
    ledger.beginWait('A', 'review', 'R-A', at);
    ledger.putAgentState('B', {state: 'waiting'});
    ledger.beginWait('B', 'review', 'R-B', at + 1);
    ledger.putAgentState('orphan', {state: 'waiting'});
    ledger.beginWait('legacy', 'legacy', 'R-L', at + 1);
    const peer = new Ledger(store, {teamId: 'other'});
    peer.putAgentState('A', {state: 'waiting'});
    peer.beginWait('A', 'review', 'R-other', at - 1);
    dispatch.enqueue(0, 'A', {old: true});
    customize(store, dispatch);
  }, at - 100);
  assert.equal(fs.existsSync(`${source}-wal`), false);
  return ['node', 'rust'].map(engine => {
    const file = path.join(directory, `${tag}-${engine}.manual-dispatch-fixture.sqlite`);
    fs.copyFileSync(source, file, fs.constants.COPYFILE_EXCL);
    return file;
  });
}

const [oracle, candidate] = fixtures('claim');
const claim = rust(candidate, 1);
assert.equal(claim.id, node(oracle, 1));
const committed = image(candidate, claim.pid);
assert.deepEqual(committed, image(oracle));
assert.equal(committed.dispatch.at(-1).status, 'claimed');
assert.equal(committed.states.find(state => state.team_id === team && state.agent === 'A').chat_cursor, 7);
assert.equal(committed.states.find(state => state.team_id === team && state.agent === 'A').updated_at, at);
assert.deepEqual(committed.waits.map(wait => wait.ref_id), ['R-other', 'R-B']);
console.log('1: Node reopen matches fresh claim, scoped wait cleanup and chat cursor retention');

for (const body of [context, {...context, prompt: 'distinct payload'}]) {
  assert.equal(node(oracle, 1, body), null);
  assert.equal(rust(candidate, 1, body), null);
  assert.deepEqual(image(candidate, claim.pid), committed);
  assert.deepEqual(image(oracle), committed);
}
console.log('2: repeated and conflicting payloads are busy, never replace the claimed row');

const [busyOracle, busyCandidate] = fixtures('review-busy');
assert.equal(node(busyOracle, 1, context, 'B'), null);
assert.equal(rust(busyCandidate, 1, context, 'B'), null);
assert.deepEqual(image(busyCandidate), image(busyOracle));
assert.equal(image(busyCandidate).dispatch.length, 1);
assert.deepEqual(image(busyCandidate).waits.map(wait => wait.ref_id), ['R-other', 'R-B']);
console.log('3: active review rejects dispatch but commits unrelated expired-wait cleanup');

for (const status of ['pending', 'needs_check']) {
  const [heldOracle, heldCandidate] = fixtures(`held-${status}`, (_store, dispatch) => {
    const id = dispatch.enqueue(1, 'A', {existing: status});
    if (status === 'needs_check') {
      assert.equal(dispatch.claim(id, 1), true);
      dispatch.finish(id, status);
    }
  });
  assert.equal(node(heldOracle, 1), null);
  assert.equal(rust(heldCandidate, 1), null);
  assert.deepEqual(image(heldCandidate), image(heldOracle));
  const dispatches = image(heldCandidate).dispatch;
  assert.equal(dispatches.length, 2);
  assert.equal(dispatches.at(-1).status, status);
}
console.log('4: pending and needs_check block a second same-generation dispatch');

const [staleOracle, staleCandidate] = fixtures('stale');
const stale = image(staleCandidate);
assert.throws(() => node(staleOracle, 0), {code: 'control_stop'});
rust(staleCandidate, 0, context, 'A', /control_stop/);
assert.deepEqual(image(staleCandidate), stale);
assert.deepEqual(image(staleOracle), stale);
console.log('5: stale generation rejects before cleanup or writes');

for (const [tag, injection, expected] of [
  ['abort', "RAISE(ABORT,'injected claim failure')", /injected claim failure/],
  ['ignore', 'RAISE(IGNORE)', /session_busy/],
]) {
  const [failureOracle, failureCandidate] = fixtures(tag, store => store.database.exec(`
    CREATE TRIGGER injected_claim BEFORE UPDATE OF status ON team_dispatch
    WHEN NEW.status='claimed' BEGIN SELECT ${injection}; END`));
  const before = image(failureCandidate);
  assert.throws(() => node(failureOracle, 1), tag === 'abort' ? expected : {code: 'session_busy'});
  rust(failureCandidate, 1, context, 'A', expected);
  assert.deepEqual(image(failureCandidate), before);
  assert.deepEqual(image(failureOracle), before);
  console.log(`${tag}: claim failure rolls back pending row, expired waits and state changes`);
}
fs.writeFileSync(path.join(directory, 'committed.json'), JSON.stringify(committed, null, 2));
console.log(`7/7 manual dispatch scenarios; artifacts ${directory}`);
