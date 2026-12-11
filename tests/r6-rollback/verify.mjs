import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {fileURLToPath} from 'node:url';
import {newTaskFingerprint} from '../../src/application/new-task-command.mjs';
import {settingsFor} from '../accept.mjs';

assert.equal(process.argv.length, 2);
const root = fs.realpathSync(fileURLToPath(new URL('../../', import.meta.url)));
const tmp = path.join(root, 'tmp');
assert.equal(fs.realpathSync(tmp), tmp);
const workspace = fs.mkdtempSync(path.join(tmp, 'r6-rollback-'));
const rootDatabase = path.join(workspace, 'catalog.new-task-fixture.sqlite');
const config = path.join(workspace, 'config.json');
const base = '/api/v2/conversations';
const receiptKey = id => `command-receipt-v2:${createHash('sha256').update(id).digest('hex')}`;
const environment = {HOME: process.env.HOME, PATH: process.env.PATH, CARGO: process.env.CARGO,
  NODE_NO_WARNINGS: '1', TEAMHARNESS_COMMAND_PARSER: 'js'};

const settings = settingsFor(workspace);
assert.equal(settings.network, false);
fs.writeFileSync(config, JSON.stringify({active: 'fixture', profiles: {fixture: settings},
  agent_presets: {A: 'fixture', B: 'fixture', C: 'fixture'}}));

function invoke(executable, args, input) {
  const child = spawnSync(executable, args, {cwd: root, encoding: 'utf8', timeout: 120_000,
    env: environment, input});
  assert.ifError(child.error);
  assert.equal(child.signal, null);
  assert.equal(child.status, 0, child.stderr);
  assert.equal(child.stderr, '');
  return JSON.parse(child.stdout);
}

function cli(method, endpoint, body = {}) {
  return invoke(process.execPath, ['src/interfaces/cli/main.mjs', 'api', '--file', config,
    '--db', rootDatabase, '--method', method, '--path', endpoint, '--body', JSON.stringify(body)]);
}

function snapshot(file) {
  const db = new DatabaseSync(file, {readOnly: true});
  try {
    const rows = statement => db.prepare(statement).all().map(row => ({...row}));
    assert.deepEqual(rows('PRAGMA integrity_check'), [{integrity_check: 'ok'}]);
    const records = rows(`SELECT key,value FROM records WHERE key='control:run-generation'
      OR key LIKE 'command-receipt%' ORDER BY key`);
    const dispatch = rows('SELECT * FROM team_dispatch ORDER BY id').map(row => ({...row, context: JSON.parse(row.context)}));
    return {
      generation: JSON.parse(records.find(row => row.key === 'control:run-generation')?.value ?? '0'),
      receipts: Object.fromEntries(records.filter(row => row.key.startsWith('command-receipt'))
        .map(({key, value}) => [key, JSON.parse(value)])),
      dispatch,
      stream: rows('SELECT seq,kind,ref_id,summary FROM stream ORDER BY seq'),
      index: rows('SELECT rowid,* FROM ledger_search ORDER BY rowid'),
    };
  } finally {
    db.close();
  }
}

function history({id}) {
  const state = cli('GET', `${base}/${id}/state`);
  return {participants: state.participants, messages: state.messages,
    tasks: state.tasks.toSorted((left, right) => left.id.localeCompare(right.id))};
}

function assertCheckpointed(file) {
  const wal = `${file}-wal`;
  assert(!fs.existsSync(wal) || fs.statSync(wal).size === 0, `Uncheckpointed WAL: ${file}`);
  assert(!fs.existsSync(`${file}-journal`), `Rollback journal present: ${file}`);
}

function markG52Fixture(file) {
  const db = new DatabaseSync(file);
  try {
    db.prepare("INSERT INTO records(key,value) VALUES('fixture:rust-new-task','true')").run();
  } finally {
    db.close();
  }
}

function expectedReceipt(request, result) {
  const {stopped, dispatched, ...stored} = result;
  return {fingerprint: newTaskFingerprint(request.text, request.run), result: stored};
}

function assertReplay(session, request, original) {
  assert.deepEqual(cli('POST', `${base}/${session.id}/chat`, request),
    {...original, stopped: [], dispatched: false, replayed: true}, session.label);
}

const saved = [
  cli('POST', base, {title: 'R6 saved one', agents: ['B']}),
  cli('POST', base, {title: 'R6 saved two', agents: ['A', 'C']}),
];
const catalog = cli('GET', base);
const sessions = [{id: 'default', agents: ['A', 'B', 'C']}, ...saved].map(({id, agents}, index) => {
  const label = ['root', 'saved-one', 'saved-two'][index];
  const database = id === 'default' ? rootDatabase : path.join(`${rootDatabase}.conversations`, `${id}.sqlite`);
  if (id !== 'default') {
    const physicalFile = path.join(path.dirname(database), `${id}.new-task-fixture.sqlite`);
    assertCheckpointed(database);
    for (const suffix of ['-wal', '-shm']) assert(!fs.existsSync(database + suffix), database + suffix);
    fs.renameSync(database, physicalFile);
    fs.symlinkSync(path.basename(physicalFile), database);
  }
  const realFile = fs.realpathSync(database);
  markG52Fixture(realFile);
  const request = {text: `/new_task R6 candidate ${label} ${agents.map(agent => `@${agent}`).join(' ')}`,
    run: true, request_id: 'r6-candidate'};
  return {id, label, database, realFile, request, dispatchAgents: agents};
});

const baselines = sessions.map(session => {
  const baselineMessage = cli('POST', `${base}/${session.id}/chat`, {text: `R6 baseline ${session.label}`, run: false});
  const readBack = history(session);
  assert.deepEqual(readBack, {participants: session.dispatchAgents, messages: [baselineMessage.message], tasks: []});
  const persisted = snapshot(session.realFile);
  assert.deepEqual(persisted.receipts, {});
  assert.deepEqual(persisted.dispatch, []);
  assertCheckpointed(session.realFile);
  return {history: readBack, persisted};
});

const adapter = process.env.R6_CANDIDATE_ADAPTER;
if (adapter) assert(path.isAbsolute(adapter), 'R6_CANDIDATE_ADAPTER must be an absolute executable path');
const candidateSessions = sessions.map(session => ({...session, at: Date.now()}));
const candidate = invoke(adapter || process.execPath, adapter ? [] : [fileURLToPath(new URL('./g52-adapter.mjs', import.meta.url))],
  JSON.stringify({version: 1, workspace, config, rootDatabase, sessions: candidateSessions}));
assert.equal(candidate.version, 1);
assert.deepEqual(candidate.results.map(({id}) => id), sessions.map(({id}) => id));

const candidateKey = receiptKey('r6-candidate');
const rollbackKey = receiptKey('r6-node');
const reports = sessions.map((session, index) => {
  assert.equal(fs.realpathSync(session.database), session.realFile);
  const baseline = baselines[index];
  const {result} = candidate.results[index];
  assert.equal(result.message.body, session.request.text);
  assert.equal(result.task.owner, session.dispatchAgents[0]);
  assert.deepEqual(result.task.participants, session.dispatchAgents);
  assert.equal(result.dispatched, true);
  const afterCandidate = snapshot(session.realFile);
  const candidateHistory = {...baseline.history,
    messages: [...baseline.history.messages, result.message], tasks: [result.task]};
  assert.deepEqual(history(session), candidateHistory, session.label);
  assert.equal(afterCandidate.generation, baseline.persisted.generation + 1);
  assert.deepEqual(afterCandidate.receipts, {[candidateKey]: expectedReceipt(session.request, result)});
  assert.deepEqual(afterCandidate.dispatch.map(({agent, generation, status, context}) => ({agent, generation, status, context})),
    session.dispatchAgents.map(agent => ({agent, generation: afterCandidate.generation, status: 'pending',
      context: {taskId: result.task.id}})));
  assertReplay(session, session.request, result);
  assert.deepEqual(snapshot(session.realFile), afterCandidate, session.label);

  const request = {text: `/new_task R6 Node continuation ${session.label}`, run: false, request_id: 'r6-node'};
  const next = cli('POST', `${base}/${session.id}/chat`, request);
  assert.equal(next.task.title, `R6 Node continuation ${session.label}`);
  assert.equal(next.dispatched, false);
  const final = snapshot(session.realFile);
  assert.deepEqual(final.receipts, {...afterCandidate.receipts, [rollbackKey]: expectedReceipt(request, next)});
  assert.deepEqual(final.dispatch, afterCandidate.dispatch.map(row => ({...row, status: 'discarded'})));
  assert.equal(final.generation, afterCandidate.generation + 1);
  for (const key of ['stream', 'index']) {
    assert.deepEqual(afterCandidate[key].slice(0, baseline.persisted[key].length), baseline.persisted[key]);
    assert.equal(afterCandidate[key].length, baseline.persisted[key].length + 2);
    assert.deepEqual(final[key].slice(0, afterCandidate[key].length), afterCandidate[key]);
    assert.equal(final[key].length, afterCandidate[key].length + 2);
  }
  const finalHistory = {...candidateHistory, messages: [...candidateHistory.messages, next.message],
    tasks: [...candidateHistory.tasks, next.task]};
  assert.deepEqual(history(session), finalHistory, session.label);
  assertReplay(session, session.request, result);
  assertReplay(session, request, next);
  assert.deepEqual(snapshot(session.realFile), final, session.label);
  return {session: session.label, history: createHash('sha256').update(JSON.stringify(finalHistory)).digest('hex'),
    messages: finalHistory.messages.length, tasks: finalHistory.tasks.length,
    receipts: Object.keys(final.receipts).length, pendingAfterCandidate: afterCandidate.dispatch.length,
    dispatchAfterRollback: final.dispatch.map(({agent, status}) => ({agent, status}))};
});
assert.deepEqual(cli('GET', base), catalog);
for (const {id, realFile, database} of sessions) {
  assertCheckpointed(realFile);
  assertCheckpointed(database);
  assert.equal(fs.realpathSync(database), realFile, id);
}
const report = {scope: 'synthetic candidate write and Node CLI rollback', adapter: adapter ? 'external' : 'G52',
  fixtures: workspace, sessions: reports};
fs.writeFileSync(path.join(workspace, 'report.json'), `${JSON.stringify(report, null, 2)}\n`);
console.log(JSON.stringify(report, null, 2));
