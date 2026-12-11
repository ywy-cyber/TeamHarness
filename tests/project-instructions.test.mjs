import assert from 'node:assert/strict';
import {mkdir, mkdtemp, rm, symlink, writeFile} from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import {fileURLToPath} from 'node:url';
import {Application} from '../src/application/api.mjs';
import {Store} from '../src/infrastructure/store.mjs';
import {reply, settingsFor} from './accept.mjs';

async function fixture(context) {
  const directory = await mkdtemp(fileURLToPath(new URL('../tmp/pi-context-', import.meta.url)));
  const workspace = path.join(directory, 'workspace');
  await mkdir(workspace);
  const store = new Store(path.join(directory, 'test.sqlite'));
  context.after(async () => {
    try { store.close(); }
    finally { await rm(directory, {recursive: true, force: true}); }
  });
  const requests = [];
  const transport = async (_url, request) => {
    requests.push(JSON.parse(request.body));
    return reply()();
  };
  const app = new Application(store, settingsFor(workspace), {transport});
  return {directory, workspace, requests, app,
    create: instructions => app.dispatch('POST', '/api/sessions', {instructions})};
}

test('Pi selector uses same-directory priority and appends a snapshot to the host system prompt', async context => {
  const {directory, workspace, requests, app, create} = await fixture(context);
  await writeFile(path.join(directory, 'AGENTS.md'), 'outside workspace');
  await writeFile(path.join(workspace, 'CLAUDE.md'), 'fallback');
  const fallback = await create(['pi-context']);
  assert.match(fallback.settings.system_prompt, /CLAUDE\.md[^\n]*\nfallback$/);
  await writeFile(path.join(workspace, 'AGENTS.md'), 'standard');
  assert.match((await create(['pi-context'])).settings.system_prompt, /\nstandard$/);
  await writeFile(path.join(workspace, 'AGENTS.override.md'), '\uFEFFoverride text');

  const plain = await create();
  assert.equal(plain.settings.system_prompt, 'fixture system');
  const selected = await create(['pi-context']);
  assert.equal(selected.settings.network, false);
  assert.deepEqual(selected.settings.tools, []);
  await writeFile(path.join(workspace, 'AGENTS.override.md'), 'changed after creation');
  const run = await app.dispatch('POST', `/api/sessions/${selected.id}/prompt`, {prompt: 'offline fixture'});
  assert.equal(run.status, 'ended');
  assert.equal(requests.length, 1);
  const system = requests[0].messages.find(message => message.role === 'system').content;
  assert.match(system, /^fixture system\n/);
  assert.match(system, /AGENTS\.override\.md/);
  assert.match(system, /\noverride text$/);
  assert.doesNotMatch(system, /outside workspace|fallback|changed after creation|\uFEFF/);
});

test('Pi selector rejects unsafe candidates without falling back or creating a session', async context => {
  const {directory, workspace, app, create} = await fixture(context);
  const override = path.join(workspace, 'AGENTS.override.md');
  const outside = path.join(directory, 'AGENTS.md');
  await writeFile(outside, 'outside workspace');
  await assert.rejects(create(['pi-context']), {code: 'instructions'});
  await writeFile(path.join(workspace, 'AGENTS.md'), 'safe fallback');
  await symlink(outside, override);
  await assert.rejects(create(['pi-context']), /符号链接/);
  await rm(override);
  await mkdir(override);
  await assert.rejects(create(['pi-context']), /普通文件/);
  await rm(override, {recursive: true});
  await writeFile(override, '指'.repeat(10001));
  await assert.rejects(create(['pi-context']), {code: 'context_limit'});
  assert.deepEqual(await app.dispatch('GET', '/api/sessions'), []);
});

test('Pi selector cannot bypass the existing path allowlist or memory confirmation', async context => {
  const {workspace, app, create} = await fixture(context);
  await writeFile(path.join(workspace, 'PROJECT.md'), 'legacy project');
  await writeFile(path.join(workspace, 'MEMORY.md'), 'confirmed memory');
  await writeFile(path.join(workspace, 'AGENTS.md'), 'project instructions');
  await assert.rejects(create(['../AGENTS.md']), {code: 'instructions'});
  await assert.rejects(create(['pi-context', 'MEMORY.md']), /用户确认/);
  assert.deepEqual(await app.dispatch('GET', '/api/sessions'), []);
  const session = await app.dispatch('POST', '/api/sessions', {
    instructions: ['PROJECT.md', 'pi-context', 'MEMORY.md'], confirmed_memory: true,
  });
  assert.match(session.settings.system_prompt, /\nlegacy project\n[\s\S]+\nproject instructions\nconfirmed memory$/);
});
