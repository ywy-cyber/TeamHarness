import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {fileURLToPath} from 'node:url';
import {candidateProvider} from '../src/prototypes/team-runtime-host/provider-settings.mjs';
import {Ledger} from '../src/infrastructure/ledger.mjs';
import {SqliteDispatch} from '../src/infrastructure/sqlite-dispatch.mjs';
import {Store} from '../src/infrastructure/store.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const directory = fs.mkdtempSync(path.join(root, 'tmp/p4-consumption-'));
const workspace = path.join(directory, 'workspace');
fs.mkdirSync(workspace);
const configFile = path.join(directory, 'profiles.json');
const profile = {
  provider: 'fixture', model: 'fixture-model', system_prompt: 'fixture system',
  workspace, tools: [], timeout_ms: 100, max_output: 100, retries: 0, context_window: 4096,
};
fs.writeFileSync(configFile, JSON.stringify({active: 'fixture',
  providers: {
    fixture: {provider_id: 'fixture', base_url: 'https://example.invalid/v1',
      credential_ref: 'env:HARNESS_TEST_MISSING_KEY', network: true},
    alternate: {provider_id: 'alternate', base_url: 'https://alternate.invalid/v1',
      api: 'openai-chat-completions', credential_ref: 'env:ALTERNATE_TEST_KEY', network: true},
    offline: {provider_id: 'offline', base_url: 'https://offline.invalid/v1',
      credential_ref: 'env:OFFLINE_TEST_KEY', network: false},
  },
  profiles: {fixture: profile, alternate: {...profile, provider: 'alternate', model: 'alternate-model'},
    offline: {...profile, provider: 'offline'}},
}));

const model = (role, libraryIds = ['A']) => candidateProvider(configFile, {agent: 'A', activeProfile: 'fixture', role, libraryIds});

test('canonical Agent resolves its current provider and model through the stored profile', () => {
  const settings = model({id: 'A', version: 2, personal_prompt: '', profile: 'alternate',
    model: {provider_id: 'old', base_url: 'https://old.invalid/v1',
      api: 'openai-responses', credential_ref: 'env:OLD_TEST_KEY', network: false, name: 'old-model'}});
  assert.equal(settings.provider_id, 'alternate');
  assert.equal(settings.base_url, 'https://alternate.invalid/v1');
  assert.equal(settings.api, 'openai-chat-completions');
  assert.equal(settings.model, 'alternate-model');
  assert.equal(settings.credential_ref, 'env:ALTERNATE_TEST_KEY');
  assert.equal(settings.network, true);
  assert.throws(() => model({id: 'A', version: 3, profile: 'offline'}), {code: 'network_denied'});
  assert.throws(() => model({id: 'A', version: 3, profile: 'deleted'}), {code: 'provider_config'});
});

test('legacy {profile,prompt} record still resolves the profile model', () => {
  const settings = model({id: 'A', version: 1, profile: 'fixture', prompt: '旧提示词'});
  assert.equal(settings.provider_id, 'fixture');
  assert.equal(settings.api, 'openai-responses');
  assert.equal(settings.model, 'fixture-model');
  assert.equal(settings.credential_ref, 'env:HARNESS_TEST_MISSING_KEY');
});

test('only known members without a role fall back to the base profile', () => {
  assert.equal(model(undefined).model, 'fixture-model');
  assert.throws(() => model(undefined, []), {code: 'unknown_member'});
});

test('Pi context worker resolves the member model, instructions and usage without the old API', () => {
  const filename = path.join(directory, 'context.sqlite');
  fs.writeFileSync(path.join(workspace, 'CLAUDE.md'), 'fallback instructions');
  fs.writeFileSync(path.join(workspace, 'AGENTS.override.md'), 'preferred instructions');
  const store = new Store(filename);
  try {
    new Ledger(store, {participants: ['A']});
    store.put('agent-library:A:1', {id: 'A', version: 1, profile: 'alternate', prompt: 'personal instructions'});
    store.put('context-usage:A', 1024);
    store.put('conversation-permission', 'read-only');
  } finally { store.close(); }
  const db = fs.realpathSync(filename);
  const configuration = fs.realpathSync(configFile);
  const stat = fs.lstatSync(db, {bigint: true});
  const identity = `${stat.dev}:${stat.ino}`;
  const scope = JSON.stringify({session: 'default', root: db, identity, rootIdentity: identity});
  function run(command, agent, expectedError) {
    const result = spawnSync(process.execPath, [
      path.join(root, 'src/prototypes/team-runtime-host/context-worker.mjs'),
      db, db, configuration, 'default', agent, command, 'null', scope, configuration,
    ], {cwd: root, encoding: 'utf8', timeout: 5000});
    assert.ifError(result.error);
    assert.equal(result.status, expectedError ? 1 : 0, result.stdout || result.stderr);
    if (expectedError) {
      assert.equal(JSON.parse(result.stdout).error.code, expectedError);
      return;
    }
    return JSON.parse(result.stdout).result;
  }
  const context = run('context', 'A');
  assert(context.tools.includes('bash'));
  assert(!context.tools.includes('background_wait'));
  assert.equal(context.model.model, 'alternate-model');
  assert.doesNotMatch(context.system_prompt, /preferred instructions|personal instructions|fixture system/);
  assert(context.role_messages.every(message => message.role === 'user'));
  assert.match(JSON.stringify(context.role_messages), /preferred instructions/);
  assert.match(JSON.stringify(context.role_messages), /fixture system/);
  assert.doesNotMatch(JSON.stringify(context.messages), /fallback instructions/);
  assert.match(JSON.stringify(context.role_messages), /personal instructions/);
  assert.deepEqual(run('usage', '*'), {A: {window: 4096, tokens: 1024, percent: 25}});
  assert.deepEqual(run('compact', 'A'), {agent: 'A', status: 'not_needed'});
  const busy = new Store(db);
  try { new SqliteDispatch(busy).enqueue(0, 'A', {}); } finally { busy.close(); }
  run('compact', 'A', 'session_busy');
});

test.after(() => fs.rmSync(directory, {recursive: true, force: true}));
