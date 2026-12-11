import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import test from 'node:test';
import {Application} from '../src/application/api.mjs';
import {Tasks} from '../src/domain/tasks.mjs';
import {Teams} from '../src/domain/team.mjs';

const persisted = value => JSON.parse(JSON.stringify(value));
const items = [{id: 'I003', deps: [], independent: true}, {id: 'I001', deps: ['I003']}, {id: 'I002', deps: ['I001']}];
const parent = {id: 'root', goal: 'original', acceptance: 'check', owner: 'A', authorized: true, priority: 2,
  resources: ['src'], deps: ['basis'], items, status: 'todo', itemResults: {I001: {session: 'old'}}};
const records = {'task-sequence': 11, 'task:root': parent, 'task:basis': {id: 'basis', status: 'blocked', deps: []}};
const payload = (attitude, changed = false) => ({观点表: attitude ? items.map(({id}) =>
  ({编号: id, 态度: id === 'I003' ? 'agree' : attitude, 观点: 'evidence'})) : [],
新任务信息表: items.map(({id}) => ({编号: id, 信息: changed && id === 'I001' ? 'revised' : id})), 自由信息: ''});
const event = (op, body = {}) => ({op, body});
const opening = {task_id: 'root', actor: 'A', peer: 'B', submission_id: 'first', payload: payload()};
const round = (actor, version, attitude, changed) => event('reply', {actor, previous_version: version,
  submission_id: `proposal-${version}`, payload: payload(attitude, changed)});
const decision = (id, action, extra = {}) => event('decide', {submission_id: `${action}-${id}`, previous_version: 6,
  actor: 'owner', item_id: id, action, reason: 'new scope', evidence: 'checked', ...extra});
const handoff = (actor, target, reason = ' review ') => event('handoff', {actor, target, reason});
const dependency = status => ({op: 'fixture', key: 'task:basis', value: {...records['task:basis'], status}});
const revive = event('chat', {text: '\ufeff resume\u00a0'});
const accepted = decision('I002', 'accept');
const successor = decision('I001', 'revise', {successor: {goal: 'follow-up', acceptance: 'verify', items: items.slice(1)}});

async function baseline(scenario) {
  let state = persisted(records);
  let writes;
  const store = {get: key => state[key] === undefined ? undefined : persisted(state[key]),
    list: prefix => Object.keys(state).filter(key => key.startsWith(prefix)).map(key => persisted(state[key])),
    put(key, value) { writes.push([key, persisted(value)]); state[key] = persisted(value); },
    transaction(run) {
      const before = persisted(state);
      try { return run(); } catch (error) { assert.deepEqual(state, before); throw error; }
    }};
  const tasks = new Tasks(store);
  const teams = new Teams(store, tasks);
  const at = (method, path, body) => Application.prototype.route.call({teams}, method, `/api/team/${path}`, body);
  const observations = [];
  const events = [];
  let teamId;
  let successorId;
  for (const original of scenario) {
    const step = structuredClone(original);
    events.push(step);
    const {op, body} = step;
    if (op === 'fixture') { state[step.key] = persisted(step.value); continue; }
    writes = [];
    step.teamId = teamId;
    step.successorId = successorId;
    const fingerprintInput = op === 'open' || op === 'reply' ? {actor: body.actor,
      version: op === 'open' ? 0 : body.previous_version, payload: body.payload,
      ...(body.deletion_confirmations?.length ? {deletionConfirmations: body.deletion_confirmations} : {})} : body;
    step.fingerprint = createHash('sha256').update(JSON.stringify(fingerprintInput)).digest('hex');
    try {
      let result;
      switch (op) {
        case 'open': result = await at('POST', 'open', body); step.teamId = teamId = result.id; break;
        case 'get': result = await at('GET', teamId || 'missing'); break;
        case 'reply': result = await at('POST', `${teamId}/reply`, body); break;
        case 'decide': result = await at('POST', `${teamId}/decisions`, body);
          if (result.decision.successorTaskId) step.successorId = successorId = result.decision.successorTaskId;
          break;
        case 'chat': result = await at('POST', `${teamId}/chat`, body); break;
        case 'handoff': result = teams.handoff(teamId, body.actor, body.target, body.reason); break;
        case 'consume': result = teams.consumeNextActor(teamId, body.actor); break;
        case 'ready': result = tasks.continuationReady(tasks.get(successorId)); break;
        default: assert.fail(op);
      }
      observations.push({result: persisted(result), writes});
    } catch (error) {
      assert.equal(typeof error.code, 'string', error.stack);
      assert.deepEqual(writes, []);
      observations.push({error: {code: error.code, message: error.message}, writes});
    }
  }
  return {events, observations};
}

test('legacy API creation, routing, proposals, decisions and successor compose in Rust', async context => {
  assert(process.env.RUST_LEGACY_TEAM_FLOW_DIFF);
  context.mock.method(Date, 'now', () => 12345);
  const scenarios = [[
    event('get'), event('open', {...opening, task_id: 'missing'}), event('open', {...opening, peer: 'A'}),
    event('open', {...opening, payload: {}}), event('open', opening), event('open', {...opening, peer: 'C'}),
    event('open', {...opening, submission_id: 'different'}), event('get'),
    handoff('C', 'B'), handoff('A', 'A'), handoff('A', 'user'), handoff('B', 'A'),
    event('consume', {actor: 'B'}), event('chat', {text: 'invalid', target: 'C'}),
    event('chat', {text: '😀'.repeat(2001)}), event('chat', {text: 'invalid', actor: 'user'}),
    revive, event('consume', {actor: 'A'}), handoff('A', 'B'), event('chat', {text: 'broadcast', target: 'all'}),
    round('B', 1, 'disagree'), event('get'), dependency('done'), event('get'),
    round('A', 2, 'agree', true), round('B', 3, 'disagree', true), round('A', 4, 'agree', true),
    round('B', 5, 'disagree', true), event('get'), decision('I001', 'accept', {previous_version: 5}),
    accepted, event('get'), decision('I001', 'revise', {successor: {goal: 'invalid', acceptance: 'verify', items}}),
    successor, successor, event('get'), event('ready'),
  ], [
    event('open', opening), dependency('done'), round('B', 1, 'disagree'), round('A', 2, 'agree', true),
    round('B', 3, 'disagree', true), round('A', 4, 'agree', true), round('B', 5, 'disagree', true),
    decision('I002', 'accept'), decision('I001', 'accept'), event('get'),
    {op: 'fixture', key: 'task:basis', value: {status: 'done', deleted: true}}, event('get'),
  ]];
  let count = 0;
  for (const [index, scenario] of scenarios.entries()) {
    const {events, observations} = await baseline(scenario);
    const run = spawnSync(process.env.RUST_LEGACY_TEAM_FLOW_DIFF, [], {
      input: JSON.stringify({records, events}), encoding: 'utf8', timeout: 5000});
    assert.ifError(run.error);
    assert.equal(run.status, 0, run.stderr);
    const actual = JSON.parse(run.stdout);
    assert.equal(actual.length, observations.length);
    for (const [step, expected] of observations.entries()) {
      assert.deepEqual(actual[step], expected, `sequence ${index}, step ${step}`);
    }
    const opened = actual.find(step => step.writes.length === 2);
    assert.deepEqual(opened.writes.map(([key]) => key), [`team:${opened.result.id}`, 'task:root']);
    const selections = actual.flatMap(step => step.result?.executable ? [step.result.executable] : []);
    if (index === 0) {
      assert.deepEqual(selections, [[], [], ['I003'], ['I003'], ['I003'], ['I003']]);
      const next = actual.find(step => step.writes.length === 5);
      assert.equal(next.writes[2][1].continuation.taskId, 'root');
      const nextId = next.result.decision.successorTaskId;
      assert.deepEqual(next.writes.map(([key]) => key),
        ['task-sequence', `task:${nextId}`, `task:${nextId}`, 'task:root', `team:${opened.result.id}`]);
      assert.equal(next.writes[4][1].decisions.I001.successorTaskId, nextId);
      assert.equal(actual.at(-1).result, false);
    } else assert.deepEqual(selections, [['I003', 'I001', 'I002']]);
    count += actual.length;
  }
  context.diagnostic(`${scenarios.length} sequences / ${count} observations`);
});
