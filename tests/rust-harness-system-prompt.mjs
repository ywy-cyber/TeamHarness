import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {runAgent} from '../src/application/agent.mjs';
import {HarnessError} from '../src/infrastructure/config.mjs';
import {candidateProvider} from '../src/prototypes/team-runtime-host/provider-settings.mjs';
import {
  AGENT_SECTION_HEADER,
  DEFAULT_HARNESS_SYSTEM_PROMPT,
  HARNESS_SECTION_HEADER,
  readHarnessSystemPrompt,
} from '../src/prototypes/team-runtime-host/harness-system-prompt.mjs';

// 隔离验证：只用 tmp/ 下的临时配置与工作区，不读正式库、不起服务、不发真实网络请求。
const root = fileURLToPath(new URL('../', import.meta.url));
const directory = fs.mkdtempSync(path.join(root, 'tmp/rust-harness-prompt-'));
const workspace = path.join(directory, 'workspace');
fs.mkdirSync(workspace);
let counter = 0;

const profile = systemPrompt => ({
  provider_id: 'fixture',
  base_url: 'https://example.invalid/v1',
  api: 'openai-chat-completions',
  model: 'fixture-model',
  credential_ref: 'env:HARNESS_TEST_MISSING_KEY',
  system_prompt: systemPrompt,
  workspace,
  network: true,
  tools: [],
  timeout_ms: 1000,
  max_output: 100,
});

function configFile(document) {
  const file = path.join(directory, `profiles-${++counter}.json`);
  fs.writeFileSync(file, JSON.stringify(document, null, 2));
  return file;
}

const scope = {agent: 'A', saved: false, activeProfile: 'p'};
const overrideRejected = error => {
  assert(error instanceof HarnessError, `expected HarnessError, got ${error}`);
  assert.equal(error.code, 'permission');
  assert.match(error.message, /不得覆盖 harness_system_prompt/);
  return true;
};

const checks = [];
async function check(name, run) {
  await run();
  checks.push(name);
  process.stdout.write(`PASS ${name}\n`);
}

try {
  await check('默认 harness 约定打底且与个人提示词分段', () => {
    const settings = candidateProvider(configFile({active: 'p',
      profiles: {p: profile('PERSONAL-MARKER 个人提示词')}}), scope);
    assert(settings.system_prompt.startsWith(`${HARNESS_SECTION_HEADER}\n`));
    assert(settings.system_prompt.includes(DEFAULT_HARNESS_SYSTEM_PROMPT));
    assert(settings.system_prompt.endsWith(`${AGENT_SECTION_HEADER}\nPERSONAL-MARKER 个人提示词`));
    assert(settings.system_prompt.includes('你在一支对等的Agent队伍中工作'));
  });

  await check('顶层 harness_system_prompt 对象生效并取代默认文本', () => {
    const settings = candidateProvider(configFile({active: 'p',
      harness_system_prompt: {version: 2, source: 'harness', prompt: 'HARNESS-MARKER 自定义 harness 约定'},
      profiles: {p: profile('PERSONAL-MARKER')}}), scope);
    assert(settings.system_prompt.includes('HARNESS-MARKER 自定义 harness 约定'));
    assert(!settings.system_prompt.includes(DEFAULT_HARNESS_SYSTEM_PROMPT));
    assert(settings.system_prompt.includes('PERSONAL-MARKER'));
  });

  await check('项目配置 profile 覆盖 harness_system_prompt 被显式拒绝', () => {
    const file = configFile({active: 'p',
      profiles: {p: {...profile('PERSONAL-MARKER'), harness_system_prompt: '项目想改 harness'}}});
    assert.throws(() => candidateProvider(file, scope), overrideRejected);
  });

  await check('项目层对象（projectLayer）覆盖 harness_system_prompt 被显式拒绝', () => {
    assert.throws(() => readHarnessSystemPrompt({profiles: {p: {}}},
      {projectLayer: {harness_system_prompt: '项目想改 harness'}}), overrideRejected);
  });

  await check('真实 provider 请求的 system 首条消息含 harness 且原系统内容不丢', async () => {
    const settings = candidateProvider(configFile({active: 'p',
      harness_system_prompt: {prompt: 'HARNESS-WIRE-MARKER 线上 harness 约定'},
      profiles: {p: profile('PERSONAL-WIRE-MARKER 个人约定')}}), scope);
    let sent;
    const result = await runAgent(settings, 'dispatch prompt', {transport: async (_url, request) => {
      sent = JSON.parse(request.body);
      return {ok: true, json: async () => ({choices: [{message: {content: 'fixture ok'}, finish_reason: 'stop'}]})};
    }});
    assert.equal(result.status, 'ended', result.error);
    assert.equal(sent.messages[0].role, 'system');
    assert.equal(sent.messages.filter(message => message.role === 'system').length, 1);
    assert(sent.messages[0].content.includes('HARNESS-WIRE-MARKER 线上 harness 约定'));
    assert(sent.messages[0].content.includes('PERSONAL-WIRE-MARKER 个人约定'));
    assert(sent.messages[0].content.indexOf('HARNESS-WIRE-MARKER') <
      sent.messages[0].content.indexOf('PERSONAL-WIRE-MARKER'));
  });
} finally {
  fs.rmSync(directory, {recursive: true, force: true});
}

process.stdout.write(`\n${checks.length} checks passed；隔离目录 ${directory} 已清理；未请求真实端点，未启动服务\n`);
