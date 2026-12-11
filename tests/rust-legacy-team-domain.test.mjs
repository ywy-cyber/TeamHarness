import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import test from 'node:test';
import {Tasks} from '../src/domain/tasks.mjs';
import {Teams} from '../src/domain/team.mjs';

const items = [{id: 'I003', deps: []}, {id: 'I001', deps: ['I003']}, {id: 'I002', deps: ['I001']}];
const records = {'task-sequence': 11, 'task:root': {id: 'root', goal: 'original', acceptance: 'check', owner: 'A',
  authorized: true, priority: 2, resources: ['src'], deps: [], items, status: 'todo', teamId: 'team',
  itemResults: {I001: {session: 'old'}, I002: {session: 'old'}}},
'team:team': {id: 'team', taskId: 'root', participants: ['A', 'B'], messages: [], stream: [], version: 0,
  rounds: 0, state: 'active', phase: 'proposal', proposer: 'A', seen: [], current: {}, deletions: {},
  submissions: {}, escalation: null, accepted: [], unresolved: []}};
const payload = (attitude, changed = false, omit = []) => ({观点表: attitude ? items.map(({id}) =>
  ({编号: id, 态度: id === 'I003' ? 'agree' : attitude, 观点: 'evidence'})) : [],
新任务信息表: items.filter(({id}) => !omit.includes(id)).map(({id}) => ({编号: id, 信息: changed && id === 'I001' ? 'revised' : id})), 自由信息: ''});
const reply = (actor, version, submissionId, value, confirmations) => ({op: 'reply', input: {actor, version, submissionId,
  payload: value, ...(confirmations === undefined ? {} : {confirmations})}});
const decision = (submission, item, action, extra = {}) => ({op: 'decision', input: {submission_id: submission,
  previous_version: 6, actor: 'owner', item_id: item, action, reason: 'new scope', evidence: 'checked', ...extra}});
const standard = (selected = items.slice(1)) => ({goal: 'follow-up', acceptance: 'verify', items: selected});
const seed = reply('A', 0, 'p1', payload());
const rounds = [seed, reply('B', 1, 'r1', payload('disagree')), reply('A', 2, 'p2', payload('agree', true)),
  reply('B', 3, 'r2', payload('disagree', true)), reply('A', 4, 'p3', payload('agree', true)), reply('B', 5, 'r3', payload('disagree', true))];
const persisted = value => JSON.parse(JSON.stringify(value));

function baseline(events, initial = records) {
  let state = structuredClone(initial);
  let writes;
  const store = {get: key => structuredClone(state[key]), list: prefix => Object.entries(state)
    .filter(([key]) => key.startsWith(prefix)).map(([, value]) => structuredClone(value)),
  put(key, value) { writes.push([key, persisted(value)]); state[key] = persisted(value); },
  transaction(run) {
    const before = structuredClone(state);
    try { return run(); } catch (error) { state = before; throw error; }
  }};
  const tasks = new Tasks(store);
  const teams = new Teams(store, tasks);
  let successor;
  const observations = [];
  const prepared = [];
  for (const original of events) {
    const event = structuredClone(original);
    if (event.op === 'fixture') { state[event.key] = structuredClone(event.value); prepared.push(event); continue; }
    if (event.op === 'ready') event.key = `task:${successor}`;
    writes = [];
    const {input} = event;
    try {
      let result;
      if (event.op === 'ready') result = tasks.continuationReady(tasks.get(successor));
      else if (event.op === 'reply') result = teams.reply('team', input.actor, input.version, input.submissionId, input.payload, input.confirmations);
      else result = teams.userDecision('team', input);
      if (result?.decision?.successorTaskId) event.successorId = successor = result.decision.successorTaskId;
      observations.push({result: structuredClone(result), writes});
    } catch (error) {
      if (typeof error.code !== 'string') throw error;
      assert.deepEqual(writes, []);
      observations.push({error: {code: error.code, message: error.message}, writes});
    }
    if (event.op !== 'ready') {
      const fingerprintInput = event.op === 'reply' ? {actor: input.actor, version: input.version, payload: input.payload,
        ...(input.confirmations?.length ? {deletionConfirmations: input.confirmations} : {})} : input;
      event.fingerprint = createHash('sha256').update(JSON.stringify(fingerprintInput)).digest('hex');
    }
    prepared.push(event);
  }
  return {events: prepared, observations};
}

test('legacy Team transition and trusted decision write plans match actual Node', context => {
  assert(process.env.RUST_LEGACY_TEAM_DIFF);
  const revise = decision('revise', 'I001', 'revise', {successor: standard()});
  const accept = decision('accept', 'I002', 'accept');
  const scenarios = [
    [seed, seed, reply('A', 0, 'p1', payload(null, true)), reply('B', 0, 'stale', payload('agree')),
      reply('A', 1, 'self', payload('agree')), reply('B', 1, 'bad', payload()), ...rounds.slice(1),
      reply('A', 6, 'fourth', payload('agree')), decision('early', 'I001', 'accept', {previous_version: 5}),
      {op: 'fixture', key: 'session:old', value: {teamTaskId: 'root', status: 'ended', pendingTools: ['unknown']}}, revise,
      {op: 'fixture', key: 'session:old', value: {taskId: 'root', status: 'ended', pendingTools: []}},
      decision('outside', 'I001', 'revise', {successor: standard(items)}),
      decision('drop', 'I001', 'revise', {successor: standard([{id: 'I001'}, {id: 'I002'}])}),
      decision('cycle', 'I001', 'revise', {successor: standard([{id: 'I001', deps: ['I002']}, items[2]])}),
      accept, revise, revise, {...revise, input: {...revise.input, reason: 'changed'}}, {op: 'ready'}],
    [...rounds, decision('stop', 'I001', 'stop'), decision('repeat', 'I001', 'accept')],
    [seed, reply('B', 1, 'agreed', payload('agree')), reply('A', 2, 'closed', payload('agree'))],
    [seed, reply('B', 1, 'delete', payload('disagree', false, ['I001'])),
      reply('A', 2, 'retired', {...payload('agree'), 观点表: payload('agree').观点表.filter(row => row.编号 !== 'I001')}),
      reply('A', 2, 'confirm', {...payload('agree', false, ['I001']), 观点表: payload('agree').观点表.filter(row => row.编号 !== 'I001')}, ['I001'])],
    [seed, rounds[1], reply('A', 2, 'drop-agreed', payload('agree', false, ['I003'])),
      reply('B', 3, 'confirm-agreed', {...payload('agree', false, ['I003']),
        观点表: payload('agree').观点表.filter(row => row.编号 !== 'I003')}, ['I003'])],
  ];
  context.mock.method(Date, 'now', () => 12345);
  let count = 0;
  for (const [index, scenario] of scenarios.entries()) {
    const {events, observations} = baseline(scenario);
    const run = spawnSync(process.env.RUST_LEGACY_TEAM_DIFF, [], {input: JSON.stringify({records, events}), encoding: 'utf8', timeout: 5000});
    assert.ifError(run.error);
    assert.equal(run.status, 0, run.stderr);
    const actual = JSON.parse(run.stdout);
    assert.equal(actual.length, observations.length);
    for (const [step, expected] of observations.entries()) {
      const contextMessage = entry => {
        const message = entry.error?.message;
        if (!message?.includes('\n当前前表:')) return entry;
        const [prefix, snapshot] = message.split('\n当前前表:');
        return {...entry, error: {...entry.error, message: prefix, previous: JSON.parse(snapshot)}};
      };
      assert.deepEqual(contextMessage(actual[step]), contextMessage(expected), `sequence ${index}, decision ${step}`);
      if (expected.error) assert.deepEqual(actual[step].writes, []);
    }
    if (index === 0) {
      const creation = actual.find(step => step.writes.length === 5);
      assert(creation);
      assert.deepEqual(creation.writes[2][1].continuation.waitFor, ['I003']);
      assert.equal(creation.writes[4][1].decisions.I002.superseded, true);
      assert.deepEqual(actual.at(-1), {result: false, writes: []});
    }
    count += observations.length;
  }
  context.diagnostic(`${scenarios.length} sequences; ${count} decisions`);
});
