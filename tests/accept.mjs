import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {config, effectiveConfig} from '../src/infrastructure/config.mjs';
import {runAgent} from '../src/application/agent.mjs';
import {wireRequest, complete} from '../src/infrastructure/provider.mjs';

export const settingsFor = workspace => config({provider_id: 'fixture', base_url: 'https://example.invalid/v1',
  api: 'openai-chat-completions', model: 'fixture-model', credential_ref: 'env:HARNESS_TEST_MISSING_KEY',
  system_prompt: 'fixture system', workspace, network: false, tools: [], timeout_ms: 100, max_output: 100});
export const reply = (content = 'fixture ok') => async () => ({ok: true,
  json: async () => ({choices: [{message: {content}, finish_reason: 'stop'}]})});
export const callReply = (name, args, id = 'call-1') => ({ok: true, json: async () => ({
  choices: [{message: {tool_calls: [{id, type: 'function', function: {name, arguments: JSON.stringify(args)}}]}}]
})});

export const skipped = message => Object.assign(new Error(message), {skipped: true});

/** 夹具显式授予某档权限；生产环境不会把缺失权限自动补成旧权限。 */
export function seedPermission(store, mode = 'full-access') {
  if (store.get('conversation-permission') === undefined) store.put('conversation-permission', mode);
  return store;
}

/** 夹具：把成员建进 Agent 库（join 时同时加入默认会话；silent 时不写 agent_added 流）。 */
export function seedLibraryMembers(app, ids = ['A', 'B', 'C'], {join = true, silent = false} = {}) {
  const library = app.teamService?.agentLibrary;
  if (!library) return ids;
  // 夹具显式授权；生产环境不自动把缺失权限升级为旧权限。
  if (app.store.get('conversation-permission') === undefined) app.store.put('conversation-permission', 'full-access');
  const profiles = Object.keys(app.profiles ?? {});
  const profile = profiles.includes('record') ? 'record' : profiles[0];
  if (!profile) return [];
  for (const id of ids) {
    if (!library.has(id)) library.append({id, profile, prompt: `${id} fixture prompt`});
    if (!join || app.participants.includes(id)) continue;
    if (silent) {
      app.store.database.prepare(`INSERT INTO ledger_roster(team_id,agent,active,joined_at)
        VALUES (?,?,1,?) ON CONFLICT(team_id,agent) DO UPDATE SET active=1`)
        .run(app.ledger.teamId, id, Date.now());
    } else {
      app.ledger.addAgent(id);
    }
  }
  return ids;
}

export async function accept(stage, root) {
  const {recoveryTests, recoveryWorker} = await import('./recovery.mjs');
  if (stage === 'recovery-worker') return recoveryWorker(root);
  const {boundaryTests, boundaryWorker} = await import('./boundaries.mjs');
  if (stage === 'boundary-worker') return boundaryWorker(root);
  const directory = fs.mkdtempSync(path.join(root, 'tmp/accept-'));
  const checks = [];
  const test = async (name, run) => {
    let timer;
    try {
      await Promise.race([
        run(),
        new Promise((resolve, reject) => {
          timer = setTimeout(() => reject(new Error(`用例超时（120s）: ${name}`)), 120_000);
        }),
      ]);
      checks.push({name, passed: true});
    } catch (error) {
      if (error?.skipped) checks.push({name, passed: true, skipped: true, reason: String(error.message)});
      else checks.push({name, passed: false, error: error.stack});
    } finally { clearTimeout(timer); }
  };
  const settings = settingsFor(directory);
  const {maintenanceTests} = await import('./maintenance.mjs');
  await maintenanceTests(stage, test, directory, root);
  const {conversationTests} = await import('./conversations.mjs');
  await conversationTests(stage, test, settings, directory, root);
  const {traceTests} = await import('./trace.mjs');
  await traceTests(stage, test, settings, directory);
  const {cancelGenerationTests} = await import('./cancel-generation.mjs');
  await cancelGenerationTests(stage, test, settings, directory);
  const {commandIdempotencyTests} = await import('./command-idempotency.mjs');
  await commandIdempotencyTests(stage, test, settings, directory);
  const {dispatchRecoveryTests} = await import('./dispatch-recovery.mjs');
  await dispatchRecoveryTests(stage, test, settings, directory);
  const {sessionBroadcastTests} = await import('./session-broadcast.mjs');
  await sessionBroadcastTests(stage, test, settings, directory);
  const {userDecisionTests} = await import('./user-decisions.mjs');
  await userDecisionTests(stage, test, settings, directory, root);
  const {controlUiTests} = await import('./control-ui.mjs');
  await controlUiTests(stage, test, settings, directory, root);
  await recoveryTests(stage, test, settings, directory, root);
  const {protocolDiagnosticTests} = await import('./protocol-diagnostics.mjs');
  await protocolDiagnosticTests(stage, test, settings, directory, root);
  await boundaryTests(stage, test, settings, directory, root);
  const {entrypointTests} = await import('./entrypoints.mjs');
  await entrypointTests(stage, test, settings, directory, root);
  const {providerTests} = await import('./provider.mjs');
  await providerTests(stage, test, settings);
  const {executionTests} = await import('./execution.mjs');
  await executionTests(stage, test, settings, directory);
  const {coordinationTests} = await import('./coordination.mjs');
  await coordinationTests(stage, test, directory);
  const {routingTests} = await import('./routing.mjs');
  await routingTests(stage, test, settings, directory, root);
  const {integrationTests} = await import('./integration.mjs');
  await integrationTests(stage, test, settings, directory, root);
  const {staticTests} = await import('./static.mjs');
  await staticTests(stage, test, root);
  const {v2Tests} = await import('./v2.mjs');
  await v2Tests(stage, test, directory);
  if (stage === 'P1' || stage === 'all') {
    await test('P1 配置、协议、权限与脱敏', async () => {
      assert.equal(effectiveConfig(settings).credential_ref, 'env:[REDACTED]');
      assert.throws(() => config({...settings, api: 'guess-compatible'}), /显式/);
      assert.throws(() => config(settings, {credential_ref: 'env:OTHER'}), /禁止/);
      assert.throws(() => config(settings, {}, {workspace: root}), /扩大/);
      assert.throws(() => config({...settings, retries: 5}), /重试/);
    });
    await test('P1 Pi1.7.0 正常回复、两会话隔离、system传输', async () => {
      let sent;
      const first = await runAgent(settings, 'secret session one', {transport: async (url, request) => {
        sent = JSON.parse(request.body);
        return reply()();
      }});
      const second = await runAgent(settings, 'session two', {transport: reply('two')});
      assert.equal(first.status, 'ended');
      assert.equal(second.status, 'ended');
      assert(sent.messages.some(message => message.role === 'system' && message.content.includes('fixture system')));
      assert(!JSON.stringify(second.messages).includes('secret session one'));
      assert(first.events.some(event => event.type === 'agent_end'));
    });
    await test('P1 禁网、无key、401、未知模型', async () => {
      await assert.rejects(complete(settings, {messages: []}), /禁止真实网络/);
      await assert.rejects(complete({...settings, network: true}, {messages: []}), /凭据/);
      for (const code of [401, 404]) {
        const result = await runAgent(settings, 'fail', {transport: async () => ({ok: false, status: code})});
        assert.equal(result.status, 'error');
        assert(result.error.includes(`http_${code}`));
      }
    });
    await test('P1 超时与实际取消', async () => {
      const waiting = async (url, {signal}) => new Promise((resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), {once: true});
      });
      const timer = setTimeout(() => {}, 500);
      try {
        const timed = await runAgent({...settings, timeout_ms: 15}, 'timeout', {transport: waiting});
        assert.equal(timed.status, 'error');
        assert(timed.error.includes('Timeout'));
        const controller = new AbortController();
        const result = runAgent(settings, 'cancel', {transport: waiting, signal: controller.signal});
        setTimeout(() => controller.abort(), 5);
        assert.equal((await result).status, 'cancelled');
      } finally { clearTimeout(timer); }
    });
  }
  const failed = checks.filter(check => !check.passed);
  if (failed.length || checks.length === 0) process.exitCode = 1;
  const skippedCount = checks.filter(check => check.skipped).length;
  const report = {stage, checks, passed: checks.length - failed.length, failed: failed.length,
    skipped: skippedCount,
    verification: '确定性注入传输；未请求真实端点，未启动服务', directory};
  fs.writeFileSync(path.join(directory, 'report.json'), JSON.stringify(report, null, 2));
  return report;
}
