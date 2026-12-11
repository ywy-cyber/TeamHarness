import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import {Application} from '../src/application/api.mjs';
import {ledgerTools} from '../src/application/ledger-tools.mjs';
import {Store} from '../src/infrastructure/store.mjs';

const participants = ['A', 'B', 'C'];
const request = (actor, event_id, reviewer, extra = {}) => ({
  op: 'request', actor, args: {action: 'request', event_id, reviewer, evidence: ' 证据 😀 ', ...extra},
});
const decide = (actor, review_id, passed, extra = {}) => ({
  op: 'decide', actor, args: {action: 'decide', review_id, passed, evidence: ' 核对记录 ', ...extra},
});
const plain = value => JSON.parse(JSON.stringify(value));
const sortId = values => values.toSorted((left, right) => left.id.localeCompare(right.id));
const utf16 = value => Array.from({length: value.length}, (_, index) => value.charCodeAt(index));

function audit(db) {
  db.exec('CREATE TEMP TABLE audit (kind TEXT, id TEXT)');
  for (const [kind, table, key, actions] of [
    ['counter', 'ledger_counter', 'name', ['INSERT', 'UPDATE']],
    ['review', 'ledger_review', 'id', ['INSERT', 'UPDATE']],
    ['event', 'ledger_event', 'id', ['UPDATE']],
    ['stream', 'stream', 'seq', ['INSERT']],
    ['wait', 'ledger_agent_wait', 'agent', ['INSERT', 'UPDATE', 'DELETE']],
    ['agent', 'ledger_agent_state', 'agent', ['INSERT', 'UPDATE']],
    ['task', 'ledger_task', 'id', ['INSERT', 'UPDATE', 'DELETE']],
    ['grant', 'ledger_grant', 'id', ['INSERT', 'UPDATE', 'DELETE']],
  ]) {
    for (const action of actions) {
      const row = action === 'DELETE' ? 'OLD' : 'NEW';
      db.exec(`CREATE TEMP TRIGGER audit_${kind}_${action} AFTER ${action} ON ${table}
        BEGIN INSERT INTO audit VALUES ('${kind}', ${row}.${key}); END`);
    }
  }
}

test('V2 independent event review matches real tools and SQLite state', async context => {
  const executable = process.env.RUST_V2_EVENT_REVIEW_DIFF;
  assert(executable);
  let now = 10000;
  context.mock.method(Date, 'now', () => now);
  const store = new Store(':memory:');
  context.after(() => store.close());
  const fixture = JSON.parse(readFileSync(new URL('../configs/teamharness.example.json', import.meta.url)));
  const app = new Application(store, fixture.profiles[fixture.active], {participants});
  const {ledger} = app;
  const db = store.database;
  const grant = ledger.issueGrant({kind: 'new_task', message: 'fixture'});
  const task = ledger.createTask({title: '挂载任务', goal: 'fixture', acceptance: 'fixture', owner: 'A', grantId: grant.id});
  const mounted = ledger.createEvent({title: '挂载事项', taskId: task.id, createdBy: 'A'});
  const loose = ledger.createEvent({title: '独立事项', createdBy: 'C'});
  const records = {[`task:${task.id}`]: task, [`event:${mounted.id}`]: mounted, [`event:${loose.id}`]: loose,
    'agent:A': ledger.putAgentState('A', {state: 'waiting', chat_cursor: 3}),
    'wait:A': ledger.beginWait('A', 'review', 'superseded-by-next-request', 19000),
    'wait:C': ledger.beginWait('C', 'review', 'unrelated', 19000)};
  audit(db);
  const steps = [
    request('A', mounted.id, 'B', {action: 'close'}), request('A', mounted.id, 'X'),
    request('A', mounted.id, 'A'), request('A', mounted.id, 'B', {evidence: '\ufeff '}),
    request('A', 'unknown', 'B'), request('A', mounted.id, 'B'),
    request('A', mounted.id, 'C'), decide('C', 'R-0001', true),
    decide('B', 'R-0001', true, {evidence: ' '}), decide('B', 'R-0001', 'true'),
    decide('B', 'unknown', true), decide('B', 'R-0001', false),
    decide('B', 'R-0001', false), request('A', mounted.id, 'B', {wait_for_review: false}),
    decide('B', 'R-0002', true), request('A', mounted.id, 'B'),
    request('C', loose.id, 'A', {wait_for_review: false}), decide('A', 'R-0003', true),
  ].map((step, index) => ({...step, now: 11000 + index, deadline: 18000}));
  const observations = [];
  for (const [index, step] of steps.entries()) {
    now = step.now;
    db.exec('DELETE FROM audit');
    const searchBefore = db.prepare('SELECT count(*) AS count FROM ledger_search').get().count;
    const changesBefore = db.prepare('SELECT total_changes() AS count').get().count;
    const notify = [];
    const tools = ledgerTools(ledger, {actor: step.actor, participants,
      waitDeadline: () => step.deadline, commit: write => store.transaction(write),
      onMessage: (targets, context) => notify.push({targets, context})});
    const name = step.op === 'request' ? 'satisfy_item' : 'review_item';
    const response = await tools.find(tool => tool.name === name).execute(`review-${index}`, step.args);
    const value = response.content[0].text;
    let outcome;
    if (response.details.ok) {
      const result = JSON.parse(value);
      assert.equal(response.details.endTurn, result.wait ? true : undefined);
      outcome = {result, notify};
    } else {
      const code = response.details.code;
      assert(value.startsWith(`${code}: `));
      assert.deepEqual(notify, []);
      assert.equal(db.prepare('SELECT total_changes() AS count').get().count, changesBefore);
      outcome = {error: {code, message: value.slice(code.length + 2)}};
    }
    const writes = db.prepare('SELECT kind,id FROM audit ORDER BY rowid').all().map(({kind, id}) => {
      if (kind === 'counter') return [kind, id, db.prepare('SELECT value FROM ledger_counter WHERE name=?').get(id).value];
      if (kind === 'review') return [kind, id, ledger.getReview(id)];
      if (kind === 'event') return [kind, id, ledger.getEvent(id)];
      if (kind === 'agent') return [kind, id, ledger.agentState(id)];
      if (kind === 'wait') return [kind, id, ledger.agentWait(id) ?? null];
      assert.equal(kind, 'stream');
      const {seq, summary, payload, ...stream} = db.prepare('SELECT * FROM stream WHERE seq=?').get(Number(id));
      const indexed = db.prepare('SELECT index_text,kind,ref_id,task_id,event_id FROM ledger_search WHERE rowid=?').get(seq);
      assert.deepEqual(plain(indexed), Object.fromEntries(Object.keys(indexed).map(key => [key, stream[key]])));
      return [kind, stream.ref_id, {...stream, summary_utf16: utf16(summary), payload: JSON.parse(payload)}];
    });
    assert.equal(db.prepare('SELECT count(*) AS count FROM ledger_search').get().count,
      searchBefore + writes.filter(([kind]) => kind === 'stream').length);
    const changesAfterTool = db.prepare('SELECT total_changes() AS count').get().count;
    const {events, reviews, tasks} = await app.dispatch('GET', '/api/v2/state');
    assert.equal(db.prepare('SELECT total_changes() AS count').get().count, changesAfterTool);
    assert.deepEqual(tasks, [task]);
    observations.push(plain({outcome, writes, events: sortId(events), reviews: sortId(reviews), tasks: sortId(tasks)}));
  }
  const differential = spawnSync(executable, [], {input: JSON.stringify({records, steps, participants}),
    encoding: 'utf8', timeout: 5000});
  assert.ifError(differential.error);
  assert.equal(differential.status, 0, differential.stderr);
  const actual = JSON.parse(differential.stdout);
  assert.equal(actual.length, observations.length);
  for (const [index, expected] of observations.entries()) {
    assert.deepEqual(actual[index], expected, `step ${index + 1}`);
    if (expected.outcome.error) assert.deepEqual(actual[index].writes, []);
  }
  assert.deepEqual(actual[11].writes.map(([kind]) => kind), ['review', 'event', 'stream', 'wait', 'agent']);
  assert.deepEqual(actual[14].writes.map(([kind]) => kind), ['review', 'event', 'stream']);
  assert.equal(ledger.agentWait('C').ref_id, 'unrelated');
  assert.equal(actual.at(-1).outcome.result.event.task_id, null);
  const rejected = actual.filter(step => step.outcome.error).length;
  context.diagnostic(`${actual.length} transitions and refusals, ${rejected} zero-write refusals`);
});
