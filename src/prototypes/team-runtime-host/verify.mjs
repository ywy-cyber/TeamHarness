import assert from 'node:assert/strict';
import {spawn, spawnSync} from 'node:child_process';
import {once} from 'node:events';
import {mkdtempSync} from 'node:fs';
import path from 'node:path';
import {createInterface} from 'node:readline';
import {fileURLToPath} from 'node:url';
import {Ledger} from '../../infrastructure/ledger.mjs';
import {SqliteDispatch} from '../../infrastructure/sqlite-dispatch.mjs';
import {Store} from '../../infrastructure/store.mjs';
import {TeamService} from '../../application/team-service.mjs';
import {Runtime} from '../../application/runtime.mjs';
import {settingsFor} from '../../../tests/accept.mjs';

assert.equal(process.argv.length, 2, 'No external fixture inputs');
const root = fileURLToPath(new URL('../../../', import.meta.url));
const directory = mkdtempSync(path.join(root, 'tmp/r4-host-'));
const build = path.join(directory, 'build');
const cargo = process.env.CARGO || path.join(process.env.HOME, '.cargo/bin/cargo');
for (const crate of ['sqlite-manual-dispatch', 'team-runtime-host']) {
  const result = spawnSync(cargo, ['build', '--offline', '--locked', '--target-dir', build,
    '--manifest-path', `src/prototypes/${crate}/Cargo.toml`], {cwd: root, encoding: 'utf8', timeout: 60_000});
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
}
const binary = name => path.join(build, 'debug', `teamharness-${name}`);
const hostBinary = binary('team-runtime-host');
const worker = binary('sqlite-manual-dispatch');
const hosts = [];

function seed(name, setup) {
  const file = path.join(directory, `${name}.manual-dispatch-fixture.sqlite`);
  const store = new Store(file);
  try {
    store.put('fixture:rust-r4-recovery-team', 'fixture');
    store.put('fixture:rust-r4-candidate', true);
    store.put('fixture:rust-manual-dispatch', true);
    store.put('control:run-generation', 7);
    const ledger = new Ledger(store, {teamId: 'fixture', participants: ['A', 'B', 'C']});
    const dispatches = new SqliteDispatch(store);
    return {file, ...setup?.(ledger, dispatches)};
  } finally { store.close(); }
}

function read(file) {
  const store = new Store(file);
  try {
    const database = store.database;
    assert.equal(database.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
    return {
      epoch: store.get('control:run-generation'),
      rows: database.prepare('SELECT id,status,generation,claimant_pid,context FROM team_dispatch ORDER BY id').all(),
      waits: database.prepare('SELECT * FROM ledger_agent_wait').all(),
    };
  } finally { store.close(); }
}

async function admit(file, text) {
  const store = new Store(file);
  try {
    const participants = ['A', 'B', 'C'];
    const ledger = new Ledger(store, {teamId: 'fixture', participants});
    const service = new TeamService({store, ledger, participants, runtime: new Runtime(store),
      settingsOf: () => settingsFor(directory)});
    return await service.chat(text, {run: false});
  } finally {
    store.close();
  }
}

function host(file, usePi = false) {
  const args = usePi ? [file, worker, '--pi-node', process.execPath] : [file, worker];
  const child = spawn(hostBinary, args, {stdio: ['pipe', 'pipe', 'pipe']});
  const events = [];
  const lines = createInterface({input: child.stdout});
  lines.on('line', line => events.push(JSON.parse(line)));
  let stderr = '';
  child.stderr.on('data', bytes => { stderr += bytes; });
  const exited = once(child, 'close');
  hosts.push({child, exited});
  const send = line => child.stdin.write(`${line}\n`);
  async function event(kind, id) {
    const limit = Date.now() + 8_000;
    while (Date.now() < limit && child.exitCode === null && child.signalCode === null) {
      const found = events.find(entry => entry.event === kind &&
        (id === undefined || entry.id === id || entry.request_id === id));
      if (found) return found;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.fail(`missing ${kind}/${id}: ${JSON.stringify(events)} ${stderr}`);
  }
  async function quit() {
    send('quit');
    assert.deepEqual(await exited, [0, null], stderr);
  }
  return {child, events, exited, event, send, quit};
}

try {
  const pending = seed('pending', (ledger, dispatches) => {
    const deadline = Date.now() + 2_500;
    ledger.beginWait('B', 'review', 'fixture-review', deadline);
    ledger.putAgentState('B', {state: 'waiting'});
    return {
      first: dispatches.enqueue(7, 'A', {prompt: 'startup'}),
      next: dispatches.enqueue(7, 'B', {prompt: 'deadline'}),
      crash: dispatches.enqueue(7, 'C', {prompt: 'worker exits'}),
      blocked: dispatches.enqueue(7, 'C', {prompt: 'must not replay'}),
      deadline,
    };
  });
  const boot = host(pending.file);
  assert.equal((await boot.event('ready')).nextDeadline, pending.deadline);
  const competing = spawnSync(hostBinary, [pending.file, worker], {encoding: 'utf8', timeout: 3_000});
  assert.equal(competing.status, 1, competing.stderr);
  assert.match(competing.stderr, /fixture already has a host/);
  const crashing = await boot.event('started', pending.crash);
  process.kill(crashing.pid, 'SIGKILL');
  await boot.event('needs_check', pending.crash);
  boot.send(`release ${pending.first}`);
  await boot.event('finished', pending.first);
  assert((await boot.event('started', pending.next)).at >= pending.deadline);
  boot.send(`release ${pending.next}`);
  await boot.event('finished', pending.next);
  await boot.quit();
  assert.deepEqual(boot.events.filter(entry => entry.event === 'started').map(entry => entry.id),
    [pending.first, pending.crash, pending.next]);
  assert.deepEqual(read(pending.file).rows.map(row => row.status), ['finished', 'finished', 'needs_check', 'pending']);
  const recovered = host(pending.file);
  await recovered.event('ready');
  await recovered.quit();
  assert.equal(recovered.events.some(entry => entry.event === 'started'), false);
  assert.deepEqual(read(pending.file).waits, []);
  console.log('PASS startup pending, deadline wake-up, worker SIGKILL quarantine, repeat reopen and single host');

  const manual = seed('manual', ledger => {
    const deadline = Date.now() + 60_000;
    ledger.beginWait('B', 'review', 'cancelled review', deadline);
    ledger.putAgentState('B', {state: 'waiting'});
    return {deadline};
  });
  const running = host(manual.file);
  assert.equal((await running.event('ready')).nextDeadline, manual.deadline);
  running.send('dispatch original');
  const old = await running.event('started', 1);
  const claimed = read(manual.file).rows[0];
  assert.equal(JSON.parse(claimed.context).prompt, 'original');
  assert.equal(claimed.claimant_pid, running.child.pid);
  running.send('stop');
  const stopped = await running.event('stopped');
  assert.equal(stopped.generation, old.generation + 1);
  assert.deepEqual(stopped.cancelled, [old.id]);
  assert.throws(() => process.kill(old.pid, 0), {code: 'ESRCH'});
  running.send(`late ${old.generation} ${old.id}`);
  assert.equal((await running.event('late_rejected', old.id)).error, 'control_stop');
  const afterStop = read(manual.file);
  assert.equal(afterStop.rows[0].status, 'discarded');
  assert.deepEqual(afterStop.waits, []);
  running.send('dispatch replacement');
  const replacement = await running.event('started', 2);
  assert.equal(replacement.generation, stopped.generation);
  running.child.kill('SIGKILL');
  assert.deepEqual(await running.exited, [null, 'SIGKILL']);
  const afterDeath = host(manual.file);
  await afterDeath.event('ready');
  afterDeath.send(`late ${old.generation} ${old.id}`);
  assert.equal((await afterDeath.event('late_rejected', old.id)).error, 'control_stop');
  await afterDeath.quit();
  assert.equal(afterDeath.events.some(entry => entry.event === 'started'), false);
  assert.deepEqual(read(manual.file).rows.map(row => row.status), ['discarded', 'needs_check']);
  console.log('PASS G53 manual dispatch, hard stop and worker reap, late completion denial, host SIGKILL and G55 reopen');

  const pi = seed('pi', (ledger, dispatches) => {
    const deadline = Date.now() + 1_500;
    ledger.beginWait('A', 'review', 'pi fixture review', deadline);
    const old = ledger.userBroadcast({text: 'already observed', targets: ['A']});
    ledger.putAgentState('A', {state: 'waiting', chat_cursor: ledger.userMessageSeq(old.id)});
    ledger.userBroadcast({text: 'recovered user input', targets: ['A'], resetState: false});
    ledger.appendMessage({kind: 'speech', source: 'B', targets: ['A', 'user'], text: 'public answer'});
    ledger.appendMessage({kind: 'team_broadcast', source: 'B', targets: ['A'], text: 'peer announcement'});
    ledger.appendMessage({kind: 'direct', source: 'B', targets: ['A'], text: 'direct for A'});
    ledger.appendMessage({kind: 'direct', source: 'B', targets: ['C'], text: 'direct for C'});
    const transcript = ledger.recentStream();
    assert(transcript.some(entry => entry.kind === 'speech' && entry.payload.message.body === 'public answer'));
    assert(!JSON.stringify(transcript).includes('direct for A'));
    return {deadline, pending: dispatches.enqueue(7, 'A', {prompt: 'stored resume marker'})};
  });
  const piHost = host(pi.file, true);
  assert.equal((await piHost.event('ready')).nextDeadline, pi.deadline);
  assert((await piHost.event('started', pi.pending)).at >= pi.deadline);
  const recoveredTool = await piHost.event('pi_tool', pi.pending);
  assert.deepEqual({name: recoveredTool.name, ok: recoveredTool.ok}, {name: 'fixture_probe', ok: true});
  await piHost.event('pi_waiting', pi.pending);
  const firstContext = piHost.events.find(entry => entry.id === pi.pending && entry.event === 'pi_context');
  const content = entry => entry.messages.map(message => message.content).join('\n');
  for (const marker of ['stored resume marker', 'recovered user input', 'public answer', 'peer announcement', 'direct for A']) {
    assert(content(firstContext).includes(marker), marker);
  }
  assert(!/already observed|direct for C/.test(content(firstContext)));
  assert.deepEqual((await admit(pi.file, 'ordinary runtime context email@all.example')).stopped, []);
  assert.equal(read(pi.file).rows[0].status, 'claimed');
  piHost.send(`release ${pi.pending}`);
  assert.equal((await piHost.event('pi_outcome', pi.pending)).status, 'ended');
  await piHost.event('finished', pi.pending);
  assert.deepEqual(piHost.events.filter(entry => entry.id === pi.pending && entry.event === 'pi_tool').map(entry => entry.name),
    ['fixture_probe', 'fixture_probe', 'fixture_stop']);
  const continued = piHost.events.find(entry => entry.id === pi.pending && entry.event === 'pi_context' && entry.request === 3);
  assert.equal(content(continued).split('ordinary runtime context').length - 1, 1);
  const unread = await admit(pi.file, 'uncommitted cancellation cursor');
  piHost.send('dispatch isolated Pi cancellation');
  const activePi = await piHost.event('started', 2);
  await piHost.event('pi_waiting', 2);
  const nextContext = piHost.events.find(entry => entry.id === 2 && entry.event === 'pi_context');
  assert(!/recovered user input|public answer|peer announcement|direct for A|ordinary runtime context/.test(content(nextContext)));
  assert(content(nextContext).includes('uncommitted cancellation cursor'));
  piHost.send('stop');
  assert.equal((await piHost.event('pi_outcome', 2)).status, 'cancelled');
  const piStop = await piHost.event('stopped');
  assert.deepEqual(piStop.piConfirmed, [2]);
  assert.deepEqual(piHost.events.filter(entry => entry.id === 2 && entry.event === 'pi_tool')
    .map(entry => [entry.name, entry.ok]), [['fixture_probe', true]]);
  assert.equal(piStop.generation, activePi.generation + 1);
  assert.throws(() => process.kill(activePi.pid, 0), {code: 'ESRCH'});
  piHost.send(`late ${activePi.generation} 2`);
  assert.equal((await piHost.event('late_rejected', 2)).error, 'control_stop');
  await piHost.quit();
  assert.deepEqual(read(pi.file).rows.map(row => row.status), ['finished', 'discarded']);
  assert.deepEqual(read(pi.file).waits, []);
  const reopenedPi = new Store(pi.file);
  try {
    const ledger = new Ledger(reopenedPi, {teamId: 'fixture', participants: ['A']});
    assert(ledger.agentState('A').chat_cursor < ledger.userMessageSeq(unread.message.id));
    assert(ledger.preload('A', {chatCursor: ledger.agentState('A').chat_cursor}).messages
      .some(message => message.content[0].text.includes('uncommitted cancellation cursor')));
  } finally {
    reopenedPi.close();
  }

  const directed = seed('directed', (_ledger, dispatches) => ({
    left: dispatches.enqueue(7, 'A', {replyMode: 'user_chat'}),
    right: dispatches.enqueue(7, 'B', {prompt: 'peer original'}),
  }));
  const directedHost = host(directed.file, true);
  await directedHost.event('pi_waiting', directed.left);
  await directedHost.event('pi_waiting', directed.right);
  await admit(directed.file, '@A focused correction');
  directedHost.send('refresh');
  const interruption = await directedHost.event('interrupted');
  assert.deepEqual(interruption.cancelled, [directed.left]);
  assert.deepEqual(interruption.piConfirmed, [directed.left]);
  assert.equal(interruption.generation, 7);
  directedHost.send(`release ${directed.right}`);
  await directedHost.event('finished', directed.right);
  const peerContext = directedHost.events.find(entry =>
    entry.id === directed.right && entry.event === 'pi_context' && entry.request === 3);
  assert(content(peerContext).includes('@A focused correction'));
  await directedHost.quit();
  assert.deepEqual(read(directed.file).rows.map(row => row.status), ['discarded', 'finished']);
  console.log('PASS SQLite prompts, user transcript and peer visibility, observed cursors, ordinary preload and targeted Pi interruption');

  const chat = seed('rust-chat');
  const oracle = seed('node-chat-oracle');
  const chatHost = host(chat.file, true);
  await chatHost.event('ready');
  const fault = new Store(chat.file);
  try {
    fault.database.exec(`CREATE TRIGGER fixture_fail_chat BEFORE INSERT ON team_dispatch
      WHEN NEW.agent='B' BEGIN SELECT RAISE(ABORT, 'fixture chat rollback'); END`);
  } finally { fault.close(); }
  chatHost.send(JSON.stringify({request_id: 'fault', op: 'chat', text: 'failed must roll back'}));
  const faultResult = await chatHost.event('control_result', 'fault');
  assert.equal(faultResult.ok, false);
  assert.match(faultResult.error, /fixture chat rollback/);
  assert.deepEqual(read(chat.file).rows, []);
  const inspection = new Store(chat.file);
  try {
    for (const relation of ['ledger_message', 'stream', 'ledger_search']) {
      assert.equal(inspection.database.prepare(`SELECT count(*) AS total FROM ${relation}`).get().total, 0);
    }
    assert.equal(inspection.database.prepare("SELECT value FROM ledger_counter WHERE name='M'").get(), undefined);
    inspection.database.exec('DROP TRIGGER fixture_fail_chat');
  } finally { inspection.close(); }

  chatHost.send('dispatch running agent');
  await chatHost.event('pi_waiting', 1);
  const plainText = 'ordinary chat via Rust email@all.example';
  chatHost.send(JSON.stringify({request_id: 'plain', op: 'chat', text: plainText}));
  const plainResponse = await chatHost.event('control_result', 'plain');
  assert.equal(plainResponse.ok, true);
  const plain = plainResponse.result;
  assert.deepEqual(plain.interruptedAgents, []);
  assert.equal(plain.generation, 7);
  assert.equal(plain.message.id, 'M-0001');
  await chatHost.event('pi_waiting', 3);
  await chatHost.event('pi_waiting', 4);
  assert.equal(read(chat.file).rows[0].status, 'claimed');

  const oracleStore = new Store(oracle.file);
  try {
    const participants = ['A', 'B', 'C'];
    const ledger = new Ledger(oracleStore, {teamId: 'fixture', participants});
    const service = new TeamService({store: oracleStore, ledger, participants, runtime: new Runtime(oracleStore),
      settingsOf: () => settingsFor(directory), transport: () => assert.fail('Oracle must not call a model')});
    service.scheduleDispatch = () => {};
    const live = await service.chat(plainText);
    const rustStore = new Store(chat.file);
    try {
      const normalize = ({created_at, ...message}) => message;
      assert.deepEqual(normalize(plain.message), normalize(live.message));
      const sql = `SELECT kind, ref_id, source, summary, index_text FROM stream WHERE kind='user'`;
      assert.deepEqual(rustStore.database.prepare(sql).all(), oracleStore.database.prepare(sql).all());
      const searchSql = 'SELECT rowid, index_text, kind, ref_id FROM ledger_search WHERE kind=\'user\'';
      assert.deepEqual(rustStore.database.prepare(searchSql).all(), oracleStore.database.prepare(searchSql).all());
      const jobSql = "SELECT generation,agent,context FROM team_dispatch WHERE json_extract(context,'$.chatSeq') IS NOT NULL ORDER BY id";
      assert.deepEqual(rustStore.database.prepare(jobSql).all(), oracleStore.database.prepare(jobSql).all());
    } finally { rustStore.close(); }
  } finally { oracleStore.close(); }

  chatHost.send('release 1');
  await chatHost.event('finished', 1);
  const plainPreload = chatHost.events.find(entry => entry.id === 1 && entry.event === 'pi_context' && entry.request === 3);
  assert.equal(content(plainPreload).split(plainText).length - 1, 1);
  chatHost.send('chat @B @B focus Rust');
  const scoped = await chatHost.event('interrupted');
  assert.deepEqual(scoped.cancelled, [3]);
  assert.deepEqual(scoped.piConfirmed, [3]);
  assert.equal(scoped.generation, 7);
  await chatHost.event('pi_waiting', 6);
  assert.equal(read(chat.file).rows.find(row => row.id === 4).status, 'claimed');
  assert(content(chatHost.events.find(entry => entry.id === 6 && entry.event === 'pi_context')).includes('focus Rust'));
  chatHost.send('release 4');
  await chatHost.event('finished', 4);
  assert(content(chatHost.events.find(entry => entry.id === 4 && entry.event === 'pi_context' && entry.request === 3)).includes('focus Rust'));

  chatHost.send('chat @all reset Rust');
  await chatHost.event('pi_waiting', 8);
  await chatHost.event('pi_waiting', 9);
  await chatHost.event('pi_waiting', 10);
  assert.equal(read(chat.file).epoch, 8);
  assert.equal(read(chat.file).rows.find(row => row.id === 6).status, 'discarded');
  chatHost.send('late 7 6');
  assert.equal((await chatHost.event('late_rejected', 6)).error, 'control_stop');
  for (const id of [8, 9, 10]) chatHost.send(`release ${id}`);
  for (const id of [8, 9, 10]) await chatHost.event('finished', id);
  chatHost.send(JSON.stringify({request_id: 'stop', op: 'stop'}));
  const stopResponse = await chatHost.event('control_result', 'stop');
  assert.equal(stopResponse.ok, true);
  assert.equal(stopResponse.result.generation, 9);
  await chatHost.quit();
  assert(!chatHost.events.some(entry => entry.event === 'started' && entry.id === 2));
  console.log('PASS Rust chat atomic rollback, Node row comparison, idle wake, busy preload deduplication, targeted restart and global epoch fence');

  const taskFixture = seed('new-task', (_ledger, dispatches) => ({
    old: dispatches.enqueue(7, 'A', {prompt: 'Old Pi turn'}),
  }));
  const taskHost = host(taskFixture.file, true);
  await taskHost.event('pi_waiting', taskFixture.old);
  const command = {op: 'new_task', command_request_id: 'shared-task:1',
    text: '\uFEFF/New_Task 标题 😀 | 目标 | 验收 @B \u00A0'};
  const taskCall = async (requestId, fields = {}) => {
    taskHost.send(JSON.stringify({...command, ...fields, request_id: requestId}));
    return taskHost.event('control_result', requestId);
  };
  const bad = await taskCall('bad-task', {text: '/new_task fault @Z'});
  assert.equal(bad.ok, false);
  assert.equal(read(taskFixture.file).epoch, 7);
  const created = await taskCall('create-task');
  assert.equal(created.ok, true, JSON.stringify(created));
  assert.equal(created.result.kind, 'new_task');
  assert.deepEqual(created.result.agents, ['B']);
  assert.equal(created.result.task.title, '标题 😀');
  assert.equal(created.result.dispatched, true);
  const interrupted = await taskHost.event('interrupted');
  assert.deepEqual(interrupted.cancelled, [taskFixture.old]);
  assert.deepEqual(interrupted.piConfirmed, [taskFixture.old]);
  assert.equal(interrupted.generation, 8);
  await taskHost.event('pi_waiting', 2);
  const replacementContext = await taskHost.event('pi_context', 2);
  assert(replacementContext.messages.some(message => message.content.includes('标题 😀')));
  taskHost.send(`late 7 ${taskFixture.old}`);
  assert.equal((await taskHost.event('late_rejected', taskFixture.old)).error, 'control_stop');
  const beforeReplay = read(taskFixture.file);
  assert.deepEqual(beforeReplay.rows.map(row => [row.status, row.generation]),
    [['discarded', 7], ['claimed', 8]]);
  assert.deepEqual(JSON.parse(beforeReplay.rows[1].context), {taskId: created.result.task.id});
  const duplicate = await taskCall('replay-task');
  const expectedReplay = {...created.result, stopped: [], dispatched: false, replayed: true};
  assert.deepEqual(duplicate.result, expectedReplay);
  const conflict = await taskCall('conflict-task', {run: false});
  assert.equal(conflict.ok, false);
  assert.equal(conflict.error, 'idempotency_conflict');
  assert.deepEqual(read(taskFixture.file), beforeReplay);
  assert.equal(taskHost.events.filter(entry => entry.event === 'interrupted').length, 1);
  taskHost.send('release 2');
  await taskHost.event('finished', 2);
  await taskHost.quit();
  const persisted = read(taskFixture.file);
  const node = new Store(taskFixture.file);
  try {
    const participants = ['A', 'B', 'C'];
    const ledger = new Ledger(node, {teamId: 'fixture', participants});
    const service = new TeamService({store: node, ledger, participants, runtime: new Runtime(node),
      settingsOf: () => settingsFor(directory)});
    assert.deepEqual(await service.command(command.text, {requestId: command.command_request_id}), expectedReplay);
    await assert.rejects(service.command(command.text, {requestId: command.command_request_id, run: false}),
      {code: 'idempotency_conflict'});
    assert.deepEqual(ledger.recentStream().map(entry => entry.kind), ['user', 'task_created']);
    assert.equal(node.database.prepare('SELECT count(*) AS total FROM ledger_search').get().total, 2);
    assert.equal(node.database.prepare('SELECT count(*) AS total FROM ledger_grant WHERE used_at IS NOT NULL').get().total, 1);
  } finally {
    node.close();
  }
  assert.deepEqual(read(taskFixture.file), persisted);
  console.log('PASS /new_task same host transaction, Pi cancellation and task dispatch, old ticket rejection, and same-file Node replay/conflict');
  console.log(`Evidence SQLite: ${directory}`);
} finally {
  for (const {child, exited} of hosts) {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await exited;
  }
}
