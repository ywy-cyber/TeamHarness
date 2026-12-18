import assert from 'node:assert/strict';
import test from 'node:test';
import {acceptanceSampler, inspectAcceptance} from '../scripts/acceptance-observation.mjs';

const state = {participants: ['Build', 'Review'], needs_check: [], recent_failures: []};
const chat = {goals: [], stream: [{seq: 1, kind: 'direct_exchange', source: 'Review', summary: 'private fixture'}]};
const transcript = {agent: 'Review', conversation_count: 1, last_message: 2,
  run: 1, entries: [{sequence: 1, kind: 'thinking', text: 'private fixture'}]};

test('tracks an open tool step across samples without copying its arguments', async () => {
  const step = {seq: 1, at: 20, agent_id: 'Review', run_id: 'run', step_id: 'step', tool_name: 'bash'};
  const sample = async (events, after = 0, openToolSteps = []) => (await inspectAcceptance({
    session: 'saved', participants: [], after, openToolSteps,
    get: async () => ({events, next_cursor: events.at(-1)?.seq ?? after}),
  })).sample;
  const started = await sample([{...step, kind: 'tool_started', arguments: 'private fixture'}]);
  assert.deepEqual(started.open_tool_steps, [step]);
  const idle = await sample([], 1, started.open_tool_steps);
  assert.deepEqual(idle.open_tool_steps, [step]);
  const finished = await sample([{seq: 2, kind: 'tool_failed', step_id: 'step'}], 1, idle.open_tool_steps);
  assert.deepEqual(finished.open_tool_steps, []);
});

test('reports an open slow tool once before its terminal record, only with caught-up trace', async () => {
  const records = [];
  const observe = acceptanceSampler((event, fields) => records.push({event, ...fields}));
  const step = {seq: 1, at: 100, kind: 'tool_started', run_id: 'run', step_id: 'step',
    agent_id: 'Review', tool_name: 'bash', arguments: 'private fixture'};
  const sample = (sampledAt, events, error) => observe({session: 'saved', participants: []}, async endpoint => {
    if (error) throw Object.assign(new Error(error), {code: error});
    const after = Number(new URL(endpoint, 'http://localhost').searchParams.get('after'));
    return {events, next_cursor: events.at(-1)?.seq ?? after};
  }, {sampledAt});
  await sample(60_099, [step]);
  await sample(60_100, [], 'http_503');
  assert.deepEqual(records.map(record => record.event), ['session', 'session']);
  await sample(60_101, []);
  await sample(70_000, []);
  await sample(90_100, [{seq: 2, at: 90_100, kind: 'tool_failed', code: 'tool_timeout', step_id: step.step_id}]);
  const diagnostics = records.filter(record => record.event !== 'session');
  assert.deepEqual(diagnostics.map(record => record.event),
    ['slow_tool_steps_open', 'trace_failures', 'slow_tool_steps']);
  assert.equal(diagnostics[0].steps[0].elapsed_ms, 60_001);
  assert.equal(diagnostics[2].steps[0].end_seq, 2);
  assert.equal(diagnostics[2].steps[0].duration_ms, 90_000);
  assert(!JSON.stringify(records).includes('private fixture'));
});

test('records slow tools once across samples without promoting them to anomalies', async () => {
  const records = [];
  const observe = acceptanceSampler((event, fields) => records.push({event, ...fields}));
  const step = {seq: 1, at: 100, agent_id: 'Review', run_id: 'run', step_id: 'slow', tool_name: 'bash'};
  const short = {...step, seq: 2, step_id: 'short'};
  const sample = events => observe({session: 'saved', participants: []}, async endpoint => {
    const after = Number(new URL(endpoint, 'http://localhost').searchParams.get('after'));
    return {events, next_cursor: events.at(-1)?.seq ?? after};
  });
  await sample([{...step, kind: 'tool_started'}, {...short, kind: 'tool_started'}]);
  await sample([
    {seq: 3, at: 60_099, kind: 'tool_finished', step_id: short.step_id},
    {seq: 4, at: 60_100, kind: 'tool_finished', step_id: step.step_id, text: 'private fixture'},
  ]);
  const idle = await sample([]);
  assert.deepEqual(idle.open_tool_steps, []);
  assert.deepEqual(records.filter(row => row.event === 'slow_tool_steps'), [{
    event: 'slow_tool_steps', session: 'saved',
    steps: [{...step, end_seq: 4, ended_at: 60_100, duration_ms: 60_000, outcome: 'tool_finished'}],
  }]);
  assert(!records.some(row => row.event === 'anomaly_detected'));
  assert(!JSON.stringify(records).includes('private fixture'));
});

test('agent samples retain known tool diagnostics but never copy result text', async () => {
  const {sample} = await inspectAcceptance({session: 'saved', state: {...state, participants: ['Review']}, chat,
    get: async endpoint => {
      if (endpoint.includes('/trace?')) return {events: [], next_cursor: 0};
      assert(endpoint.endsWith('/transcript?view=monitor'));
      return {...transcript, entries: [
        {sequence: 1, kind: 'tool_result', name: 'bash', status: 'error', code: 'tool_permission'},
        {sequence: 2, kind: 'tool_result', name: 'bash', status: 'error', text: 'private fixture'},
      ]};
    }});
  assert.deepEqual(sample.agents[0].entries, [
    {sequence: 1, kind: 'tool_result', name: 'bash', status: 'error', code: 'tool_permission'},
    {sequence: 2, kind: 'tool_result', name: 'bash', status: 'error', code: undefined},
  ]);
});

test('agent samples show text growth within a stable sequence without copying text', async () => {
  const sample = async textBytes => (await inspectAcceptance({
    session: 'saved', state: {...state, participants: ['Review']},
    get: async endpoint => endpoint.includes('/trace?')
      ? {events: [], next_cursor: 0}
      : {...transcript, entries: [{...transcript.entries[0], text_bytes: textBytes},
        {sequence: 1, kind: 'tool', text_bytes: 987, text: 'private fixture'}]},
  })).sample.agents[0];
  const initial = await sample(148);
  const grown = await sample(274);
  assert.equal(initial.entries[0].sequence, grown.entries[0].sequence);
  assert.equal(initial.entries[0].text_bytes, 148);
  assert.equal(grown.entries[0].text_bytes, 274);
  assert(!Object.hasOwn(grown.entries[1], 'text_bytes'));
  assert(!Object.hasOwn((await sample('private fixture')).entries[0], 'text_bytes'));
  assert(!JSON.stringify(grown).includes('private fixture'));
});

test('acceptance flags running goals without verified non-blocking mode', async () => {
  const goals = [true, false, undefined].map((non_blocking, index) => ({id: `G-${index}`, status: 'running', non_blocking}));
  const {sample, anomalies} = await inspectAcceptance({session: 'saved', state, chat: {...chat, goals},
    get: async endpoint => endpoint.includes('/trace?') ? {events: [], next_cursor: 0} : transcript});
  assert.equal(sample.goals[0].non_blocking, true);
  assert.deepEqual(anomalies.map(goal => goal.id), ['G-1', 'G-2']);
});

test('a transcript read failure does not hide a run or goal failure', async () => {
  const {sample, anomalies} = await inspectAcceptance({session: 'saved', state,
    chat: {...chat, goals: [{id: 'G-1', status: 'blocked', reason: 'private fixture'}]},
    get: async endpoint => {
      if (endpoint.includes('/trace?')) return {events: [{seq: 1, kind: 'run_failed', code: 'provider_error'}], next_cursor: 1};
      if (endpoint.includes('/Build/')) throw Object.assign(new Error(), {code: 'http_503'});
      return transcript;
    }});
  assert.deepEqual(anomalies.map(({kind}) => kind), ['run_failed', 'goal_not_progressing']);
  assert.deepEqual(sample.agents.map(({agent, error}) => [agent, error]), [['Build', 'http_503'], ['Review', undefined]]);
  assert(!JSON.stringify({sample, anomalies}).includes('private fixture'));
});

test('only new alerts are emitted, even after a state read failure', async () => {
  const records = [];
  const observe = acceptanceSampler((event, fields) => records.push({event, ...fields}));
  const goal = {id: 'G-1', status: 'blocked'};
  const blocked = {state, chat: {...chat, goals: [goal]}};
  const poll = (observation, events = []) => observe({
    session: 'saved', ...observation, participants: [],
  }, async endpoint => {
    const after = Number(new URL(endpoint, 'http://localhost').searchParams.get('after'));
    return {events, next_cursor: events.at(-1)?.seq ?? after};
  });
  const runFailure = {seq: 1, kind: 'run_failed', code: 'provider_error'};
  await poll(blocked, [runFailure]);
  await poll(blocked);
  await poll({state: null, state_error: 'http_503'}, [{...runFailure, seq: 2}]);
  await poll(blocked);
  await poll({state, chat});
  await poll(blocked);
  const alerts = records.filter(record => record.event === 'anomaly_detected');
  assert.deepEqual(alerts.map(({anomalies}) => anomalies.map(({kind, seq}) => [kind, seq])), [
    [['run_failed', 1], ['goal_not_progressing', undefined]],
    [['run_failed', 2]],
    [['goal_not_progressing', undefined]],
  ]);
});

test('advisory tool failures and intentional stops do not stop the next sample', async () => {
  const {sample, anomalies, failures} = await inspectAcceptance({session: 'saved',
    state: {...state, recent_failures: [{code: 'control_stop'}]}, chat,
    get: async endpoint => endpoint.includes('/trace?')
      ? {events: [{seq: 1, kind: 'tool_failed', code: 'tool_error', tool_name: 'bash', text: 'private fixture'},
        {seq: 2, kind: 'run_failed', code: 'user_cancelled', tool_name: 'private fixture'}], next_cursor: 2}
      : transcript});
  assert.deepEqual(failures.map(({tool_name}) => tool_name), ['bash', undefined]);
  assert(!JSON.stringify(failures).includes('private fixture'));
  assert.equal(sample.agents[0].error, 'invalid_observation');
  assert.deepEqual(anomalies, []);
});

test('trace pages preserve failures outside the recent window and resume at the last successful page', async () => {
  const events = Array.from({length: 201}, (_, index) => {
    const seq = index + 1;
    return seq === 1 ? {seq, kind: 'run_failed', code: 'provider_error'} : {seq, kind: 'tool_finished'};
  });
  let unavailable = true;
  const read = after => inspectAcceptance({session: 'saved', state: {...state, participants: []}, chat, after,
    get: async endpoint => {
      const cursor = Number(new URL(endpoint, 'http://localhost').searchParams.get('after'));
      if (cursor === 200 && unavailable) throw Object.assign(new Error(), {code: 'http_503'});
      const batch = events.slice(cursor, cursor + 200);
      return {events: batch, next_cursor: batch.at(-1)?.seq ?? cursor};
    }});
  const first = await read(0);
  assert.deepEqual(first.anomalies.map(({seq}) => seq), [1]);
  assert.equal(first.sample.trace_error, 'http_503');
  assert.equal(first.sample.trace_cursor, 200);
  unavailable = false;
  const second = await read(first.sample.trace_cursor);
  assert.equal(second.sample.trace_cursor, 201);
  assert.deepEqual(second.failures, []);
});

test('records overlapping runs that both start and finish between polling samples', async () => {
  const events = [
    {kind: 'run_started', agent_id: 'Build', run_id: 'build'},
    {kind: 'run_started', agent_id: 'Review', run_id: 'review'},
    {kind: 'tool_finished', agent_id: 'Build', run_id: 'build'},
    {kind: 'run_finished', agent_id: 'Review', run_id: 'review'},
    {kind: 'run_finished', agent_id: 'Build', run_id: 'build'},
  ].map((event, index) => ({...event, seq: index + 1, at: 100 + index, text: 'private fixture'}));
  const {lifecycle} = await inspectAcceptance({session: 'saved', state: {...state, participants: [], running: []},
    chat, get: async () => ({events, next_cursor: 5})});
  assert.deepEqual(lifecycle.map(({seq, at, kind, agent_id, run_id}) => [seq, at, kind, agent_id, run_id]), [
    [1, 100, 'run_started', 'Build', 'build'],
    [2, 101, 'run_started', 'Review', 'review'],
    [4, 103, 'run_finished', 'Review', 'review'],
    [5, 104, 'run_finished', 'Build', 'build'],
  ]);
  assert(!JSON.stringify(lifecycle).includes('private fixture'));
});

test('cancellation closes a run in the lifecycle and only unexpected cancellations are anomalies', async () => {
  const events = [
    {kind: 'run_started', agent_id: 'Build', run_id: 'build'},
    {kind: 'run_started', agent_id: 'Review', run_id: 'review'},
    {kind: 'run_cancelled', agent_id: 'Build', run_id: 'build', code: 'user_cancelled'},
    {kind: 'run_cancelled', agent_id: 'Review', run_id: 'review', code: 'unknown_outcome'},
  ].map((event, index) => ({...event, seq: index + 10, at: 100 + index}));
  const {sample, lifecycle, failures, anomalies} = await inspectAcceptance({session: 'saved',
    state: {...state, participants: []}, chat, after: 9, get: async () => ({events, next_cursor: 13})});
  assert.deepEqual(lifecycle, events);
  assert.equal(sample.trace_cursor, 13);
  assert.deepEqual(failures, []);
  assert.deepEqual(anomalies, [events[3]]);
});

test('the final sample resumes the periodic cursor and records the unpolled lifecycle tail', async () => {
  const records = [];
  const snapshot = acceptanceSampler((event, fields) => records.push({event, ...fields}));
  const observation = {session: 'saved', participants: []};
  const step = {seq: 1, kind: 'tool_started', at: 20, agent_id: 'Build', run_id: 'run',
    step_id: 'step', tool_name: 'bash'};
  const periodic = await snapshot(observation, async endpoint => {
    assert.match(endpoint, /after=0&/);
    return {events: [step], next_cursor: 1};
  }, {sampledAt: 20});
  assert.equal(periodic.open_tool_steps.length, 1);
  const events = [
    {...step, seq: 2, kind: 'tool_failed', code: 'exec_failed'},
    {seq: 3, kind: 'run_finished', at: 30, agent_id: 'Build', run_id: 'run'},
  ];
  const final = await snapshot(observation, async endpoint => {
    assert.match(endpoint, /after=1&/);
    return {events, next_cursor: 3};
  }, {final: true});
  assert.deepEqual(final.open_tool_steps, []);
  assert.equal(final.trace_cursor, 3);
  assert.deepEqual(records.map(record => record.event), ['session', 'session', 'run_lifecycle', 'trace_failures']);
  assert.equal(records[1].final, true);
  assert.deepEqual(records[2].events.map(event => event.seq), [3]);
  assert.deepEqual(records[3].failures.map(event => event.seq), [2]);
});
