import assert from 'node:assert/strict';
import test from 'node:test';
import {piAgentKernel} from '../src/application/agent.mjs';
import {createToolGate} from '../src/prototypes/team-runtime-tool-gate/index.mjs';
import {callReply, settingsFor} from './fixtures/chat-completions.mjs';

const scope = {id: 11, generation: 7};
const probe = {...scope, name: 'fixture_probe', callId: 'probe', args: {}};
const denied = {code: 'tool_permission'};

test('only the effective fixture allowlist and current envelope reach execution', async () => {
  let executed = 0;
  let current = true;
  const options = {...scope, allowed: ['fixture_probe'], isCurrent: () => current,
    execute: () => { executed++; return 'fixture-ok'; }};
  const gate = createToolGate(options);
  for (const name of ['read', 'write', 'edit', 'bash', 'exec', 'list_directory']) {
    assert.throws(() => createToolGate({...options, allowed: [name]}), denied);
    await assert.rejects(gate.request({...probe, name}), denied);
  }
  for (const change of [{name: 'fixture_stop'}, {id: 12}, {generation: 8}, {args: {path: 'secret'}}]) {
    await assert.rejects(gate.request({...probe, ...change}), denied);
  }
  assert.equal(executed, 0);
  assert.equal((await gate.request(probe)).content[0].text, 'fixture-ok');
  await assert.rejects(gate.request(probe), denied);
  current = false;
  await assert.rejects(gate.request({...probe, callId: 'late'}), denied);
  assert.equal(executed, 1);
});

test('revocation aborts pending calls and ignores completion even if the handler returns later', async () => {
  const completion = Promise.withResolvers();
  let active;
  const gate = createToolGate({...scope, allowed: ['fixture_probe'], isCurrent: () => true,
    execute: (_name, signal) => { active = signal; return completion.promise; }});
  const pending = gate.request(probe);
  gate.revoke();
  assert.equal(active.aborted, true);
  assert.equal(gate.observedCancellation, true);
  await assert.rejects(pending, denied);
  completion.resolve('late');
  await assert.rejects(gate.request({...probe, callId: 'after-revoke'}), denied);
});

test('rejects an old result even if the owner changes epoch before delivering abort', async () => {
  const completion = Promise.withResolvers();
  let generation = scope.generation;
  const gate = createToolGate({...scope, allowed: ['fixture_probe'],
    isCurrent: current => current.generation === generation, execute: () => completion.promise});
  const pending = gate.request(probe);
  generation++;
  completion.resolve('old result');
  await assert.rejects(pending, denied);
  assert.equal(gate.observedCancellation, false);
});

test('the G61 Pi kernel runs permitted tools and cancels at the tool boundary', async () => {
  const settings = settingsFor(process.cwd());
  const stopGate = createToolGate({...scope, allowed: ['fixture_stop'], isCurrent: () => true, execute: () => 'ok'});
  const success = await piAgentKernel.execute(settings, 'isolated', {
    tools: stopGate.tools, terminalTools: ['fixture_stop'],
    transport: () => callReply('fixture_stop', {}, 'stop'),
  });
  assert.equal(success.status, 'ended');
  assert.equal(success.terminatedBy, 'fixture_stop');

  const run = new AbortController();
  const entered = Promise.withResolvers();
  const finish = Promise.withResolvers();
  let requests = 0;
  const gate = createToolGate({...scope, allowed: ['fixture_probe'], isCurrent: () => !run.signal.aborted,
    signal: run.signal, execute: () => { entered.resolve(); return finish.promise; }});
  const pending = piAgentKernel.execute(settings, 'isolated', {
    signal: run.signal, tools: gate.tools,
    transport: () => { requests++; return callReply('fixture_probe', {}, 'probe'); },
  });
  await entered.promise;
  run.abort();
  const outcome = await pending;
  assert.ok(['cancelled', 'error'].includes(outcome.status));
  assert.equal(gate.observedCancellation, true);
  assert(outcome.events.some(event => event.type === 'tool_execution_end' && event.isError));
  finish.resolve('late');
  assert.equal(requests, 1);
});
