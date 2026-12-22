import test from 'node:test';
import assert from 'node:assert/strict';
import {moveAgent, orderedAgents} from '../src/interfaces/web/lib/agent-order.ts';

test('moving an agent up or down preserves the dispatch order', () => {
  const names = ['A', 'B', 'C'];
  assert.deepEqual(moveAgent(names, 'A', 'C'), ['B', 'C', 'A']);
  assert.deepEqual(moveAgent(names, 'C', 'A'), ['C', 'A', 'B']);
  assert.equal(moveAgent(names, 'missing', 'A'), names);
  assert.deepEqual(names, ['A', 'B', 'C']);
});

test('refresh keeps current statuses and appends new members in server order', () => {
  const members = ['D', 'A', 'C', 'E'].map(agent => ({agent, running: agent === 'C'}));
  const result = orderedAgents(members, ['B', 'C', 'A']);
  assert.deepEqual(result.map(member => member.agent), ['C', 'A', 'D', 'E']);
  assert.equal(result[0], members[2]);
});
