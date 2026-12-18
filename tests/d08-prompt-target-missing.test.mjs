// D-08 回归：`GET …/agents/:agent/workspace-prompt` 与 `…/workspace-prompt/versions/1`
// 在"会话未声明 workspace 提示词目标"时必须返回 400 + 顶层 error:"prompt_target_missing"，
// 不能落成存储类错误码 `sealed_store`（宿主 control 的 `prompt_target_missing:` 前缀
// 曾被 r5-sealed-api 的 host_failure 兜底包成 storage）。已声明会话仍 200。
//
// 自足：只驱动 Rust 候选（r5-sealed-api + team-runtime-host + sqlite-manual-dispatch），
// 不导入现役 Node 应用；HTTP 用 127.0.0.1 随机端口自起自停。
//
// 用法：node --test tests/d08-prompt-target-missing.test.mjs
// 构建目录由 D08_BUILD 指定（默认 tmp/d08-target）。

import assert from 'node:assert/strict';
import {spawn, spawnSync} from 'node:child_process';
import {once} from 'node:events';
import {mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync} from 'node:fs';
import {createServer} from 'node:net';
import {join} from 'node:path';
import {createInterface} from 'node:readline';
import {DatabaseSync} from 'node:sqlite';
import {fileURLToPath} from 'node:url';
import test from 'node:test';

const root = realpathSync(fileURLToPath(new URL('../', import.meta.url)));
const build = join(root, process.env.D08_BUILD ?? 'tmp/d08-target');
const cargo = process.env.CARGO ?? join(process.env.HOME, '.cargo/bin/cargo');
for (const crate of ['r5-sealed-api', 'team-runtime-host', 'sqlite-manual-dispatch']) {
  const result = spawnSync(cargo, ['build', '--offline', '--locked', '--target-dir', build,
    '--manifest-path', join(root, `src/prototypes/${crate}/Cargo.toml`)], {cwd: root, encoding: 'utf8',
    timeout: 180_000});
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
}
const binary = name => join(build, 'debug', `teamharness-${name}`);

async function freePort() {
  const server = createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const {port} = server.address();
  await new Promise(done => server.close(done));
  return port;
}

function seed(file) {
  const db = new DatabaseSync(file);
  db.exec('PRAGMA busy_timeout=5000');
  try {
    db.exec(`PRAGMA journal_mode=DELETE;
      CREATE TABLE records (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE ledger_roster (team_id TEXT NOT NULL, agent TEXT NOT NULL, active INTEGER NOT NULL DEFAULT 1,
        joined_at INTEGER NOT NULL, PRIMARY KEY(team_id,agent));
      CREATE TABLE ledger_agent_state (team_id TEXT NOT NULL, agent TEXT NOT NULL,
        chat_cursor INTEGER NOT NULL DEFAULT 0, inbox_cursor INTEGER NOT NULL DEFAULT 0,
        state TEXT NOT NULL DEFAULT 'idle', updated_at INTEGER NOT NULL, PRIMARY KEY(team_id,agent));
      CREATE TABLE ledger_agent_wait (team_id TEXT NOT NULL, agent TEXT NOT NULL, kind TEXT NOT NULL,
        ref_id TEXT NOT NULL, deadline INTEGER NOT NULL, PRIMARY KEY(team_id,agent));
      CREATE TABLE ledger_counter (name TEXT PRIMARY KEY, value INTEGER NOT NULL);
      CREATE TABLE ledger_message (seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL, team_id TEXT NOT NULL,
        kind TEXT, source TEXT, targets TEXT, points TEXT, body TEXT, task_id TEXT, event_id TEXT,
        reply_to TEXT, external_id TEXT, created_at INTEGER);
      CREATE TABLE stream (seq INTEGER PRIMARY KEY AUTOINCREMENT, team_id TEXT NOT NULL, kind TEXT NOT NULL,
        ref_id TEXT, task_id TEXT, event_id TEXT, source TEXT, summary TEXT NOT NULL,
        index_text TEXT NOT NULL, payload TEXT NOT NULL, at INTEGER NOT NULL);
      CREATE VIRTUAL TABLE ledger_search USING fts5(index_text, kind UNINDEXED, ref_id UNINDEXED,
        task_id UNINDEXED, event_id UNINDEXED, tokenize='trigram');
      CREATE TABLE team_dispatch (id INTEGER PRIMARY KEY AUTOINCREMENT, generation INTEGER NOT NULL,
        agent TEXT NOT NULL, claimant_pid INTEGER, status TEXT NOT NULL, context TEXT, session_id TEXT);`);
    const put = db.prepare('INSERT INTO records(key,value) VALUES (?,?)');
    for (const marker of ['rust-r4-candidate', 'rust-manual-dispatch', 'r5-runtime-writer']) {
      put.run(`fixture:${marker}`, 'true');
    }
    put.run('fixture:rust-r4-recovery-team', JSON.stringify('default'));
    put.run('control:run-generation', '7');
    put.run('active-profile', JSON.stringify('local'));
    // 已声明：A 的 workspace 提示词文件就是 SCOPE.md。
    put.run('conversation-config:default', JSON.stringify({
      agents: ['A'], workspace_prompt: {A: 'SCOPE.md'},
    }));
    put.run('agent-library:A:1', JSON.stringify({id: 'A', version: 1, profile: 'local', personal_prompt: ''}));
    put.run('agent-library:d08-agent:1', JSON.stringify({
      id: 'd08-agent', version: 1, personal_prompt: 'D08_PERSONAL_PROMPT',
      model: {provider_id: 'loopback', base_url: 'https://127.0.0.1:1/v1', api: 'openai-chat-completions',
        credential_ref: 'env:D08_TEST_KEY', network: true, name: 'd08-local'},
      profile: 'local',
    }));
    const member = db.prepare('INSERT INTO ledger_roster(team_id,agent,active,joined_at) VALUES (?,?,?,?)');
    for (const agent of ['A']) member.run('default', agent, 1, Date.now());
  } finally { db.close(); }
}

function providerConfig(workspace) {
  return {
    active: 'local',
    agent_presets: {A: 'local'},
    providers: {loopback: {
      provider_id: 'loopback', base_url: 'https://127.0.0.1:1/v1', api: 'openai-chat-completions',
      credential_ref: 'env:D08_TEST_KEY', network: true,
    }},
    profiles: {local: {
      provider: 'loopback', model: 'd08-local', system_prompt: 'D08_PROFILE_SYSTEM',
      workspace, tools: ['read', 'team_task', 'write', 'edit'],
      timeout_ms: 5000, max_output: 256, max_turns: 8,
    }},
  };
}

async function startService(args, env) {
  const child = spawn(args[0], args.slice(1), {cwd: root, env, stdio: ['pipe', 'pipe', 'pipe']});
  let stderr = '';
  child.stderr.on('data', chunk => { stderr += chunk; });
  const exit = once(child, 'close');
  const lines = createInterface({input: child.stdout});
  const ready = await Promise.race([once(lines, 'line'), exit.then(() => null)]);
  assert(ready, stderr);
  return {child, exit, address: JSON.parse(ready[0]).address, stderr: () => stderr};
}

async function stopService(service) {
  service.child.stdin.end();
  const guard = setTimeout(() => service.child.kill(), 3000);
  try { assert.equal((await service.exit)[0], 0, service.stderr()); } finally { clearTimeout(guard); }
}

async function request(address, path, method = 'GET') {
  const response = await fetch(`http://${address}${path}`, {method,
    signal: AbortSignal.timeout(15_000)});
  const text = await response.text();
  return {status: response.status, body: text ? JSON.parse(text) : null, text};
}

function sql(file, statement, ...values) {
  const db = new DatabaseSync(file);
  try {
    db.exec('PRAGMA busy_timeout=5000');
    const stmt = db.prepare(statement);
    return values.length ? stmt.run(...values) : stmt.run();
  } finally { db.close(); }
}

test('D-08 workspace-prompt 目标未声明 → 400 prompt_target_missing', {timeout: 240_000}, async context => {
  const work = mkdtempSync(join(root, 'tmp/d08-'));
  const workspace = join(work, 'workspace');
  mkdirSync(workspace);
  writeFileSync(join(workspace, 'SCOPE.md'), 'D08_SCOPE_ALPHA');
  const web = join(work, 'web');
  mkdirSync(web);
  writeFileSync(join(web, 'index.html'), '<title>d08</title>');
  const configFile = join(work, 'provider.json');
  writeFileSync(configFile, JSON.stringify(providerConfig(workspace)));
  const file = join(work, 'team.sqlite');
  seed(file);
  const port = await freePort();
  const service = await startService([binary('r5-sealed-api'), 'serve-operations', '--approve-write-root',
    file, configFile, web, String(port), binary('team-runtime-host'),
    binary('sqlite-manual-dispatch'), '--pi-node', realpathSync(process.execPath)],
  {...process.env, D08_TEST_KEY: 'synthetic-d08-key', TEAMHARNESS_FIXTURE_EXIT_ON_STDIN_EOF: '1'});
  context.after(async () => { try { await stopService(service); } finally { rmSync(work, {recursive: true, force: true}); } });
  assert.equal(service.address, `127.0.0.1:${port}`);
  const call = path => request(service.address, `/api/v2${path}`);
  const versionsPath = '/conversations/default/agents/A/workspace-prompt';
  const singlePath = version => `${versionsPath}/versions/${version}`;

  // ① 已声明：两个读入口都 200（先造一条 v1 版本行，versions/1 才有正文可读）。
  const declared = await call(versionsPath);
  assert.equal(declared.status, 200, declared.text);
  assert.equal(declared.body.filename, 'SCOPE.md');
  assert.deepEqual(declared.body.versions, []);
  sql(file, `INSERT INTO workspace_prompt_version(version,session,agent,filename,content,kind,reason,ts)
    VALUES (1,'default','A','SCOPE.md','D08_V1_BODY','update','d08 seed',1)`);
  const declaredVersion = await call(singlePath(1));
  assert.equal(declaredVersion.status, 200, declaredVersion.text);
  assert.equal(declaredVersion.body.content, 'D08_V1_BODY');
  console.log('① 已声明 ->', versionsPath, declared.status, '| versions/1', declaredVersion.status);

  // ② 声明被撤回（config 仍在、A 仍在成员表，但没有 workspace_prompt[A]）：两个入口都 400 + 新码。
  sql(file, "UPDATE records SET value=? WHERE key='conversation-config:default'",
    JSON.stringify({agents: ['A'], workspace_prompt: {}}));
  for (const path of [versionsPath, singlePath(1)]) {
    const undeclared = await call(path);
    assert.equal(undeclared.status, 400, undeclared.text);
    assert.equal(undeclared.body.error, 'prompt_target_missing', undeclared.text);
    assert.notEqual(undeclared.body.error, 'sealed_store');
    assert.ok(undeclared.body.message.length > 0, undeclared.text);
    assert.match(undeclared.body.message, /工作区提示词|workspace/);
    console.log(`② 未声明 -> GET ${path} ${undeclared.status} ${undeclared.body.error} | ${undeclared.body.message}`);
  }

  // ③ 会话整体没有显式配置（另一条 TARGET_MISSING 分支）：仍是同一码，不回落 sealed_store。
  sql(file, "DELETE FROM records WHERE key='conversation-config:default'");
  for (const path of [versionsPath, singlePath(1)]) {
    const missing = await call(path);
    assert.equal(missing.status, 400, missing.text);
    assert.equal(missing.body.error, 'prompt_target_missing', missing.text);
    console.log(`③ 无显式配置 -> GET ${path} ${missing.status} ${missing.body.error} | ${missing.body.message}`);
  }

  // ④ 恢复声明后仍 200：错误码只跟着"声明状态"变，不是把读入口整体改坏。
  sql(file, `INSERT INTO records(key,value) VALUES('conversation-config:default',?)
    ON CONFLICT(key) DO UPDATE SET value=excluded.value`,
  JSON.stringify({agents: ['A'], workspace_prompt: {A: 'SCOPE.md'}}));
  const restored = await call(versionsPath);
  assert.equal(restored.status, 200, restored.text);
  const restoredVersion = await call(singlePath(1));
  assert.equal(restoredVersion.status, 200, restoredVersion.text);
  assert.equal(restoredVersion.body.content, 'D08_V1_BODY');
  console.log('④ 恢复声明 ->', restored.status, '/', restoredVersion.status);
});
