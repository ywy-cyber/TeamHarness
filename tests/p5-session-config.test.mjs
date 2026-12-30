// P5 自足验收：只驱动 Rust 候选宿主 + 真实 Pi worker + 本地回环 HTTPS 假 provider。
// 断言点是**真实出站请求**（wire），不导入现役 Node 应用，不拿它当 oracle。
//
// 用法：node --test tests/p5-session-config.test.mjs
// 构建目录由 P5_BUILD 指定（默认 tmp/p5-target），跑完由调用方清理。

import assert from 'node:assert/strict';
import {spawn, spawnSync} from 'node:child_process';
import {once} from 'node:events';
import {
  lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs';
import {createServer} from 'node:https';
import {join, resolve} from 'node:path';
import {createInterface} from 'node:readline';
import {DatabaseSync} from 'node:sqlite';
import {setTimeout as sleep} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';
import test from 'node:test';
import {DEFAULT_HARNESS_SYSTEM_PROMPT} from '../src/domain/harness-prompt.mjs';
import {composePromptPrefixes, personalPromptMessage, workspacePromptMessage} from
  '../src/prototypes/team-runtime-host/prompt-prefixes.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const build = resolve(root, process.env.P5_BUILD ?? 'tmp/p5-target');
const binary = crate => join(build, 'debug', `teamharness-${crate}`);
for (const crate of ['team-runtime-host', 'sqlite-manual-dispatch']) {
  const result = spawnSync(process.env.CARGO ?? join(process.env.HOME, '.cargo/bin/cargo'),
    ['build', '--offline', '--locked', '--target-dir', build, '--manifest-path', `src/prototypes/${crate}/Cargo.toml`],
    {cwd: root, encoding: 'utf8', timeout: 180_000});
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
}

const textContent = message => typeof message?.content === 'string' ? message.content
  : Array.isArray(message?.content) ? message.content.map(part => part?.text ?? '').join('') : '';
const STOP = {name: 'stop_working', args: {reason: 'synthetic'}};

function seed(file, {roster, config, team = 'fixture'}) {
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
    put.run('fixture:rust-r4-recovery-team', JSON.stringify('fixture'));
    put.run('control:run-generation', '7');
    put.run('active-profile', JSON.stringify('local'));
    if (config !== undefined) put.run('conversation-config:default', JSON.stringify(config));
    // 会话层不再读取 `agent-role`：成员 A 的个人提示词/模型取 Agent 库里 A 的最新版本。
    put.run('agent-library:A:1', JSON.stringify({
      id: 'A', version: 1, personal_prompt: 'P5_PERSONAL_PROMPT',
      model: {provider_id: 'loopback', base_url: `https://127.0.0.1:${port}/v1`, api: 'openai-chat-completions',
        credential_ref: 'env:P5_TEST_KEY', network: true, name: 'p5-local'},
      profile: 'local',
    }));
    for (const id of ['B', 'C']) {
      put.run(`agent-library:${id}:1`, JSON.stringify({id, version: 1, profile: 'local', personal_prompt: ''}));
    }
    const member = db.prepare('INSERT INTO ledger_roster(team_id,agent,active,joined_at) VALUES (?,?,?,?)');
    for (const agent of roster) member.run(team, agent, 1, Date.now());
    db.exec('PRAGMA journal_mode=DELETE');
  } finally { db.close(); }
}

function configure(file, workspace, {tools = ['read'], maxContextChars = 60000} = {}) {
  writeFileSync(file, JSON.stringify({active: 'local', agent_presets: {A: 'local', B: 'local', C: 'local'},
    providers: {loopback: {
      provider_id: 'loopback', base_url: `https://127.0.0.1:${port}/v1`, api: 'openai-chat-completions',
      credential_ref: 'env:P5_TEST_KEY', network: true,
    }},
    profiles: {local: {
      provider: 'loopback', model: 'p5-local', system_prompt: 'P5_PROFILE_SYSTEM',
      workspace, tools, timeout_ms: 5000, max_output: 256, max_turns: 8,
      max_context_chars: maxContextChars,
    }}}));
}

let port;
test('session config drives per-request workspace/personal user prefixes', {timeout: 180_000}, async context => {
  const work = mkdtempSync(join(root, 'tmp/p5-'));
  const workspace = join(work, 'workspace');
  mkdirSync(workspace);
  writeFileSync(join(workspace, 'SCOPE.md'), 'P5_SCOPE_ALPHA');
  writeFileSync(join(workspace, 'GUIDE.md'), 'P5_GUIDE_BETA');
  writeFileSync(join(workspace, 'AGENTS.md'), 'P5_LEGACY_AGENTS');
  writeFileSync(join(workspace, 'fixture.txt'), 'P5_READ_OK');
  writeFileSync(join(workspace, 'BIG.md'), 'B'.repeat(5_000));
  const identity = (() => { const stat = lstatSync(workspace, {bigint: true}); return `${stat.dev}:${stat.ino}`; })();

  const key = join(work, 'key.pem');
  const cert = join(work, 'cert.pem');
  const generated = spawnSync('openssl', ['req', '-x509', '-nodes', '-newkey', 'rsa:2048', '-days', '1',
    '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1', '-keyout', key, '-out', cert]);
  assert.ifError(generated.error);
  assert.equal(generated.status, 0, generated.stderr?.toString());

  const bodies = [];
  const failures = [];
  const server = createServer({key: readFileSync(key), cert: readFileSync(cert)}, async (request, response) => {
    try {
      assert.equal(request.method, 'POST');
      assert.equal(request.url, '/v1/chat/completions');
      let payload = '';
      for await (const chunk of request) payload += chunk;
      const body = JSON.parse(payload);
      bodies.push(body);
      const latest = body.messages.findLastIndex(message => message.role === 'user' && textContent(message).includes('P5_MODE_'));
      const completed = body.messages.slice(latest).filter(message => message.role === 'assistant' &&
        Array.isArray(message.tool_calls) && message.tool_calls.length).length;
      const step = completed === 0 ? {name: 'read', args: {path: 'fixture.txt'}} : STOP;
      const call = {id: `p5-${bodies.length}`, type: 'function',
        function: {name: step.name, arguments: JSON.stringify(step.args)}};
      const frame = (delta, reason) => `data: ${JSON.stringify({choices: [
        {index: 0, delta, finish_reason: reason},
      ]})}\n\n`;
      response.writeHead(200, {'Content-Type': 'text/event-stream'});
      response.end(frame({tool_calls: [{index: 0, ...call}]}, null) + frame({}, 'tool_calls') + 'data: [DONE]\n\n');
    } catch (error) {
      failures.push(error.stack);
      response.destroy();
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  port = server.address().port;

  const file = join(work, 'team.manual-dispatch-fixture.sqlite');
  const configFile = join(work, 'provider.json');
  configure(configFile, workspace);
  // 启动前 roster 故意多一个 B：显式配置 [A] 是权威，宿主启动必须把 roster 修回 [A]。
  seed(file, {roster: ['A', 'B'], config: {agents: ['A'], workspace_prompt: {A: 'SCOPE.md'}}});
  writeFileSync(join(work, 'fixture-config.json'), JSON.stringify({active: 'local', profiles: {local: {}},
    agent_presets: {A: 'local', B: 'local', C: 'local'}}));

  const child = spawn(binary('team-runtime-host'),
    [file, binary('sqlite-manual-dispatch'), '--pi-node', process.execPath,
      '--workspace-root', workspace, '--workspace-root-identity', identity], {cwd: root,
      env: {...process.env, TEAMHARNESS_CANDIDATE_PROVIDER_CONFIG: configFile, NODE_EXTRA_CA_CERTS: cert,
        P5_TEST_KEY: 'synthetic-only'}, stdio: ['pipe', 'pipe', 'pipe']});
  let stderr = '';
  child.stderr.on('data', chunk => { stderr += chunk; });
  const closed = once(child, 'close');
  const frames = [];
  createInterface({input: child.stdout}).on('line', line => {
    try { frames.push(JSON.parse(line)); } catch { frames.push({event: 'unparsed', line}); }
  });
  context.after(async () => {
    child.stdin.end();
    const guard = setTimeout(() => child.kill(), 3000);
    server.closeAllConnections();
    try { await Promise.all([closed, new Promise(done => server.close(done))]); }
    finally {
      clearTimeout(guard);
      writeFileSync(join(root, 'tmp/p5/wire-evidence.json'),
        JSON.stringify({stderr, frames, requests: bodies.map(body => body.messages)}, null, 2));
      rmSync(work, {recursive: true, force: true});
    }
  });

  const waitFrame = async (predicate, timeout = 20_000) => {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
      const found = frames.find(predicate);
      if (found) return found;
      if (child.exitCode !== null) break;
      await sleep(20);
    }
    throw new Error(`frame timeout; stderr=${stderr}; frames=${JSON.stringify(frames.slice(-8))}`);
  };
  await waitFrame(frame => frame.event === 'ready');

  const db = new DatabaseSync(file);
  db.exec('PRAGMA busy_timeout=5000');
  const sql = (statement, ...values) => { const stmt = db.prepare(statement); return values.length ? stmt.run(...values) : stmt.run(); };
  const get = (statement, ...values) => db.prepare(statement).get(...values);
  context.after(() => db.close());

  // ② 真相源：显式配置 [A] 在启动时把 roster 修回 [A]。
  assert.equal(get("SELECT active FROM ledger_roster WHERE team_id='fixture' AND agent='A'").active, 1);
  assert.equal(get("SELECT active FROM ledger_roster WHERE team_id='fixture' AND agent='B'").active, 0);

  const control = async (op, payload = {}) => {
    const requestId = `ctl-${frames.length}-${op}`;
    child.stdin.write(`${JSON.stringify({request_id: requestId, op, ...payload})}\n`);
    return waitFrame(frame => frame.event === 'control_result' && frame.request_id === requestId);
  };
  const clean = () => sql("UPDATE team_dispatch SET status='finished' WHERE status IN ('pending','claimed','needs_check')");
  const run = async mode => {
    const requestId = `run-${mode}`;
    child.stdin.write(`${JSON.stringify({request_id: requestId, op: 'manual_run',
      body: {agent: 'A', prompt: `P5_MODE_${mode}`}})}\n`);
    const result = await waitFrame(frame => frame.event === 'control_result' && frame.request_id === requestId);
    if (!result.ok) throw new Error(`${mode} control rejected: ${result.error}; stderr=${stderr}`);
    if (result.result.status === 'busy') throw new Error(`${mode} busy`);
    const id = result.result.dispatch;
    const done = await waitFrame(frame => ['finished', 'needs_check', 'interrupted'].includes(frame.event) &&
      (frame.id === undefined || frame.id === id));
    const outcome = frames.findLast(frame => frame.event === 'pi_outcome' && frame.id === id);
    if (done.event !== 'finished') clean();
    return {id, event: done.event, reason: outcome?.reason};
  };
  const bodiesFor = mode => bodies.filter(body => {
    const latest = body.messages.findLast(message => message.role === 'user' && textContent(message).includes('P5_MODE_'));
    return latest && textContent(latest).includes(`P5_MODE_${mode}`);
  });
  const assertPrefix = (mode, {filename, marker}) => {
    const captured = bodiesFor(mode);
    assert(captured.length >= 2, `${mode}: expected >=2 provider requests, got ${captured.length}; ${stderr}`);
    for (const body of captured) {
      assert.equal(body.messages[0].role, 'system', `${mode}: first message must be system`);
      assert.deepEqual(body.messages.filter(message => message.role === 'system').map(textContent), [DEFAULT_HARNESS_SYSTEM_PROMPT]);
      const users = body.messages.filter(message => message.role === 'user');
      assert.equal(users.filter(message => textContent(message).includes('P5_PROFILE_SYSTEM')).length, 1);
      assert(users.some(message => textContent(message).includes('指挥官（Commander）共同维护')));
      const workspaces = users.filter(message => textContent(message).startsWith('[Workspace prompt:'));
      assert.equal(workspaces.length, {scope:1,guide:2,legacy:3}[mode]);
      assert.equal(users.filter(message => textContent(message).startsWith('[Personal prompt:')).length, 1,
        `${mode}: exactly one personal prefix per request`);
      const first = body.messages.findIndex(message => message.role !== 'system');
      assert.match(textContent(body.messages[first]), /P5_SCOPE_ALPHA/);
      assert.match(textContent(workspaces.at(-1)), new RegExp(`^\\[Workspace prompt: ${filename.replace('.', '\\.')}\\]`));
      assert.match(textContent(workspaces.at(-1)), new RegExp(marker), `${mode}: workspace content`);
      if (mode !== 'scope' && body === captured[0]) assert.equal(body.messages.at(-1), workspaces.at(-1));
      assert.match(textContent(body.messages[first + 1]), /^\[Personal prompt: Agent A@1\]\nP5_PERSONAL_PROMPT/,
        `${mode}: personal second`);
      assert.doesNotMatch(textContent(body.messages[first + 2] ?? {content: []}), /P5_SCOPE_ALPHA|P5_GUIDE_BETA|P5_LEGACY_AGENTS/,
        `${mode}: prefixes are not persisted into later messages`);
    }
    return captured;
  };

  // ①/②/③/⑤ 显式配置指定的文件名生效，多请求各自恰好一对前缀。
  assert.equal((await run('scope')).event, 'finished', stderr);
  const scopeBodies = assertPrefix('scope', {filename: 'SCOPE.md', marker: 'P5_SCOPE_ALPHA'});
  assert.equal(scopeBodies.length, 2, 'one dispatch must exercise two outbound requests');

  // ③ 换文件名：同一会话改配置后注入文本随之改变。
  const switched = await control('set_conversation_config',
    {config: {agents: ['A'], workspace_prompt: {A: 'GUIDE.md'}}});
  assert.equal(switched.ok, true, switched.error);
  assert.equal(switched.result.changed, true);
  assert.equal((await run('guide')).event, 'finished', stderr);
  assertPrefix('guide', {filename: 'GUIDE.md', marker: 'P5_GUIDE_BETA'});

  // ⑤ 同一配置重复写入与重复出站拼装都不叠加。
  const repeated = await control('set_conversation_config',
    {config: {agents: ['A'], workspace_prompt: {A: 'GUIDE.md'}}});
  assert.equal(repeated.ok, true, repeated.error);
  assert.equal(repeated.result.changed, false, 'idempotent config write');
  const clone = composePromptPrefixes({
    workspace: {filename: 'GUIDE.md', text: 'P5_GUIDE_BETA'},
    role: {id: 'p5-agent', version: 1, personal_prompt: 'P5_PERSONAL_PROMPT'},
    timestamp: 1,
  });
  assert.deepEqual(composePromptPrefixes({
    workspace: {filename: 'GUIDE.md', text: 'P5_GUIDE_BETA'},
    role: {id: 'p5-agent', version: 1, personal_prompt: 'P5_PERSONAL_PROMPT'},
    timestamp: 1,
  }), clone, 'composer is deterministic');
  assert.match(textContent(clone[0]), /^\[Workspace prompt: GUIDE\.md\]/);
  assert.match(textContent(clone[1]), /^\[Personal prompt: Agent p5-agent@1\]/);
  assert.equal(clone.length, 2);

  // ④ 越界文件名与非法结构在写入口被拒。
  for (const bad of ['../escape.md', 'dir/AGENTS.md', 'dir\\AGENTS.md', '..', '.', 'a..b', '/etc/passwd']) {
    const rejected = await control('set_conversation_config',
      {config: {agents: ['A'], workspace_prompt: {A: bad}}});
    assert.equal(rejected.ok, false, `${bad} must be rejected`);
    assert.match(rejected.error, /config:/, `${bad}: ${rejected.error}`);
  }
  const mismatch = await control('set_conversation_config',
    {config: {agents: ['A', 'B'], workspace_prompt: {}}});
  assert.equal(mismatch.ok, false, 'membership cannot be changed through the config write');
  const unknown = await control('set_conversation_config', {config: {agents: ['A'], extra: true}});
  assert.equal(unknown.ok, false, 'unknown fields rejected');
  assert.match(unknown.error, /未知会话配置字段|config:/);

  // ④ 显式声明但文件不存在：显式失败，不发 provider 请求（不静默当没有）。
  assert.equal((await control('set_conversation_config',
    {config: {agents: ['A'], workspace_prompt: {A: 'MISSING.md'}}})).ok, true);
  const missing = await run('missing');
  assert.notEqual(missing.event, 'finished', 'missing declared file must fail the run');
  assert.equal(missing.reason, 'instructions', `expected instructions, got ${missing.reason}; ${stderr}`);
  assert.equal(bodiesFor('missing').length, 0, 'no outbound request when prompt resolution fails');

  // ④ 符号链接逃逸：同样显式失败，且没有读到根外内容。
  writeFileSync(join(work, 'outside.md'), 'P5_OUTSIDE_SECRET');
  symlinkSync(join(work, 'outside.md'), join(workspace, 'ESCAPE.md'));
  assert.equal((await control('set_conversation_config',
    {config: {agents: ['A'], workspace_prompt: {A: 'ESCAPE.md'}}})).ok, true);
  const escaped = await run('escape');
  assert.notEqual(escaped.event, 'finished');
  assert.equal(escaped.reason, 'instructions');
  assert.equal(bodiesFor('escape').length, 0, 'symlink escape must not reach provider');

  // ⑤ 两条 user 前缀计入上下文预算：5000 字符工作区文件 + 1000 上限直接 context_limit。
  assert.equal((await control('set_conversation_config',
    {config: {agents: ['A'], workspace_prompt: {A: 'BIG.md'}}})).ok, true);
  configure(configFile, workspace, {maxContextChars: 1000});
  const budget = await run('budget');
  assert.notEqual(budget.event, 'finished');
  assert.equal(budget.reason, 'context_limit', `expected context_limit, got ${budget.reason}; ${stderr}`);
  assert.equal(bodiesFor('budget').length, 0, 'budget check happens before the wire request');
  configure(configFile, workspace);

  db.prepare("DELETE FROM records WHERE key='conversation-config:default'").run();
  const legacyView = await control('conversation_config');
  assert.equal(legacyView.ok, true, legacyView.error);
  assert.equal(legacyView.result.source, 'fallback');
  assert.equal((await run('legacy')).event, 'finished', stderr);
  assertPrefix('legacy', {filename: 'AGENTS.md', marker: 'P5_LEGACY_AGENTS'});
  renameSync(join(workspace, 'AGENTS.md'), join(work, 'AGENTS.md'));
  assert.equal((await run('nofile')).event, 'finished', stderr);
  for (const body of bodiesFor('nofile')) {
    const updates = body.messages.filter(message =>
      message.role === 'user' && textContent(message).startsWith('[Workspace prompt:'));
    assert.equal(updates.length, 4);
    assert.match(textContent(updates.at(-1)), /当前会话指挥官：未指定/);
    assert.equal(body.messages.filter(message =>
      message.role === 'user' && textContent(message).startsWith('[Personal prompt:')).length, 1);
  }
  renameSync(join(work, 'AGENTS.md'), join(workspace, 'AGENTS.md'));

  // ⑥ 显式迁移：把 fallback 固化成配置，文件声明取当前候选。
  const migrated = await control('migrate_conversation_config');
  assert.equal(migrated.ok, true, migrated.error);
  assert.equal(migrated.result.source, 'explicit');
  assert.equal(migrated.result.migrated, true);
  assert.deepEqual(migrated.result.workspace_prompt, {A: 'AGENTS.md'});

  // ⑦ 成员增删与会话配置在同一事务里一致。
  const added = await control('add_agent', {text: '/add_agent @B'});
  assert.equal(added.ok, true, added.error);
  let stored = get("SELECT value FROM records WHERE key='conversation-config:default'");
  assert.deepEqual(JSON.parse(stored.value).agents, ['A', 'B']);
  assert.equal(get("SELECT active FROM ledger_roster WHERE team_id='fixture' AND agent='B'").active, 1);
  const removed = await control('remove_agent', {text: '/remove_agent @B'});
  assert.equal(removed.ok, true, removed.error);
  stored = get("SELECT value FROM records WHERE key='conversation-config:default'");
  assert.deepEqual(JSON.parse(stored.value).agents, ['A']);
  assert.equal(get("SELECT active FROM ledger_roster WHERE team_id='fixture' AND agent='B'").active, 0);
  const final = await control('conversation_config');
  assert.equal(final.result.consistent, true);

  // 八、serving 路径加载：按 r5 `Host::start` 实际拼出的 approved-operations 参数起同一个宿主，
  // 确认 P5 改动不只在夹具模式可用。
  const opsDirectory = join(work, 'ops.r5-runtime');
  mkdirSync(opsDirectory, {recursive: true});
  const opsFile = join(opsDirectory, 'root.manual-dispatch-fixture.sqlite');
  seed(opsFile, {roster: ['A'], team: 'default',
    config: {agents: ['A'], workspace_prompt: {A: 'SCOPE.md'}}});
  const statOf = path => { const stat = lstatSync(path, {bigint: true}); return `${stat.dev}:${stat.ino}`; };
  const opsFrames = [];
  const ops = spawn(binary('team-runtime-host'),
    [opsFile, binary('sqlite-manual-dispatch'), '--approved-operations', configFile, statOf(opsFile), 'root',
      '--pi-node', process.execPath, 'default', opsFile, statOf(opsFile),
      '--workspace-root', workspace, '--workspace-root-identity', identity],
    {cwd: root, env: {...process.env, NODE_EXTRA_CA_CERTS: cert, P5_TEST_KEY: 'synthetic-only'},
      stdio: ['pipe', 'pipe', 'pipe']});
  let opsStderr = '';
  ops.stderr.on('data', chunk => { opsStderr += chunk; });
  const opsClosed = once(ops, 'close');
  createInterface({input: ops.stdout}).on('line', line => {
    try { opsFrames.push(JSON.parse(line)); } catch {}
  });
  const waitOps = async (predicate, timeout = 20_000) => {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
      const found = opsFrames.find(predicate);
      if (found) return found;
      if (ops.exitCode !== null) break;
      await sleep(20);
    }
    throw new Error(`ops frame timeout; stderr=${opsStderr}; frames=${JSON.stringify(opsFrames.slice(-8))}`);
  };
  await waitOps(frame => frame.event === 'ready');
  const beforeOps = bodies.length;
  ops.stdin.write(`${JSON.stringify({request_id: 'ops-run', op: 'manual_run',
    body: {agent: 'A', prompt: 'P5_MODE_serving'}})}\n`);
  const opsControl = await waitOps(frame => frame.event === 'control_result' && frame.request_id === 'ops-run');
  assert.equal(opsControl.ok, true, `${opsControl.error}; ${opsStderr}`);
  assert.equal(opsControl.result.status, 'claimed');
  const opsDone = await waitOps(frame => ['finished', 'needs_check'].includes(frame.event));
  assert.equal(opsDone.event, 'finished', opsStderr);
  const opsBodies = bodies.slice(beforeOps);
  assert.equal(opsBodies.length, 2, 'approved serving host must reach the provider twice');
  for (const body of opsBodies) {
    assert.equal(textContent(body.messages[0]), DEFAULT_HARNESS_SYSTEM_PROMPT);
    assert.match(textContent(body.messages[1]), /^\[Workspace prompt: SCOPE\.md\]\nP5_SCOPE_ALPHA/);
    assert.match(textContent(body.messages[2]), /^\[Personal prompt: Agent A@1\]/);
  }
  ops.stdin.end();
  const opsGuard = setTimeout(() => ops.kill(), 3000);
  try { await opsClosed; } finally { clearTimeout(opsGuard); }

  assert.deepEqual(failures, [], stderr);
});
