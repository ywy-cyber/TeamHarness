import assert from 'node:assert/strict';
import {spawn, spawnSync} from 'node:child_process';
import {once} from 'node:events';
import {mkdtempSync, rmSync} from 'node:fs';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import test from 'node:test';
import {ledgerTools} from '../src/application/ledger-tools.mjs';
import {Ledger} from '../src/infrastructure/ledger.mjs';
import {Store} from '../src/infrastructure/store.mjs';

const executable = process.env.RUST_SQLITE_EVENT_REVIEW;
const participants = ['A', 'B', 'C'];
const marker = 'fixture:rust-event-review';
const now = 10000;
const request = (eventId, reviewer = 'B') => ({op: 'request', actor: 'A', now, deadline: 15000,
  args: {action: 'request', event_id: eventId, reviewer, evidence: '  synthetic applicant evidence  '}});
const decide = (id, passed, actor = 'B') => ({op: 'decide', actor, now,
  args: {action: 'decide', review_id: id, passed, evidence: '  synthetic review evidence  '}});
const plain = value => JSON.parse(JSON.stringify(value));

function fixture(context, {mounted = false} = {}) {
  const dir = mkdtempSync(fileURLToPath(new URL('../tmp/g63-', import.meta.url)));
  context.after(() => rmSync(dir, {recursive: true, force: true}));
  const path = join(dir, 'fixture.sqlite');
  const store = new Store(path);
  try {
    const ledger = new Ledger(store, {participants});
    store.put(marker, true);
    const task = mounted ? ledger.createTask({title: 'Fixture task', goal: 'test', acceptance: 'test',
      owner: 'A', grantId: ledger.issueGrant({kind: 'new_task', message: 'test grant'}).id}) : null;
    const event = ledger.createEvent({title: 'Fixture event', taskId: task?.id, createdBy: 'A'});
    return {path, event, task};
  } finally {
    store.close();
  }
}

function using(path, run) {
  const store = new Store(path);
  try {
    return run(new Ledger(store), store);
  } finally {
    store.close();
  }
}

function state(path) {
  return using(path, (_, store) => {
    const tables = ['ledger_counter', 'ledger_event', 'ledger_review', 'ledger_task', 'ledger_grant',
      'ledger_agent_wait', 'ledger_agent_state', 'stream', 'ledger_search', 'sqlite_sequence'];
    return plain(Object.fromEntries(tables.map(table => [table, store.database.prepare(
      `SELECT rowid,* FROM ${table} ORDER BY rowid`).all().map(row =>
      Object.hasOwn(row, 'payload') ? {...row, payload: JSON.parse(row.payload)} : row)])));
  });
}

async function nodeTool(ledger, store, input) {
  const notifications = [];
  const tool = ledgerTools(ledger, {actor: input.actor, participants,
    commit: write => store.transaction(write), waitDeadline: () => input.deadline,
    onMessage: (targets, context) => notifications.push({targets, context})})
    .find(tool => tool.name === (input.op === 'request' ? 'satisfy_item' : 'review_item'));
  const response = await tool.execute('fixture-call', input.args);
  if (response.details.ok) return {result: JSON.parse(response.content[0].text), notify: notifications[0]};
  const {code} = response.details;
  return {error: {code, message: response.content[0].text.slice(code.length + 2)}};
}

function run(path, input, error) {
  const child = spawnSync(executable, [path], {input: JSON.stringify(input), encoding: 'utf8', timeout: 8000});
  assert.ifError(child.error);
  if (error) {
    assert.equal(child.status, 1, child.stderr);
    assert.match(child.stderr, error);
    assert.equal(child.stdout, '');
    return;
  }
  assert.equal(child.status, 0, child.stderr);
  return JSON.parse(child.stdout);
}

test('Rust applies the G59 plan and Node reopens the same ledger and FTS projections', async context => {
  assert(executable);
  context.mock.method(Date, 'now', () => now);
  const rust = fixture(context, {mounted: true});
  const node = fixture(context, {mounted: true});
  const steps = [request(rust.event.id), request(rust.event.id), decide('R-0001', true, 'C'),
    decide('R-0001', false), {...request(rust.event.id), args: {...request(rust.event.id).args, wait_for_review: false}},
    decide('R-0002', true), request(rust.event.id)];
  for (const [index, step] of steps.entries()) {
    const before = state(rust.path);
    const actual = run(rust.path, step);
    const store = new Store(node.path);
    let expected;
    try {
      expected = await nodeTool(new Ledger(store), store, step);
    } finally {
      store.close();
    }
    assert.deepEqual(actual, expected, `step ${index + 1} outcome`);
    const after = state(rust.path);
    assert.deepEqual(after, state(node.path), `step ${index + 1} Node reopen`);
    if (actual.error) assert.deepEqual(after, before);
    assert.deepEqual(after.ledger_task, before.ledger_task);
  }
  using(rust.path, (ledger, store) => {
    assert.equal(ledger.getEvent(rust.event.id).status, 'done');
    assert.equal(ledger.getTask(rust.task.id).status, 'active');
    assert.equal(ledger.agentWait('A'), undefined);
    assert.equal(store.database.prepare(`SELECT count(*) AS n FROM ledger_search
      WHERE ledger_search MATCH 'synthetic' AND kind='review_result'`).get().n, 2);
    assert.equal(store.database.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
  });
});

test('failures roll back request allocation and all late decision writes', context => {
  assert(executable);
  context.mock.method(Date, 'now', () => now);
  const {path, event} = fixture(context);
  const beforeRequest = state(path);
  using(path, (_, store) => store.database.exec(`CREATE TRIGGER inject BEFORE INSERT ON stream
    WHEN NEW.kind='review_requested' BEGIN SELECT RAISE(ABORT,'fixture stream failure'); END`));
  run(path, request(event.id), /fixture stream failure/);
  assert.deepEqual(state(path), beforeRequest);
  using(path, (_, store) => store.database.exec('DROP TRIGGER inject'));
  assert.equal(run(path, request(event.id)).result.review.id, 'R-0001');
  using(path, ledger => ledger.putAgentState('A', {state: 'waiting', chat_cursor: 7, inbox_cursor: 4}));
  const beforeDecision = state(path);
  for (const [failure, message] of [["ABORT,'fixture final state failure'", /fixture final state failure/],
    ['IGNORE', /different number of rows/]]) {
    using(path, (_, store) => store.database.exec(`CREATE TRIGGER inject BEFORE UPDATE ON ledger_agent_state
      WHEN NEW.agent='A' BEGIN SELECT RAISE(${failure}); END`));
    run(path, decide('R-0001', true), message);
    assert.deepEqual(state(path), beforeDecision);
    using(path, (_, store) => store.database.exec('DROP TRIGGER inject'));
  }
  assert.equal(run(path, decide('R-0001', true)).result.event.status, 'done');
  using(path, ledger => {
    assert.equal(ledger.agentWait('A'), undefined);
    assert.deepEqual(plain(ledger.agentState('A')), {agent: 'A', team_id: 'default', state: 'idle',
      chat_cursor: 7, inbox_cursor: 4, updated_at: now});
  });
});

test('a waiting Rust writer observes Node commits made while it awaits BEGIN IMMEDIATE', async context => {
  assert(executable);
  context.mock.method(Date, 'now', () => now);
  const {path, event} = fixture(context);
  const store = new Store(path);
  context.after(() => store.close());
  const db = store.database;
  const ledger = new Ledger(store);
  db.exec('BEGIN IMMEDIATE');
  const child = spawn(executable, [path], {stdio: ['pipe', 'pipe', 'pipe']});
  context.after(() => { if (child.exitCode === null) child.kill(); });
  const closed = once(child, 'close');
  let stdout = '';
  child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
  child.stdin.end(JSON.stringify({...request(event.id), signal: true}));
  const ready = await Promise.race([once(child.stderr, 'data').then(([data]) => String(data)),
    closed.then(() => assert.fail('Rust exited before attempting the transaction'))]);
  assert.match(ready, /waiting for SQLite writer lock/);
  assert.equal(stdout, '');
  assert.equal(ledger.requestReview(event.id, {requester: 'A', reviewer: 'C', evidence: 'Node first'})
    .review.id, 'R-0001');
  db.exec('COMMIT');
  assert.deepEqual(await closed, [0, null]);
  assert.deepEqual(JSON.parse(stdout), {error: {code: 'review_pending', message: '该事件已有待核查申请'}});
  const reopened = state(path);
  assert.equal(reopened.ledger_review.length, 1);
  assert.equal(reopened.ledger_review[0].reviewer, 'C');
  assert.equal(reopened.ledger_counter.find(row => row.name === 'R').value, 1);
  assert.equal(reopened.stream.filter(row => row.kind === 'review_requested').length, 1);
  assert.equal(run(path, decide('R-0001', false, 'C')).result.event.status, 'working');
  const reopenedStore = new Store(path);
  try {
    const reopenedLedger = new Ledger(reopenedStore);
    const requested = await nodeTool(reopenedLedger, reopenedStore, request(event.id));
    assert.equal(requested.result.review.id, 'R-0002');
    assert.equal((await nodeTool(reopenedLedger, reopenedStore, decide('R-0002', true))).result.event.status, 'done');
  } finally {
    reopenedStore.close();
  }
  assert.deepEqual(state(path).ledger_review.map(row => row.verdict), ['rejected', 'passed']);
});
