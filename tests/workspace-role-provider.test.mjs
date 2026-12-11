import assert from 'node:assert/strict';
import {mkdtemp, open, rm, writeFile} from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import {setTimeout as sleep} from 'node:timers/promises';
import {createWorkspaceRoleBroker} from '../src/application/workspace-role-broker.mjs';
import {complete} from '../src/infrastructure/provider.mjs';

const settings = {base_url: 'https://example.invalid/v1', model: 'test', provider_id: 'test-provider',
  timeout_ms: 2000, max_output: 8, length_retry_max_output: 16, max_context_chars: 8192};
const scope = {conversationId: 'fixture', memberId: 'A', filename: 'role.md', profileId: 'test-profile',
  providerId: settings.provider_id, model: settings.model, endpoint: `${settings.base_url}/chat/completions`,
  purpose: 'workspace-role-prompt'};
const context = {messages: [{role: 'system', content: 'Harness'}, {role: 'user', content: 'History'}]};
const denied = {code: 'workspace_role_denied'};
const reply = reason => new Response(JSON.stringify({choices: [{finish_reason: reason, message: {content: 'OK'}}]}));

async function fixture(run, idleMs) {
  const binary = process.env.ROOT_MARKDOWN_HELPER;
  assert(binary, 'Set ROOT_MARKDOWN_HELPER to the absolute path of the offline G27 build');
  const directory = await mkdtemp(path.resolve('tmp/g37-fixture-'));
  const broker = createWorkspaceRoleBroker({binary, idleMs});
  let anchor;
  try {
    await writeFile(path.join(directory, scope.filename), '# authorized');
    anchor = await open(directory);
    await broker.operator.setBinding(scope);
    await broker.operator.confirm(await broker.operator.prepare(anchor));
    const {content, receipt} = await broker.reader.read(scope);
    const workspaceRole = {content, assertCurrent(destination) {
      broker.reader.assertCurrent(receipt, {...scope, ...destination});
      return true;
    }};
    await run({workspaceRole, broker});
  } finally {
    await broker.operator.close();
    await anchor?.close();
    await rm(directory, {recursive: true});
  }
}

test('checks the actual destination on each send and projects only a wire user message', async () => {
  await fixture(async ({workspaceRole}) => {
    const sent = [];
    const transport = (url, options) => {
      assert.equal(url, scope.endpoint);
      sent.push(JSON.parse(options.body));
      return reply(sent.length === 1 ? 'length' : 'stop');
    };
    await complete(settings, context, undefined, transport, {workspaceRole});
    assert.deepEqual(sent.map(body => body.max_tokens), [8, 16]);
    for (const body of sent) assert.deepEqual(body.messages, [context.messages[0],
      {role: 'user', content: '[Workspace role prompt]\n# authorized'}, context.messages[1]]);
    await assert.rejects(complete({...settings, base_url: `${settings.base_url}/other`}, context,
      undefined, transport, {workspaceRole}), denied);
    assert.equal(sent.length, 2);
    assert.equal(context.messages.length, 2);
  });
});

test('expired or revoked disclosure makes zero sends; revocation after first send blocks length retry', async () => {
  let sends = 0;
  const transport = () => { sends++; return reply('stop'); };
  await fixture(async ({workspaceRole}) => {
    await sleep(300);
    await assert.rejects(complete(settings, context, undefined, transport, {workspaceRole}), denied);
  }, 250);
  await fixture(async ({workspaceRole, broker}) => {
    await broker.operator.revoke();
    await assert.rejects(complete(settings, context, undefined, transport, {workspaceRole}), denied);
  });
  assert.equal(sends, 0);
  await fixture(async ({workspaceRole, broker}) => {
    const length = async () => { sends++; await broker.operator.revoke(); return reply('length'); };
    await assert.rejects(complete(settings, context, undefined, length, {workspaceRole}), denied);
    assert.equal(sends, 1);
  });
});
