import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {ConversationApplication} from '../src/application/conversations.mjs';
import {parseCommand} from '../src/application/commands.mjs';
import {newTaskFingerprint} from '../src/application/new-task-command.mjs';
import {redact} from '../src/infrastructure/config.mjs';
import {Store} from '../src/infrastructure/store.mjs';
import {sqliteCommandReceipts} from '../src/infrastructure/sqlite-command-receipts.mjs';
import {settingsFor} from './accept.mjs';

assert.equal(process.argv.length, 2);
const root = fs.realpathSync(fileURLToPath(new URL('../', import.meta.url)));
const tmp = path.join(root, 'tmp');
assert.equal(fs.realpathSync(tmp), tmp);
const directory = fs.mkdtempSync(path.join(tmp, 'rust-new-task-'));
const target = path.join(tmp, 'rust-new-task-target');
const at = 1_800_000_020_000;
const endpoint = '/api/v2/conversations/default/chat';
const request = {text: '/new_task 合成 Bearer fixture-one 🚦 @B @A', run: true, request_id: 'mask-sk-fixture'};
const digestKey = id => `command-receipt-v2:${createHash('sha256').update(id).digest('hex')}`;

function spawn(file, args, input) {
  const result = spawnSync(file, args, {cwd: root, encoding: 'utf8', timeout: 60_000, input});
  if (result.error) throw result.error;
  return result;
}
const build = spawn(process.env.CARGO || 'cargo', ['build', '--offline', '--locked', '--manifest-path',
  'src/prototypes/sqlite-new-task/Cargo.toml', '--target-dir', target]);
assert.equal(build.status, 0, build.stderr);

async function withApp(file, action) {
  const store = new Store(file);
  const clock = Date.now;
  Date.now = () => at;
  const app = new ConversationApplication(store, settingsFor(directory), {databasePath: file,
    transport: () => assert.fail('transport forbidden')});
  try {
    app.teamService.scheduleDispatch = generation => {
      assert(!store.database.isTransaction);
      assert(app.teamService.dispatches.pending(generation).length);
    };
    return await action(app, store, app.teamService);
  } finally {
    Date.now = clock;
    app.closeConversations();
    store.close();
  }
}

function node(file, body = request) {
  return withApp(file, app => app.dispatch('POST', endpoint, body));
}

function rust(file, body = request, expectedError) {
  const parsed = parseCommand(body.text);
  const id = body.request_id;
  const clean = value => redact(value).trim();
  const result = spawn(path.join(target, 'debug/teamharness-sqlite-new-task'), [file], JSON.stringify({
    team: 'default', at, title: clean(parsed.title), goal: clean(parsed.goal), acceptance: clean(parsed.acceptance),
    body: clean(parsed.raw), agents: parsed.agents, run: body.run, status: 'ready', dispatchAgents: ['A', 'B', 'C'],
    key: digestKey(id), legacyKey: clean(id) === id ? `command-receipt:${id}` : undefined,
    fingerprint: newTaskFingerprint(body.text, body.run),
  }));
  if (expectedError) {
    assert.equal(result.status, 1, result.stdout || result.stderr);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, expectedError);
    return;
  }
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

function image(file) {
  return withApp(file, (_app, store) => {
    const rows = sql => store.database.prepare(sql).all().map(row => ({...row}));
    assert.deepEqual(rows('PRAGMA integrity_check'), [{integrity_check: 'ok'}]);
    const tables = {
      records: ['key', ['value']], ledger_counter: ['name', []], ledger_task: ['id', ['participants']],
      ledger_message: ['seq', ['targets', 'points']], ledger_grant: ['id', []],
      ledger_agent_state: ['team_id,agent', []], ledger_agent_wait: ['team_id,agent', []],
      stream: ['seq', ['payload']], team_dispatch: ['id', ['context']], sqlite_sequence: ['name', []],
    };
    return {...Object.fromEntries(Object.entries(tables).map(([table, [order, jsonFields]]) =>
      [table, rows(`SELECT * FROM ${table} ORDER BY ${order}`).map(row => {
        for (const field of jsonFields) row[field] = JSON.parse(row[field]);
        return row;
      })])), search: rows('SELECT rowid,* FROM ledger_search ORDER BY rowid')};
  });
}

async function fixtures(tag, customize = () => {}) {
  const seed = path.join(directory, `${tag}-seed.sqlite`);
  await withApp(seed, (_app, store, service) => {
    store.put('fixture:rust-new-task', true);
    store.put('session:fixture', {id: 'fixture', status: 'running', error: 'preceding error'});
    service.generation.stop(() => {});
    service.dispatches.enqueue(1, 'A', {old: true});
    service.ledger.putAgentState('A', {state: 'waiting', chat_cursor: 7});
    service.ledger.beginWait('A', 'review', 'R-A', at + 999);
    customize(store);
  });
  assert.equal(fs.existsSync(`${seed}-wal`), false);
  return ['node', 'rust'].map(engine => {
    const file = path.join(directory, `${tag}-${engine}.new-task-fixture.sqlite`);
    fs.copyFileSync(seed, file, fs.constants.COPYFILE_EXCL);
    return file;
  });
}

const [oracle, candidate] = await fixtures('ready');
await node(oracle);
const first = rust(candidate);
assert.deepEqual(first.stopped, ['fixture']);
assert.equal(first.dispatched, true);
const committed = await image(candidate);
assert.deepEqual(committed, await image(oracle));
assert.deepEqual(committed.team_dispatch.map(row => [row.generation, row.agent, row.status]),
  [[1, 'A', 'discarded'], [2, 'B', 'pending'], [2, 'A', 'pending']]);
assert.equal(committed.ledger_grant[0].used_at, at);
assert.equal(committed.ledger_agent_wait.length, 0);
const replay = await node(candidate);
assert.equal(replay.replayed, true);
const replayExpected = {...await withApp(candidate, (_app, store) => sqliteCommandReceipts(store).read(request.request_id).result),
  stopped: [], dispatched: false, replayed: true};
assert.deepEqual(rust(candidate, {...request, text: `  ${request.text}  `}), replayExpected);
assert.deepEqual(rust(oracle), replayExpected);
assert.deepEqual(await image(oracle), committed);
assert.deepEqual(await image(candidate), committed);
console.log('1–2: actual Node route matches ready commit and cross-engine replay; no additional writes');

for (const conflict of [{...request, text: '/new_task different @A'}, {...request, run: false}]) {
  await assert.rejects(node(candidate, conflict), {code: 'idempotency_conflict'});
  rust(candidate, conflict, /idempotency_conflict/);
  assert.deepEqual(await image(candidate), committed);
}
console.log('3: same key with changed text or run flag conflicts without writes');

const [deferredOracle, deferredCandidate] = await fixtures('deferred');
const deferred = {text: '/new_task 全队', request_id: 'legacy.test', run: false};
await node(deferredOracle, deferred);
assert.equal(rust(deferredCandidate, deferred).deferred, true);
assert.deepEqual(await image(deferredCandidate), await image(deferredOracle));
assert.equal((await image(deferredCandidate)).team_dispatch.length, 1);
console.log('4: deferred task uses sorted roster and writes no new dispatch');

const legacyRequest = {...deferred, text: '/new_task 旧回执 @A', request_id: 'legacy.old'};
await node(deferredCandidate, legacyRequest);
const legacy = await withApp(deferredCandidate, (_app, store, service) => {
  const saved = sqliteCommandReceipts(store).read(legacyRequest.request_id);
  store.database.prepare('DELETE FROM records WHERE key=?').run(digestKey(legacyRequest.request_id));
  store.put(`command-receipt:${legacyRequest.request_id}`, saved);
  service.ledger.removeAgent('A');
  return saved.result;
});
const beforeLegacy = await image(deferredCandidate);
assert.deepEqual(rust(deferredCandidate, legacyRequest), {...legacy, stopped: [], dispatched: false, replayed: true});
assert.equal((await node(deferredCandidate, legacyRequest)).replayed, true);
assert.deepEqual(await image(deferredCandidate), beforeLegacy);
console.log('5: legacy receipt replays ahead of roster validation');

const [failedOracle, failedCandidate] = await fixtures('receipt-fault', store => store.database.exec(`
  CREATE TRIGGER reject_receipt BEFORE INSERT ON records WHEN NEW.key GLOB 'command-receipt-v2:*'
  BEGIN SELECT RAISE(ABORT, 'injected receipt write failure'); END`));
const beforeFault = await image(failedCandidate);
await assert.rejects(node(failedOracle), /injected receipt write failure/);
rust(failedCandidate, request, /injected receipt write failure/);
assert.deepEqual(await image(failedCandidate), beforeFault);
assert.deepEqual(await image(failedOracle), beforeFault);
for (const file of [failedCandidate, failedOracle]) {
  await withApp(file, (_app, store) => store.database.exec('DROP TRIGGER reject_receipt'));
}
await node(failedOracle);
assert.equal(rust(failedCandidate).task.id, 'T-0001');
assert.deepEqual(await image(failedCandidate), await image(failedOracle));
console.log('6: real SQL receipt trigger rolls back task, grant, waits, FTS, generation and dispatch');
fs.writeFileSync(path.join(directory, 'committed.json'), JSON.stringify(committed, null, 2));
console.log(`6/6 new-task scenarios; artifacts ${directory}`);
