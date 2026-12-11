import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {fileURLToPath} from 'node:url';
import {Ledger} from '../../src/infrastructure/ledger.mjs';
import {Store} from '../../src/infrastructure/store.mjs';
import {settingsFor} from '../accept.mjs';
import {pinFixture, writeThroughCandidate} from './unified-adapter.mjs';
import {launcherCycle} from './launcher-cycle.mjs';

const root = fs.realpathSync(fileURLToPath(new URL('../../', import.meta.url)));
const tmp = path.join(root, 'tmp');
assert.equal(fs.realpathSync(tmp), tmp);
const [argument, bundleWorkspace, launcherPort] = process.argv.slice(2);
const useLauncher = argument === '--launcher';
assert(useLauncher ? process.argv.length === 5 && path.isAbsolute(bundleWorkspace) :
  process.argv.length === 3 && path.isAbsolute(argument),
'Pass ABS_DEBUG_DIR or --launcher ABS_G85_WORKSPACE PORT');
const workspace = fs.mkdtempSync(path.join(tmp, 'r6-rollback-'));
const runtime = path.join(workspace, 'candidate.r5-runtime');
fs.mkdirSync(runtime);
const rootDatabase = path.join(runtime, 'root.manual-dispatch-fixture.sqlite');
const config = path.join(workspace, 'config.json');
const base = '/api/v2/conversations';
const settings = settingsFor(workspace);
const hash = value => createHash('sha256').update(value).digest('hex');
const receiptKey = id => `command-receipt-v2:${hash(id)}`;
const candidateKey = receiptKey('r6-candidate');
const nodeKey = receiptKey('r6-node');
assert.equal(settings.network, false);
fs.writeFileSync(config, JSON.stringify({active: 'fixture', profiles: {fixture: settings},
  agent_presets: {A: 'fixture', B: 'fixture', C: 'fixture'}}));
console.log(`Evidence workspace: ${workspace}`);
const cycle = useLauncher ? launcherCycle({workspace, rootDatabase, config, bundleWorkspace, port: Number(launcherPort)}) : null;
const build = cycle?.build ?? argument;

function cli(method, endpoint, body = {}) {
  const child = spawnSync(process.execPath, ['src/interfaces/cli/main.mjs', 'api', '--file', config, '--db', rootDatabase,
    '--method', method, '--path', endpoint, '--body', JSON.stringify(body)], {
    cwd: root, encoding: 'utf8', timeout: 10000,
    env: {HOME: process.env.HOME, PATH: process.env.PATH, NODE_NO_WARNINGS: '1', TEAMHARNESS_COMMAND_PARSER: 'js'},
  });
  assert.ifError(child.error);
  assert.equal(child.status, 0, child.stderr);
  return JSON.parse(child.stdout);
}

function snapshot(file, readOnly = true, live = false) {
  assert(!fs.existsSync(`${file}-journal`));
  if (!live) assert(!fs.existsSync(`${file}-wal`) || fs.statSync(`${file}-wal`).size === 0);
  const db = new DatabaseSync(file, {readOnly});
  try {
    const rows = statement => db.prepare(statement).all().map(row => ({...row}));
    assert.deepEqual(rows('PRAGMA integrity_check'), [{integrity_check: 'ok'}]);
    const records = rows(`SELECT key,value FROM records WHERE key='control:run-generation'
      OR key LIKE 'command-receipt%' ORDER BY key`);
    return {
      generation: JSON.parse(records.find(row => row.key === 'control:run-generation')?.value ?? '0'),
      receipts: Object.fromEntries(records.filter(row => row.key.startsWith('command-receipt'))
        .map(({key, value}) => [key, JSON.parse(value)])),
      dispatch: rows('SELECT * FROM team_dispatch ORDER BY id').map(row => ({...row, context: JSON.parse(row.context)})),
      stream: rows('SELECT seq,team_id,kind,ref_id,summary FROM stream ORDER BY seq'),
      index: rows('SELECT rowid,* FROM ledger_search ORDER BY rowid'),
    };
  } finally { db.close(); }
}

async function api(method, endpoint, body) {
  return cycle ? cycle.request(method, endpoint, body) : cli(method, endpoint, body);
}

async function history(id) {
  const {participants, messages, tasks, running, queued} = await api('GET', `${base}/${id}/state`);
  assert.deepEqual([running, queued], [[], []]);
  return {participants, messages, tasks: tasks.toSorted((left, right) => left.id.localeCompare(right.id))};
}

function expectedReceipt(request, result) {
  const {stopped, dispatched, ...stored} = result;
  return {fingerprint: hash(JSON.stringify([request.text.trim(), request.run])), result: stored};
}

function expectedReplay(result) {
  return {...result, stopped: [], dispatched: false, replayed: true};
}

function seedMarkers({id, database, dispatchAgents}) {
  const store = new Store(database);
  try {
    store.put('fixture:r5-runtime-writer', true);
    store.put('fixture:rust-r4-recovery-team', 'fixture');
    if (id !== 'default') store.put('fixture:r5-runtime-conversation', id);
    new Ledger(store, {teamId: 'fixture', participants: dispatchAgents});
  } finally { store.close(); }
}

function idleSnapshot(database) {
  const before = snapshot(database, false);
  for (const suffix of ['-wal', '-shm']) assert(!fs.existsSync(database + suffix), database + suffix);
  return before;
}

function checkpoint(sessions, pins) {
  const identities = pins.identities();
  for (const {database} of sessions) {
    const connection = new DatabaseSync(database);
    try { assert.equal(connection.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get().busy, 0, database); }
    finally { connection.close(); }
  }
  assert.deepEqual(pins.identities(), identities);
}

function auditHandoff(label, sessions, pins) {
  checkpoint(sessions, pins);
  const result = spawnSync(process.execPath, ['src/interfaces/cli/main.mjs', 'maintenance', 'cutover-audit', '--db', rootDatabase],
    {cwd: root, encoding: 'utf8', timeout: 10_000, env: {HOME: process.env.HOME, PATH: process.env.PATH}});
  assert.ifError(result.error);
  assert.equal(result.status, 0, `${label}: ${result.stdout}\n${result.stderr}`);
  const report = JSON.parse(result.stdout);
  assert.equal(report.ready, true);
  assert.deepEqual(report.sessions.map(({identity}) => identity.replace(':', '-')).sort(), pins.identities().sort());
  (cycle.receipt.audits ??= []).push({label, ...report});
}

const failures = [];
async function check(label, callback) {
  try { await callback(); }
  catch (error) { failures.push({label, message: error.message}); }
}
let pins;
try {
  if (cycle) await cycle.start('node');
  const records = [{id: 'default', agents: ['A', 'B', 'C']},
    await api('POST', base, {title: 'R6 saved one', agents: ['B']}),
    await api('POST', base, {title: 'R6 saved two', agents: ['A', 'C']})];
  const catalog = await api('GET', base);
  const sessions = [];
  for (const [index, {id, agents}] of records.entries()) {
    const label = ['root', 'saved-one', 'saved-two'][index];
    const database = id === 'default' ? rootDatabase : path.join(`${rootDatabase}.conversations`, `${id}.sqlite`);
    const baselineMessage = await api('POST', `${base}/${id}/chat`, {text: `R6 baseline ${label}`, run: false});
    const baseline = await history(id);
    assert.deepEqual(baseline, {participants: agents, messages: [baselineMessage.message], tasks: []});
    const request = {text: `/new_task R6 candidate ${label} ${agents.map(agent => `@${agent}`).join(' ')}`,
      run: true, request_id: 'r6-candidate'};
    sessions.push({id, label, database, realFile: database, request, dispatchAgents: agents, baseline});
  }
  cycle?.stop();
  const input = {version: 1, workspace, config, rootDatabase, sessions};
  pins = pinFixture(input);
  if (cycle) checkpoint(sessions, pins);
  for (const session of sessions) {
    const {dispatch} = idleSnapshot(session.database);
    assert.deepEqual(dispatch, []);
    seedMarkers(session);
    session.before = idleSnapshot(session.database);
  }
  const identities = pins.identities();
  if (cycle) {
    auditHandoff('node-before-rust', sessions, pins);
    await cycle.start('rust');
  }
  const results = (await (cycle ? cycle.write(input) : writeThroughCandidate(input, build))).results;
  cycle?.stop();
  if (cycle) auditHandoff('rust-before-node', sessions, pins);
  const afterCandidate = sessions.map(({database}) => idleSnapshot(database));
  assert(afterCandidate.every(({dispatch}) => dispatch.every(({status}) => status === 'discarded')));
  assert.deepEqual(pins.identities(), identities);
  if (cycle) await cycle.start('node');
  const reports = [];
  const expectedFinal = [];
  for (const [index, {id, label, database, request, dispatchAgents, baseline, before}] of sessions.entries()) {
    assert.equal(results[index].id, id);
    const {result} = results[index];
    const chat = `${base}/${id}/chat`;
    const candidate = afterCandidate[index];
    const expectedMessages = [...baseline.messages, result.message];
    await check(`${label}: candidate receipt and dispatch`, () => {
      assert.equal(result.message.body, request.text);
      assert.equal(candidate.generation, before.generation + 3);
      assert.deepEqual(candidate.receipts, {[candidateKey]: expectedReceipt(request, result)});
      assert.deepEqual(candidate.dispatch.map(({agent, generation, status, context}) => ({agent, generation, status, context})),
        dispatchAgents.map(agent => ({agent, generation: before.generation + 1, status: 'discarded',
          context: {taskId: result.task.id}})));
    });
    await check(`${label}: Node history after candidate`, async () => {
      assert.deepEqual(await history(id), {participants: dispatchAgents, messages: expectedMessages, tasks: [result.task]});
    });
    await check(`${label}: Node replay and unchanged rows`, async () => {
      assert.deepEqual(await api('POST', chat, request), expectedReplay(result));
      assert.deepEqual(snapshot(database, true, useLauncher), candidate);
    });
    const continuation = {text: `/new_task R6 Node continuation ${label}`, run: false, request_id: 'r6-node'};
    const next = await api('POST', chat, continuation);
    const final = snapshot(database, true, useLauncher);
    expectedFinal.push(final);
    const finalHistory = await history(id);
    await check(`${label}: Node continuation`, async () => {
      assert.equal(next.task.title, `R6 Node continuation ${label}`);
      assert.equal(next.dispatched, false);
      assert.equal(final.generation, candidate.generation + 1);
      assert.deepEqual(final.receipts, {...candidate.receipts, [nodeKey]: expectedReceipt(continuation, next)});
      assert.deepEqual(final.dispatch, candidate.dispatch);
      for (const key of ['stream', 'index']) {
        assert.deepEqual(candidate[key].slice(0, before[key].length), before[key]);
        assert.equal(candidate[key].length, before[key].length + 2);
        assert.deepEqual(final[key].slice(0, candidate[key].length), candidate[key]);
        assert.equal(final[key].length, candidate[key].length + 2);
      }
      assert.deepEqual(await api('POST', chat, request), expectedReplay(result));
      assert.deepEqual(await api('POST', chat, continuation), expectedReplay(next));
      assert.deepEqual(snapshot(database, true, useLauncher), final);
      assert.deepEqual(finalHistory, {participants: dispatchAgents,
        messages: [...expectedMessages, next.message],
        tasks: [result.task, next.task].sort((left, right) => left.id.localeCompare(right.id))});
    });
    reports.push({label, identity: identities[index], history: hash(JSON.stringify(finalHistory)),
      candidateTeam: result.task.team_id, messages: finalHistory.messages.length, tasks: finalHistory.tasks.length,
      receipts: Object.keys(final.receipts).length, dispatch: final.dispatch.map(({agent, status}) => ({agent, status}))});
  }
  assert.deepEqual(await api('GET', base), catalog);
  cycle?.stop();
  if (cycle) auditHandoff('final-node-stopped', sessions, pins);
  for (const [index, {database}] of sessions.entries()) {
    assert.deepEqual(idleSnapshot(database), expectedFinal[index]);
  }
  assert.deepEqual(pins.identities(), identities);
  const report = {scope: cycle ? 'isolated Node HTTP → Rust HTTP → Node HTTP via project-launcher' :
    'isolated Rust serve-runtime HTTP to same-inode Node CLI', build, workspace,
  ...(cycle ? {launcher: cycle.receipt} : {}), sessions: reports, failures};
  fs.writeFileSync(path.join(workspace, 'unified-report.json'), `${JSON.stringify(report, null, 2)}\n`);
  console.log(JSON.stringify(report, null, 2));
  process.exitCode = Number(failures.length > 0);
} finally {
  try { cycle?.stop(); }
  finally { pins?.close(); }
}
