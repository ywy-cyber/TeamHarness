import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {mkdirSync, mkdtempSync, rmSync, statSync} from 'node:fs';
import {join} from 'node:path';
import {createInterface} from 'node:readline';
import {fileURLToPath} from 'node:url';
import test from 'node:test';
import {Ledger} from '../src/infrastructure/ledger.mjs';
import {SqliteDispatch} from '../src/infrastructure/sqlite-dispatch.mjs';
import {Store} from '../src/infrastructure/store.mjs';
import {rustBinaries} from './fixtures/rust-binaries.mjs';

const binary = rustBinaries(['r5-sealed-api', 'team-runtime-host', 'sqlite-manual-dispatch'], process.env.RUST_HOST_REVIEW_BIN_DIR);

function launch(context, executable, args, env = process.env) {
  const processHandle = spawn(executable, args, {env, stdio: ['pipe', 'pipe', 'pipe']});
  const output = createInterface({input: processHandle.stdout});
  const lines = [];
  let stderr = '';
  processHandle.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  output.on('line', line => lines.push(JSON.parse(line)));
  const closed = once(processHandle, 'close');
  context.after(async () => {
    processHandle.stdin.end();
    if (processHandle.exitCode === null) {
      const guard = setTimeout(() => processHandle.kill(), 3000);
      await closed;
      clearTimeout(guard);
    }
  });
  async function waitFor(predicate) {
    const until = Date.now() + 5000;
    while (Date.now() < until) {
      const match = lines.find(predicate);
      if (match) return match;
      assert.equal(processHandle.exitCode, null, stderr);
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.fail(`missing frame: ${JSON.stringify(lines)} ${stderr}`);
  }
  return {lines, waitFor, input: processHandle.stdin, closed};
}

for (const alreadyObserved of [false, true]) {
test(`G63 review wakes after commit unless the worker already saw the verdict (${alreadyObserved})`, {timeout: 20000}, async context => {
  const temp = mkdtempSync(fileURLToPath(new URL('../tmp/g78-', import.meta.url)));
  const runtime = join(temp, 'fixture.r5-runtime');
  mkdirSync(runtime);
  const file = join(runtime, 'team.manual-dispatch-fixture.sqlite');
  function use(run) {
    const store = new Store(file);
    try { return run(new Ledger(store, {teamId: 'fixture'}), store); }
    finally { store.close(); }
  }
  const {item, task, requester, wrongReviewer} = use((ledger, store) => {
    for (const key of ['rust-r4-candidate', 'rust-manual-dispatch', 'r5-runtime-writer', 'rust-event-review']) {
      store.put(`fixture:${key}`, true);
    }
    store.put('fixture:rust-r4-recovery-team', 'fixture');
    store.put('control:run-generation', 7);
    for (const agent of ['A', 'B', 'C']) {
      ledger.addAgent(agent);
      store.put(`agent-library:${agent}:1`, {id: agent, version: 1, profile: 'fixture', prompt: 'fixture'});
    }
    const task = ledger.createTask({title: 'fixture', goal: 'fixture', acceptance: 'fixture', owner: 'A',
      grantId: ledger.issueGrant({kind: 'new_task', message: 'fixture'}).id});
    const item = ledger.createEvent({title: 'review fixture', taskId: task.id, createdBy: 'A'});
    const dispatch = new SqliteDispatch(store);
    return {item, task, requester: dispatch.enqueue(7, 'A', {prompt: 'apply for review'}),
      wrongReviewer: dispatch.enqueue(7, 'C', {prompt: 'fixture control'})};
  });
  const original = statSync(file);
  const worker = binary('sqlite-manual-dispatch');
  const hostPath = binary('team-runtime-host');
  const host = launch(context, hostPath, [file, worker]);
  await host.waitFor(frame => frame.event === 'ready');
  let sequence = 0;
  async function call(dispatch_id, args, extra = {}) {
    const request_id = `test-${++sequence}`;
    host.input.write(`${JSON.stringify({op: 'fixture_event_review', request_id, generation: 7, dispatch_id, args, ...extra})}\n`);
    return host.waitFor(frame => frame.request_id === request_id);
  }
  const application = {action: 'request', event_id: item.id, reviewer: 'B', evidence: 'synthetic evidence'};
  assert.equal((await call(requester, application, {actor: 'B'})).ok, false);
  assert.equal((await call(requester, application, {generation: 6})).ok, false);
  use((_, store) => store.database.exec(`CREATE TRIGGER fixture_failed_wake BEFORE INSERT ON team_dispatch
    WHEN NEW.agent='B' BEGIN SELECT RAISE(ABORT,'injected wake intent failure'); END`));
  const failed = await call(requester, application);
  assert.equal(failed.ok, false);
  assert.match(failed.error, /injected wake intent failure/);
  use((ledger, store) => {
    assert.equal(ledger.getEvent(item.id).status, 'proposed');
    assert.deepEqual(ledger.listReviews(), []);
    assert.equal(ledger.agentWait('A'), undefined);
    assert.equal(store.database.prepare("SELECT count(*) AS n FROM team_dispatch WHERE agent='B'").get().n, 0);
    store.database.exec('DROP TRIGGER fixture_failed_wake');
  });
  const requested = await call(requester, application);
  assert.equal(requested.result.result.review.id, 'R-0001');
  assert.equal(requested.result.result.review.requester, 'A');
  const reviewer = use((ledger, store) => {
    assert.equal(ledger.getReview('R-0001').verdict, 'pending');
    const wake = store.database.prepare("SELECT id,context FROM team_dispatch WHERE agent='B'").get();
    const reviewSeq = store.database.prepare("SELECT seq FROM stream WHERE kind='review_requested' AND ref_id='R-0001'").get().seq;
    assert.deepEqual(JSON.parse(wake.context), {eventId: item.id, taskId: task.id, chatSeq: reviewSeq});
    return wake.id;
  });
  const started = await host.waitFor(frame => frame.event === 'started' && frame.id === reviewer);
  assert(host.lines.indexOf(started) > host.lines.indexOf(requested));
  const decision = {action: 'decide', review_id: 'R-0001', passed: true, evidence: 'independent check'};
  const denied = await call(wrongReviewer, decision);
  assert.equal(denied.result.error.code, 'permission');
  assert.equal(use(ledger => ledger.getReview('R-0001').verdict), 'pending');
  const approved = await call(reviewer, decision);
  assert.equal(approved.result.result.event.status, 'done');
  assert.equal(approved.result.result.review.reviewer, 'B');
  const decisionWake = use((ledger, store) => {
    assert.equal(ledger.agentWait('A'), undefined);
    const wake = store.database.prepare("SELECT id,context,status FROM team_dispatch WHERE agent='A' ORDER BY id DESC").get();
    assert.equal(wake.status, 'pending');
    const reviewSeq = store.database.prepare("SELECT seq FROM stream WHERE kind='review_result' AND ref_id='R-0001'").get().seq;
    assert.deepEqual(JSON.parse(wake.context), {eventId: item.id, taskId: task.id, chatSeq: reviewSeq});
    // Reproduce a recipient already in flight when the verdict is written. Its
    // successful Pi receipt persists a chat cursor including the review row.
    if (alreadyObserved) store.database.prepare("UPDATE ledger_agent_state SET chat_cursor=? WHERE team_id='fixture' AND agent='A'").run(reviewSeq);
    return wake.id;
  });
  host.input.write('release ' + requester + '\n');
  if (alreadyObserved) {
    await host.waitFor(() => use((_, store) => store.database.prepare(
      "SELECT status FROM team_dispatch WHERE id=?").get(decisionWake).status) === 'finished');
    assert(!host.lines.some(frame => frame.event === 'started' && frame.id === decisionWake));
  } else {
    await host.waitFor(frame => frame.event === 'started' && frame.id === decisionWake);
  }
  host.input.write('stop\n');
  await host.waitFor(frame => frame.event === 'stopped');
  host.input.end();
  assert.deepEqual(await host.closed, [0, null]);
  use((_, store) => {
    assert.equal(store.database.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get().busy, 0);
  });

  const http = launch(context, binary('r5-sealed-api'), ['serve-runtime', file, hostPath, worker],
    {...process.env, TEAMHARNESS_FIXTURE_EXIT_ON_STDIN_EOF: '1'});
  const ready = await http.waitFor(frame => typeof frame.address === 'string');
  const base = `http://${ready.address}`;
  const response = await fetch(`${base}/api/v2/state`);
  assert.equal(response.status, 200);
  const state = await response.json();
  assert.equal(state.events.find(event => event.id === item.id).status, 'done');
  assert.equal(state.reviews.find(review => review.id === 'R-0001').verdict, 'passed');
  assert.equal(state.tasks.find(record => record.id === task.id).status, 'active');
  assert.equal((await fetch(`${base}/api/v2/fixture_event_review`, {method: 'POST',
    headers: {'Content-Type': 'application/json'}, body: '{}'})).status, 404);
  http.input.end();
  assert.deepEqual(await http.closed, [0, null]);

  assert.equal(statSync(file).ino, original.ino);
  use((ledger, store) => {
    assert.equal(ledger.getEvent(item.id).close_evidence, 'independent check');
    assert.equal(ledger.getReview('R-0001').reviewer, 'B');
    assert.deepEqual(ledger.getTask(task.id), task);
    assert.equal(store.database.prepare("SELECT count(*) AS n FROM ledger_search WHERE kind='review_result'").get().n, 1);
    assert.equal(store.database.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
  });
  rmSync(temp, {recursive: true, force: true});
});
}
