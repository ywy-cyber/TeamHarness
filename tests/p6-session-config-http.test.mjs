// P6 自足验收：会话 config HTTP 端点、成员设置 writable/availability、agent-library canonical，
// 以及与 410 退役映射的共存。只驱动 Rust 候选（r5-sealed-api + team-runtime-host），
// 不导入现役 Node 应用、不拿它当 oracle；HTTP 用 127.0.0.1 随机端口自起自停。
//
// 用法：node --test tests/p6-session-config-http.test.mjs
// 构建目录由 P6_BUILD 指定（默认 tmp/p6-test-target）。

import assert from 'node:assert/strict';
import {spawn, spawnSync} from 'node:child_process';
import {once} from 'node:events';
import {mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync} from 'node:fs';
import {createServer} from 'node:net';
import {join} from 'node:path';
import {createInterface} from 'node:readline';
import {DatabaseSync} from 'node:sqlite';
import {fileURLToPath} from 'node:url';
import test from 'node:test';

const root = realpathSync(fileURLToPath(new URL('../', import.meta.url)));
const build = join(root, process.env.P6_BUILD ?? 'tmp/p6-test-target');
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
    put.run('conversation-permission', JSON.stringify('workspace-write'));
    put.run('conversation-config:default', JSON.stringify({
      agents: ['A'], workspace_prompt: {A: 'SCOPE.md'},
    }));
    for (const id of ['A', 'B', 'C']) {
      put.run(`agent-library:${id}:1`, JSON.stringify({id, version: 1, profile: 'local', personal_prompt: ''}));
    }
    put.run('agent-library:p6-agent:1', JSON.stringify({
      id: 'p6-agent', version: 1, personal_prompt: 'P6_PERSONAL_PROMPT',
      model: {provider_id: 'loopback', base_url: 'https://127.0.0.1:1/v1', api: 'openai-chat-completions',
        credential_ref: 'env:P6_TEST_KEY', network: true, name: 'p6-local'},
      profile: 'local',
    }));
    const member = db.prepare('INSERT INTO ledger_roster(team_id,agent,active,joined_at) VALUES (?,?,?,?)');
    for (const agent of ['A', 'B']) member.run('default', agent, 1, Date.now());
    db.exec('PRAGMA journal_mode=DELETE');
  } finally { db.close(); }
}

function providerConfig(workspace) {
  return {
    active: 'local',
    agent_presets: {A: 'local', B: 'local', C: 'local'},
    providers: {loopback: {
      provider_id: 'loopback', base_url: 'https://127.0.0.1:1/v1', api: 'openai-chat-completions',
      credential_ref: 'env:P6_TEST_KEY', network: true,
    }},
    profiles: {local: {
      provider: 'loopback', model: 'p6-local', system_prompt: 'P6_PROFILE_SYSTEM',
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

async function request(address, path, method = 'GET', body) {
  const response = await fetch(`http://${address}${path}`, {method,
    headers: body === undefined ? undefined : {'Content-Type': 'application/json'},
    body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(10_000)});
  const text = await response.text();
  return {status: response.status, body: text ? JSON.parse(text) : null, text};
}

function snapshot(file) {
  const stat = statSync(file, {bigint: true});
  const db = new DatabaseSync(file);
  try {
    const {n, bytes} = db.prepare("SELECT count(*) n, coalesce(sum(length(key)+length(value)),0) bytes FROM records").get();
    const config = db.prepare("SELECT value FROM records WHERE key='conversation-config:default'").get()?.value ?? null;
    return {mtime: String(stat.mtimeNs), size: String(stat.size), n, bytes, config};
  } finally { db.close(); }
}

function sql(file, statement, ...values) {
  const db = new DatabaseSync(file);
  try {
    db.exec('PRAGMA busy_timeout=5000');
    const stmt = db.prepare(statement);
    return values.length ? stmt.run(...values) : stmt.run();
  } finally { db.close(); }
}

test('P6 config/settings/agent-library endpoints and 410 coexistence', {timeout: 180_000}, async context => {
  const work = mkdtempSync(join(root, 'tmp/p6-'));
  const workspace = join(work, 'workspace');
  mkdirSync(workspace);
  writeFileSync(join(workspace, 'SCOPE.md'), 'P6_SCOPE_ALPHA');
  writeFileSync(join(workspace, 'GUIDE.md'), 'P6_GUIDE_BETA');
  writeFileSync(join(workspace, 'AGENTS.md'), 'P6_LEGACY_AGENTS');
  const web = join(work, 'web');
  mkdirSync(web);
  writeFileSync(join(web, 'index.html'), '<title>p6</title>');
  const configFile = join(work, 'provider.json');
  writeFileSync(configFile, JSON.stringify(providerConfig(workspace)));
  const file = join(work, 'team.sqlite');
  seed(file);
  const port = await freePort();
  const service = await startService([binary('r5-sealed-api'), 'serve-operations', '--approve-write-root',
    file, configFile, web, String(port), binary('team-runtime-host'),
    binary('sqlite-manual-dispatch'), '--pi-node', realpathSync(process.execPath)],
  {...process.env, P6_TEST_KEY: 'synthetic-p6-key', TEAMHARNESS_FIXTURE_EXIT_ON_STDIN_EOF: '1'});
  context.after(async () => { try { await stopService(service); } finally { rmSync(work, {recursive: true, force: true}); } });
  assert.equal(service.address, `127.0.0.1:${port}`);
  const call = (path, method, body) => request(service.address, `/api/v2${path}`, method, body);

  // ① GET config：三块字段 + 生效文本；consistent 随 roster 漂移变化。
  const initial = await call('/conversations/default/config');
  assert.equal(initial.status, 200, initial.text);
  assert.deepEqual(initial.body.agents, ['A']);
  assert.deepEqual(initial.body.workspace_prompt, {A: 'SCOPE.md'});
  assert.equal(initial.body.consistent, true);
  assert.equal(initial.body.workspace_prompt_text.A, 'P6_SCOPE_ALPHA');
  assert.deepEqual(initial.body.workspace_prompt_errors, {});
  console.log('① GET config 200', JSON.stringify({agents: initial.body.agents,
    workspace_prompt: initial.body.workspace_prompt, consistent: initial.body.consistent,
    text: initial.body.workspace_prompt_text}));

  // 读不到文本必须给显式错误码，不能给空串。
  sql(file, "UPDATE records SET value=? WHERE key='conversation-config:default'",
    JSON.stringify({agents: ['A'], workspace_prompt: {A: 'MISSING.md'}}));
  const missing = await call('/conversations/default/config');
  assert.equal(missing.status, 200, missing.text);
  assert.equal(missing.body.workspace_prompt_text.A, undefined);
  assert.equal(missing.body.workspace_prompt_errors.A.error, 'instructions');
  assert.notEqual(missing.body.workspace_prompt_errors.A.message, '');
  console.log('① 缺文件 -> workspace_prompt_errors.A =',
    JSON.stringify(missing.body.workspace_prompt_errors.A));
  sql(file, "UPDATE records SET value=? WHERE key='conversation-config:default'",
    JSON.stringify({agents: ['A'], workspace_prompt: {A: 'SCOPE.md'}}));

  // ① consistent=false：roster 被外部加回 B。
  sql(file, "UPDATE ledger_roster SET active=1 WHERE team_id='default' AND agent='B'");
  const drifted = await call('/conversations/default/config');
  assert.equal(drifted.body.consistent, false);
  assert.deepEqual(drifted.body.roster, ['A', 'B']);
  console.log('① roster 漂移 -> consistent =', drifted.body.consistent, 'roster =', JSON.stringify(drifted.body.roster));

  // ③ 成员在 roster 但不在 config -> writable=false + 原因（同一漂移状态）。
  const bSettings = await call('/conversations/default/agents/B/settings');
  assert.equal(bSettings.status, 200, bSettings.text);
  assert.equal(bSettings.body.writable, false);
  assert.equal(bSettings.body.writable_reason, 'not_in_config');
  assert.equal(typeof bSettings.body.writable_message, 'string');
  console.log('③ B 不在 config -> writable =', bSettings.body.writable,
    bSettings.body.writable_reason, '|', bSettings.body.writable_message);
  sql(file, "UPDATE ledger_roster SET active=0 WHERE team_id='default' AND agent='B'");

  // ③ 可写情形：成员在 config、服务可写、profile 已配置。
  const aSettings = await call('/conversations/default/agents/A/settings');
  assert.equal(aSettings.status, 200, aSettings.text);
  assert.equal(aSettings.body.writable, true);
  assert.equal(aSettings.body.writable_reason, null);
  assert.equal(aSettings.body.availability, 'configured');
  assert.equal(aSettings.body.permission_mode, 'workspace-write');
  assert.ok(Array.isArray(aSettings.body.available_tools));
  assert.ok(Array.isArray(aSettings.body.active_tools) && aSettings.body.active_tools.includes('read'));
  assert.ok(Array.isArray(aSettings.body.granted_tools) && aSettings.body.granted_tools.includes('write'));
  assert.deepEqual(aSettings.body.active_tools, aSettings.body.tools);
  console.log('③ A settings writable =', aSettings.body.writable, 'availability =', aSettings.body.availability,
    'active_tools =', JSON.stringify(aSettings.body.active_tools), 'granted_tools =',
    JSON.stringify(aSettings.body.granted_tools));

  // ③ 只读档限制工具执行，不限制用户修改成员设置。
  const restricted = await call('/conversations/default/permission', 'PATCH', {mode: 'read-only'});
  assert.equal(restricted.status, 200, restricted.text);
  const readonlySettings = await call('/conversations/default/agents/A/settings');
  assert.equal(readonlySettings.body.writable, true);
  assert.equal(readonlySettings.body.permission_mode, 'read-only');
  const readonlyPatch = await call('/conversations/default/agents/A/settings', 'PATCH', {tools: ['read']});
  assert.equal(readonlyPatch.status, 200, readonlyPatch.text);
  assert.deepEqual((await call('/conversations/default/agents/A/settings')).body.active_tools, ['read']);
  const resetTools = await call('/conversations/default/agents/A/settings', 'PATCH', {tools: null});
  assert.equal(resetTools.status, 200, resetTools.text);
  const restored = await call('/conversations/default/permission', 'PATCH', {mode: 'workspace-write'});
  assert.equal(restored.status, 200, restored.text);
  assert.equal((await call('/conversations/default/agents/A/settings')).body.writable, true);

  // ② PATCH config：合法文件名生效且幂等；越界/未知字段/成员不一致被拒且零副作用。
  const patched = await call('/conversations/default/config', 'PATCH', {workspace_prompt: {A: 'GUIDE.md'}});
  assert.equal(patched.status, 200, patched.text);
  assert.equal(patched.body.changed, true);
  assert.equal(patched.body.workspace_prompt.A, 'GUIDE.md');
  assert.equal(patched.body.workspace_prompt_text.A, 'P6_GUIDE_BETA');
  const repeated = await call('/conversations/default/config', 'PATCH', {workspace_prompt: {A: 'GUIDE.md'}});
  assert.equal(repeated.body.changed, false);
  console.log('② 合法 PATCH -> changed =', patched.body.changed, '/', repeated.body.changed,
    'text =', patched.body.workspace_prompt_text.A);

  const rejectedCases = [
    [{workspace_prompt: {A: '../escape.md'}}, '越界文件名'],
    [{workspace_prompt: {A: 'dir/GUIDE.md'}}, '路径分隔符'],
    [{workspace_prompt: {A: 'GUIDE.md'}, extra: true}, '未知字段'],
    [{agents: ['B'], workspace_prompt: {A: 'GUIDE.md'}}, '成员不一致'],
    [{workspace_prompt: {B: 'GUIDE.md'}}, '非成员文件声明'],
  ];
  for (const [payload, label] of rejectedCases) {
    const before = snapshot(file);
    const result = await call('/conversations/default/config', 'PATCH', payload);
    const after = snapshot(file);
    assert.equal(result.status, 400, `${label}: ${result.text}`);
    assert.equal(result.body.error, 'config', `${label}: ${result.text}`);
    assert.deepEqual(after, before, `${label}: 拒绝必须零副作用`);
    console.log('②', label, '->', result.status, result.body.error, '| 库行数/mtime 不变',
      `${before.n}/${before.mtime}`);
  }

  // ① 可选迁移：fallback 固化。
  sql(file, "DELETE FROM records WHERE key='conversation-config:default'");
  const fallback = await call('/conversations/default/config');
  assert.equal(fallback.body.source, 'fallback');
  assert.equal(fallback.body.workspace_prompt_text.A, 'P6_LEGACY_AGENTS');
  const migrated = await call('/conversations/default/config/migrate', 'POST', {});
  assert.equal(migrated.status, 200, migrated.text);
  assert.equal(migrated.body.changed, true);
  assert.equal(migrated.body.source, 'explicit');
  assert.equal(migrated.body.workspace_prompt.A, 'AGENTS.md');
  assert.equal(migrated.body.workspace_prompt_text.A, 'P6_LEGACY_AGENTS');
  console.log('① migrate fallback -> changed =', migrated.body.changed, 'workspace_prompt =',
    JSON.stringify(migrated.body.workspace_prompt));

  // ⑤ agent-library canonical 含 personal_prompt / model。
  const library = await call('/agent-library?schema=canonical');
  assert.equal(library.status, 200, library.text);
  const record = library.body.versions.find(version => version.id === 'p6-agent');
  assert(record, library.text);
  assert.equal(record.personal_prompt, 'P6_PERSONAL_PROMPT');
  assert.equal(record.model.name, 'p6-local');
  assert.equal(record.model.credential_ref, 'env:P6_TEST_KEY');
  console.log('⑤ agent-library canonical ->', JSON.stringify({id: record.id, version: record.version,
    personal_prompt: record.personal_prompt, model: record.model}));

  // ④ 新端点 200 与退役路径 410 并存。
  for (const [path, expected, replacement] of [
    ['/api/tasks', 410, '/api/v2/state'],
    ['/api/sessions', 410, '/api/v2/conversations'],
    ['/api/v2/conversations/default/messages', 410, '/api/v2/state'],
  ]) {
    const retired = await request(service.address, path);
    assert.equal(retired.status, expected, path);
    assert.equal(retired.body.error, 'retired');
    assert.equal(retired.body.replacement, replacement);
  }
  const live = await request(service.address, '/api/v2/conversations/default/config');
  assert.equal(live.status, 200);
  console.log('④ retired 410 (/api/tasks, /api/sessions, …/messages) 与新 GET config 200 并存');
});
