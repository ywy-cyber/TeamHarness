import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {fileURLToPath} from 'node:url';
import {candidateProvider} from '../src/prototypes/team-runtime-host/provider-settings.mjs';

// P4 消费面：模型解析优先用 Agent 记录自带的 model，旧记录回退 profiles[profile]。
// 只导入候选消费者，不导入现役 Node 应用。

const root = fileURLToPath(new URL('../', import.meta.url));
const directory = fs.mkdtempSync(path.join(root, 'tmp/p4-consumption-'));
const workspace = path.join(directory, 'workspace');
fs.mkdirSync(workspace);
const configFile = path.join(directory, 'profiles.json');
const profile = {
  provider_id: 'fixture', base_url: 'https://example.invalid/v1', api: 'openai-chat-completions',
  model: 'fixture-model', credential_ref: 'env:HARNESS_TEST_MISSING_KEY', system_prompt: 'fixture system',
  workspace, network: true, tools: [], timeout_ms: 100, max_output: 100, retries: 0,
};
fs.writeFileSync(configFile, JSON.stringify({active: 'fixture', profiles: {fixture: profile}}));

const scope = role => ({agent: 'A', saved: false, activeProfile: 'fixture', role});
const model = (role) => candidateProvider(configFile, scope(role));

test('canonical Agent record supplies its own base model', () => {
  const settings = model({id: 'coder', version: 2, personal_prompt: '',
    model: {provider_id: 'other', base_url: 'https://other.invalid/v1',
      api: 'openai-chat-completions', credential_ref: 'env:OTHER_TEST_KEY', network: true, name: 'other-model'}});
  assert.equal(settings.provider_id, 'other');
  assert.equal(settings.base_url, 'https://other.invalid/v1');
  assert.equal(settings.model, 'other-model');
  assert.equal(settings.credential_ref, 'env:OTHER_TEST_KEY');
  assert.equal(settings.network, true);
  assert.throws(() => model({id: 'coder', version: 3, personal_prompt: 'x',
    model: {provider_id: 'other', base_url: 'https://other.invalid/v1',
      api: 'openai-chat-completions', credential_ref: 'env:OTHER_TEST_KEY', network: false}}),
  error => error.code === 'network_denied');
});

test('legacy {profile,prompt} record still resolves the profile model', () => {
  const settings = model({id: 'legacy', version: 1, profile: 'fixture', prompt: '旧提示词'});
  assert.equal(settings.provider_id, 'fixture');
  assert.equal(settings.model, 'fixture-model');
  assert.equal(settings.credential_ref, 'env:HARNESS_TEST_MISSING_KEY');
});

test('missing role keeps the base profile', () => {
  assert.equal(model(undefined).model, 'fixture-model');
});

test.after(() => fs.rmSync(directory, {recursive: true, force: true}));
