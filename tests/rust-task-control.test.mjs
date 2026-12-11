import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import test from 'node:test';
import {Tasks} from '../src/domain/tasks.mjs';

const statuses = ['todo', 'running', 'pause_requested', 'cancel_requested', 'paused', 'blocked',
  'review', 'done', 'cancelled', 'legacy_unknown'];
const actions = ['pause', 'resume', 'cancel', 'delete', 'rework', 'start', null, 4, {action: 'pause'}];
const task = (id, status, extra = {}) => ({id, status, deps: [], authorized: false, payload: {keep: true}, ...extra});
const sequence = (status, actions, dependent = {}) => ({id: 'target', records: {
  target: task('target', status), ...dependent}, actions});

function observeNode({id, records, actions}) {
  const state = structuredClone(records);
  let observation;
  const tasks = new Tasks({
    transaction: run => run(),
    get: key => structuredClone(state[key.slice('task:'.length)]),
    list(prefix) {
      assert.equal(prefix, 'task:');
      observation.listed = true;
      return structuredClone(Object.values(state));
    },
    put(key, record) {
      observation.writes.push([key, structuredClone(record)]);
      state[key.slice('task:'.length)] = structuredClone(record);
    },
  });
  return actions.map(action => {
    observation = {listed: false, writes: []};
    try {
      const result = tasks.control(id, action);
      return {...observation, result};
    } catch (error) {
      if (typeof error.code !== 'string') throw error;
      return {...observation, error: {code: error.code, message: error.message}};
    }
  });
}

test('Rust task-control decisions and write intents match real Node Tasks.control', context => {
  assert(process.env.RUST_TASK_CONTROL_DIFF, 'Set RUST_TASK_CONTROL_DIFF to the built Rust differential example');
  const sequences = [
    ...statuses.flatMap(status => actions.map(action => sequence(status, [action]))),
    sequence('running', ['pause', 'pause', 'resume', 'cancel', 'pause', 'delete', 'cancel']),
    sequence('blocked', ['rework', 'pause', 'resume', 'cancel', 'pause', 'delete', 'resume']),
    sequence('review', ['resume', 'delete', 'delete']),
    sequence('done', ['delete', 'pause'], {other: task('other', 'done', {deps: ['target']})}),
    sequence('running', ['delete'], {other: task('other', 'todo', {deps: ['target']})}),
    sequence('paused', ['delete', 'resume'], {other: task('other', 'todo', {deps: ['target'], deleted: true})}),
    sequence('todo', ['delete'], {other: task('other', 'todo', {deps: ['elsewhere']})}),
    {id: 'target', records: {}, actions},
    {id: 'target', records: {target: task('target', 'running', {deleted: true})}, actions},
  ];
  const rust = spawnSync(process.env.RUST_TASK_CONTROL_DIFF, [], {
    input: JSON.stringify(sequences), encoding: 'utf8', timeout: 5000,
  });
  assert.ifError(rust.error);
  assert.equal(rust.status, 0, rust.stderr);
  const results = JSON.parse(rust.stdout);
  assert.equal(results.length, sequences.length);
  for (const [index, scenario] of sequences.entries()) {
    const baseline = observeNode(scenario);
    assert.deepEqual(results[index], baseline, `scenario ${index}: ${JSON.stringify(scenario)}`);
    for (const step of results[index]) assert.equal(step.writes.length, step.error ? 0 : 1);
  }
  context.diagnostic(`${sequences.length} scenarios; ${sequences.reduce((sum, entry) => sum + entry.actions.length, 0)} decisions`);
});
