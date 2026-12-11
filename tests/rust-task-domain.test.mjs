import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import test from 'node:test';
import {Tasks} from '../src/domain/tasks.mjs';

const taskKey = 'task:parent';
const childKey = 'task:child';
const teamKey = 'team:proposal';
const sessionKey = 'session:run';
const fixture = (key, value) => ({op: 'fixture', key, value});
const ready = {op: 'ready', key: childKey};
const review = (item, input = {}) => ({op: 'review', key: taskKey, item,
  input: {reviewer: 'reviewer', evidence: 'checked', passed: true, ...input}});
const accept = (input = {}) => ({op: 'accept', key: taskKey,
  input: {reviewer: 'reviewer', evidence: 'verified', passed: true, ...input}});
const result = (revision, executor) => ({revision, executor, info: 'standard', session: 'run'});
const parent = {id: 'parent', status: 'todo', teamId: 'proposal', owner: 'new-owner', executedBy: 'original-owner',
  items: [{id: 'second'}, {id: 'first'}], itemResults: {first: result(1, 'worker'), second: result(1, 'other')}};
const child = {id: 'child', continuation: {taskId: 'parent', waitFor: ['first'], basis: {first: 'run'}}};
const team = {state: 'escalated', accepted: ['second'], unresolved: ['first'], decisions: {},
  current: {first: {info: 'standard', revision: 1}, second: {info: 'standard', revision: 1}}};
const approved = {...team, decisions: {first: {action: 'accept', affected: []}}};
const superseded = {...team, decisions: {first: {action: 'accept', affected: [], superseded: true}}};
const revised = {...approved, current: {...team.current, first: {...team.current.first, revision: 2}}};
const ended = {status: 'ended', pendingTools: []};
const records = {[taskKey]: parent, [childKey]: child, [teamKey]: team, [sessionKey]: ended};

function observeNode(scenario) {
  const snapshot = structuredClone(scenario.records);
  let writes;
  const tasks = new Tasks({transaction: run => run(), get: key => structuredClone(snapshot[key]),
    put(key, value) {
      writes.push([key, structuredClone(value)]);
      snapshot[key] = structuredClone(value);
    }});
  return scenario.events.flatMap(({op, key, value, item, input, action}) => {
    if (op === 'fixture') { snapshot[key] = structuredClone(value); return []; }
    writes = [];
    const id = key.slice('task:'.length);
    try {
      const result = op === 'ready' ? tasks.continuationReady(tasks.get(id)) :
        op === 'review' ? tasks.reviewItem(id, item, input) :
          op === 'control' ? tasks.control(id, action) : tasks.accept(id, input);
      return [{result, writes}];
    } catch (error) {
      if (typeof error.code !== 'string') throw error;
      return [{error: {code: error.code, message: error.message}, writes}];
    }
  });
}

test('legacy R2 version, successor and acceptance sequence matches actual Tasks', context => {
  assert(process.env.RUST_TASK_DOMAIN_DIFF, 'Set RUST_TASK_DOMAIN_DIFF to the built example');
  const scenarios = [{records, events: [
    ready, accept(), review('first'), fixture(teamKey, superseded), review('first'),
    fixture(teamKey, approved), review('first', {reviewer: 'worker'}), review('first', {evidence: '\uFEFF'}),
    review('first', {passed: 'yes'}), fixture(sessionKey, {...ended, pendingTools: ['unknown']}),
    review('first'), fixture(sessionKey, ended), review('first', {passed: false}), ready,
    review('first'), ready, fixture(childKey, {...child, continuation: {...child.continuation, basis: {first: 'old-run'}}}),
    ready, fixture(childKey, child), review('second'), fixture(teamKey, revised), ready,
    accept(), {key: taskKey, op: 'control', action: 'rework'}, review('first'),
    fixture(teamKey, {...approved, current: {...team.current, first: {...team.current.first, info: 'changed'}}}),
    review('first'), fixture(teamKey, approved), review('first'), accept({reviewer: 'original-owner'}),
    accept({reviewer: 'worker'}), accept({evidence: ''}), accept({passed: 1}),
    accept({passed: false}), review('first'), accept(), accept(),
  ]}, {records, events: [
    fixture(teamKey, {...approved, decisions: {...approved.decisions, second: {action: 'revise', affected: ['first']}}}),
    review('first'), ready, fixture(taskKey, {...parent, deleted: true}), ready,
  ]}];
  const run = spawnSync(process.env.RUST_TASK_DOMAIN_DIFF, [], {input: JSON.stringify(scenarios), encoding: 'utf8', timeout: 5000});
  assert.ifError(run.error);
  assert.equal(run.status, 0, run.stderr);
  const actual = JSON.parse(run.stdout);
  const expected = scenarios.map(observeNode);
  assert.deepEqual(actual, expected);
  for (const step of actual.flat()) assert.equal(step.writes.length, step.error || typeof step.result === 'boolean' ? 0 : 1);
  assert.deepEqual(actual[0].filter(step => typeof step.result === 'boolean').map(step => step.result),
    [false, false, true, false, false]);
  assert.deepEqual([...new Set(actual[0].flatMap(step => step.result?.status ?? []))].sort(),
    ['blocked', 'done', 'review', 'todo']);
  context.diagnostic(`${scenarios.length} sequences; ${expected.flat().length} checked decisions`);
});
