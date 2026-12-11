import assert from 'node:assert/strict';
import test from 'node:test';
import {observeProviderRejection} from '../src/prototypes/team-runtime-host/provider-response-observer.mjs';

const error = {status: 'error', error: 'http_401: provider HTTP 401；响应正文未写入日志'};

test('classification requires exactly one real rejection and a matching error outcome', () => {
  const observer = observeProviderRejection();
  assert.equal(observer.isUnauthorized(error), false);
  observer.response(401);
  assert.equal(observer.isUnauthorized(error), true);
  assert.equal(observer.isUnauthorized({...error, status: 'cancelled'}), false);
  observer.response(401);
  assert.equal(observer.isUnauthorized(error), false);
});

test('a partial response or tool entry preserves uncertainty', () => {
  const partial = observeProviderRejection();
  partial.response(200);
  assert.equal(partial.isUnauthorized(error), false);
  const entered = observeProviderRejection();
  entered.response(401);
  entered.event({type: 'tool_execution_start'});
  assert.equal(entered.isUnauthorized(error), false);
});
