import assert from 'node:assert/strict';
import test from 'node:test';
import {providerFailureTracker} from '../src/prototypes/team-runtime-host/provider-failure.mjs';

const rejected = {status: 'error', error: 'http_401: provider HTTP 401；响应正文未写入日志'};

test('only the first observed real rejection with a matching terminal result is definite', async () => {
  const tracker = providerFailureTracker(async () => new Response(null, {status: 401}));
  assert.equal(tracker.classify(rejected), undefined);
  await tracker.transport();
  assert.equal(tracker.classify(rejected), 'http_401');
  assert.equal(tracker.classify({...rejected, status: 'cancelled'}), undefined);
  assert.equal(tracker.classify({...rejected, error: 'pi_failed'}), undefined);
  await tracker.transport();
  assert.equal(tracker.classify(rejected), undefined);
});

test('an interrupted transport or any entered tool cannot produce a definite error', async () => {
  const broken = providerFailureTracker(async () => { throw new Error('stream ended'); });
  await assert.rejects(broken.transport(), /stream ended/);
  assert.equal(broken.classify(rejected), undefined);
  const entered = providerFailureTracker(async () => new Response(null, {status: 401}));
  await entered.transport();
  entered.observe({type: 'tool_execution_start'});
  assert.equal(entered.classify(rejected), undefined);
});
