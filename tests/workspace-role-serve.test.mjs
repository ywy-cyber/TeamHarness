import assert from 'node:assert/strict';
import {mkdtemp, open, rm, writeFile} from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import {setTimeout as sleep} from 'node:timers/promises';
import {openServeWorkspaceRole} from '../src/application/workspace-role-serve.mjs';

const settings = Object.freeze({api: 'openai-chat-completions', network: true,
  credential_ref: 'env:G38_WORKSPACE_ROLE_TEST_KEY', base_url: 'https://example.invalid/v1',
  model: 'fixture', provider_id: 'provider', timeout_ms: 2000, max_output: 8,
  length_retry_max_output: 16, max_context_chars: 8192});
const scope = Object.freeze({conversationId: 'session', memberId: 'A', filename: 'role.md', profileId: 'fixture',
  endpoint: `${settings.base_url}/chat/completions`, model: settings.model, providerId: settings.provider_id,
  purpose: 'workspace-role-prompt'});
const context = {messages: [{role: 'system', content: 'Harness'}, {role: 'user', content: 'History'}]};
const request = {...scope, settings, context, assertDispatchCurrent: () => true};
const denied = {code: 'workspace_role_denied'};
const reply = reason => new Response(JSON.stringify({choices: [{finish_reason: reason, message: {content: 'OK'}}]}));

async function fixture(run, options) {
  const binary = process.env.ROOT_MARKDOWN_HELPER;
  assert(binary, 'Set ROOT_MARKDOWN_HELPER to the offline G27 executable');
  const directory = await mkdtemp(path.resolve('tmp/g38-fixture-'));
  const previous = process.env.G38_WORKSPACE_ROLE_TEST_KEY;
  let anchor, session;
  try {
    process.env.G38_WORKSPACE_ROLE_TEST_KEY = 'offline-fixture';
    await writeFile(path.join(directory, scope.filename), '# authorized');
    anchor = await open(directory);
    try {
      session = await openServeWorkspaceRole({binary, anchor, scope, confirm: offer => {
        assert.deepEqual(offer.scope, scope);
        return true;
      }, ...options});
    } catch (error) {
      assert.equal(anchor.fd, -1);
      throw error;
    }
    await run(session);
  } finally {
    if (previous === undefined) delete process.env.G38_WORKSPACE_ROLE_TEST_KEY;
    else process.env.G38_WORKSPACE_ROLE_TEST_KEY = previous;
    await session?.close();
    await anchor?.close();
    await rm(directory, {recursive: true});
  }
}

test('serve composition uses the guarded native adapter and rejects alternate transports and scope', async t => {
  const fetch = t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url, scope.endpoint);
    const body = JSON.parse(options.body);
    assert.deepEqual(body.messages, [context.messages[0],
      {role: 'user', content: '[Workspace role prompt]\n# authorized'}, context.messages[1]]);
    return reply(body.max_tokens === 8 ? 'length' : 'stop');
  });
  await fixture(async session => {
    await session.complete(request);
    for (const change of [{transport: fetch}, {kernel: {}}, {memberId: 'B'},
      {settings: {...settings, api: 'other'}}, {settings: {...settings, model: 'other'}}]) {
      await assert.rejects(session.complete({...request, ...change}), denied);
    }
    assert.equal(fetch.mock.callCount(), 2);
    assert.equal(context.messages.length, 2);
  });
});

test('expired, revoked or stale dispatch makes zero sends, and a stale retry is suppressed', async t => {
  let current = true;
  const fetch = t.mock.method(globalThis, 'fetch', async () => {
    current = false;
    return reply('length');
  });
  await fixture(async session => {
    await sleep(100);
    await assert.rejects(session.complete(request), denied);
  }, {idleMs: 60});
  await fixture(async session => {
    await session.revoke();
    await assert.rejects(session.complete(request), denied);
  });
  await fixture(async session => {
    await assert.rejects(session.complete({...request, assertDispatchCurrent: () => false}), denied);
    assert.equal(fetch.mock.callCount(), 0);
    await assert.rejects(session.complete({...request, assertDispatchCurrent: () => current}), denied);
    assert.equal(fetch.mock.callCount(), 1);
  });
});

test('declined operator confirmation closes the inherited handle', async t => {
  const fetch = t.mock.method(globalThis, 'fetch', () => { throw new Error('unexpected send'); });
  await assert.rejects(fixture(() => assert.fail('unexpected grant'), {confirm: () => false}), denied);
  assert.equal(fetch.mock.callCount(), 0);
});
