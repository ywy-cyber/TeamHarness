import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import test from 'node:test';
import {Tasks} from '../src/domain/tasks.mjs';

const record = (id, extra = {}) => ({id, status: 'todo', goal: 'goal', acceptance: 'acceptance', owner: 'A',
  priority: 0, deps: [], resources: [], items: [], authorized: false, ...extra});
const event = (id, deps) => ({id, deps});

function observeNode({records, events}) {
  const state = new Map(Object.entries(structuredClone(records)).map(([id, task]) => [`task:${id}`, task]));
  let reads;
  let writes;
  const tasks = new Tasks({transaction: run => run(), get(key) {
    reads.push(key);
    return structuredClone(state.get(key));
  }, put(key, task) {
    writes.push([key, structuredClone(task)]);
    state.set(key, structuredClone(task));
  }});
  return events.map(({id, deps}) => {
    reads = [];
    writes = [];
    try {
      const result = tasks.update(id, {deps});
      return {result, reads, writes};
    } catch (error) {
      if (typeof error.code !== 'string') throw error;
      return {error: {code: error.code, message: error.message}, reads, writes};
    }
  });
}

test('Rust dependency decisions match real Node Tasks.update event by event', context => {
  assert(process.env.RUST_TASK_DEPS_DIFF, 'Set RUST_TASK_DEPS_DIFF to the Rust differential example');
  const scenarios = [{records: {
    A: record('A'), B: record('B', {status: 'paused'}), C: record('C', {status: 'blocked'}),
    deleted: record('deleted', {deleted: true}), busy: record('busy', {status: 'running'}),
    review: record('review', {teamId: 'team', sessionId: 'session'}),
    session: record('session', {sessionId: 'session'}),
    cycle: record('cycle', {deps: ['cycle']}),
  }, events: [
    event('A', ['B']), event('B', ['C']), event('C', ['A']), event('A', ['A']),
    event('A', ['B', 'C']), event('A', ['cycle']), event('A', ['missing', 'A']),
    event('A', ['A', 'missing']), event('A', ['deleted']), event('A', ['missing', 'missing']),
    event('A', ''), event('A', null), event('A', {B: true}), event('A', ['']),
    event('review', null), event('session', ['A']), event('busy', null), event('deleted', ['A']),
    event('missing', null), event('C', ['A']), event('B', []), event('A', ['B']), event('C', ['A']),
    event('C', ['A']),
  ]}];
  for (const depsA of [[], ['B'], ['C'], ['B', 'C']]) {
    for (const depsB of [[], ['A'], ['C'], ['A', 'C']]) {
      for (const depsC of [[], ['A'], ['B'], ['B', 'A']]) {
        scenarios.push({records: {A: record('A', {deps: depsA}), B: record('B', {deps: depsB}),
          C: record('C', {deps: depsC})}, events: [event('A', ['C', 'B']), event('B', []), event('A', ['B', 'C'])]});
      }
    }
  }
  const rust = spawnSync(process.env.RUST_TASK_DEPS_DIFF, [], {
    input: JSON.stringify(scenarios), encoding: 'utf8', timeout: 5000,
  });
  assert.ifError(rust.error);
  assert.equal(rust.status, 0, rust.stderr);
  const actual = JSON.parse(rust.stdout);
  assert.equal(actual.length, scenarios.length);
  for (const [index, scenario] of scenarios.entries()) {
    assert.deepEqual(actual[index], observeNode(scenario), `scenario ${index}: ${JSON.stringify(scenario)}`);
    for (const step of actual[index]) assert.equal(step.writes.length, step.error ? 0 : 1);
  }
  context.diagnostic(`${scenarios.length} scenarios; ${scenarios.reduce((sum, entry) => sum + entry.events.length, 0)} decisions`);
});
