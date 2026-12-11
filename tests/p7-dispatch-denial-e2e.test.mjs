// P7 端到端回归：self_review 前置条件被拒后仍能收尾、声明提示词后能落版本，
// 且一次失败不会把同一 Agent 的后续派发永久卡在 needs_check。
//
// 真实链路：serve-operations（Rust HTTP + Rust host + Pi worker）→ 本地 HTTPS 假 provider。
// 假 provider 只负责按剧本发工具调用，不依赖真实模型或外网。

import assert from 'node:assert/strict';
import {spawn, spawnSync} from 'node:child_process';
import {once} from 'node:events';
import {mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync} from 'node:fs';
import {createServer as createHttpServer} from 'node:http';
import {createServer as createHttpsServer} from 'node:https';
import {createServer as createNetServer} from 'node:net';
import {join, resolve} from 'node:path';
import {createInterface} from 'node:readline';
import {DatabaseSync} from 'node:sqlite';
import {setTimeout as delay} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';
import test from 'node:test';
import {ConversationApplication} from '../src/application/conversations.mjs';
import {Store} from '../src/infrastructure/store.mjs';

const root = realpathSync(fileURLToPath(new URL('../', import.meta.url)));
const build = resolve(root, process.env.P7D_BUILD ?? 'tmp/p7d-target');
const binary = name => join(build, 'debug', `teamharness-${name}`);
const cargo = process.env.CARGO ?? join(process.env.HOME, '.cargo/bin/cargo');

function buildCrates() {
  for (const crate of ['team-runtime-host', 'sqlite-manual-dispatch', 'r5-sealed-api']) {
    const result = spawnSync(cargo, ['build', '--offline', '--locked', '--target-dir', build,
      '--manifest-path', `src/prototypes/${crate}/Cargo.toml`], {cwd: root, encoding: 'utf8', timeout: 300_000});
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
  }
}

async function reservePort() {
  const server = createNetServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const {port} = server.address();
  await new Promise(done => server.close(done));
  return port;
}

function profile(work, baseUrl) {
  return {
    provider_id: 'p7d-loopback', base_url: baseUrl, api: 'openai-chat-completions', model: 'p7d-local',
    credential_ref: 'env:P7D_PROVIDER_KEY', system_prompt: '你是 p7d 合成验收 Agent；只用授予的工具。',
    workspace: work, timeout_ms: 15000, max_output: 2048, max_turns: 12, max_context_chars: 60000,
    retries: 0, network: true,
    tools: ['team_task', 'team_event', 'send_message_to_team_member', 'reply_message', 'handoff',
      'satisfy_item', 'review_item', 'stop_working', 'view', 'broadcast_to_team',
      'read', 'write', 'edit', 'exec', 'update_workspace_prompt', 'self_review'],
  };
}

async function seed(work, settings) {
  const database = join(work, 'harness.sqlite');
  const store = new Store(database);
  const app = new ConversationApplication(store, settings, {
    databasePath: database, presets: {A: 'local', B: 'local'}, profiles: {local: settings},
    defaultProfile: 'local', participants: ['A', 'B'],
  });
  try {
    const created = await app.dispatch('POST', '/api/v2/conversations', {title: 'p7d E2E', agents: ['A', 'B']});
    assert(created?.id);
    return {database, conversation: created.id};
  } finally {
    app.closeConversations();
    store.close();
  }
}

function readOnly(file) {
  return new DatabaseSync(`file:${file}?mode=ro`, {readOnly: true});
}

function rows(file, sql, ...args) {
  const db = readOnly(file);
  try { return db.prepare(sql).all(...args); } finally { db.close(); }
}

function scalar(file, sql, ...args) {
  const db = readOnly(file);
  try { return db.prepare(sql).get(...args); } finally { db.close(); }
}

async function get(port, target) {
  const response = await fetch(`http://127.0.0.1:${port}${target}`, {signal: AbortSignal.timeout(10000)});
  return {status: response.status, body: await response.json()};
}

async function send(port, method, target, body) {
  const response = await fetch(`http://127.0.0.1:${port}${target}`, {method,
    signal: AbortSignal.timeout(15000), ...(body === undefined ? {} : {
      headers: {'Content-Type': 'application/json'}, body: JSON.stringify(body)})});
  return {status: response.status, body: await response.json()};
}

function frame(response, delta, reason) {
  response.writeHead(200, {'Content-Type': 'text/event-stream'});
  response.end(`data: ${JSON.stringify({choices: [{index: 0, delta, finish_reason: reason}]})}\n\n`
    + 'data: [DONE]\n\n');
}

function toolReply(response, calls) {
  const delta = {tool_calls: calls.map(([id, name, args], index) => ({index, id, type: 'function',
    function: {name, arguments: JSON.stringify(args)}}))};
  frame(response, delta, 'tool_calls');
}

test('self_review 被拒可收尾；声明后 allowed 落版本；后续消息不卡 needs_check', {timeout: 120_000}, async context => {
  buildCrates();
  const work = mkdtempSync(join(root, 'tmp/p7d-e2e-'));
  const workspace = join(work, 'workspace');
  mkdirSync(workspace);
  writeFileSync(join(workspace, 'README.md'), '# p7d workspace\n');
  writeFileSync(join(workspace, 'SCOPE.md'), '# A scope\n- 只验证合成链路\n');
  writeFileSync(join(workspace, 'notes.md'), '# B notes\n- 只验证合成链路\n');
  const web = join(work, 'web');
  mkdirSync(web);
  writeFileSync(join(web, 'index.html'), '<title>p7d</title>');

  const cert = join(work, 'cert.pem');
  const key = join(work, 'key.pem');
  const tls = spawnSync('openssl', ['req', '-x509', '-nodes', '-newkey', 'rsa:2048', '-days', '1',
    '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1', '-keyout', key, '-out', cert],
  {encoding: 'utf8', timeout: 15000});
  assert.ifError(tls.error);
  assert.equal(tls.status, 0, tls.stderr);

  const prompts = new Map();
  const calls = [];
  const errors = [];
  let gateway;
  gateway = createHttpsServer({cert: readFileSync(cert), key: readFileSync(key)}, async (request, response) => {
    try {
      assert.equal(request.url, '/v1/chat/completions');
      assert.equal(request.headers.authorization, 'Bearer p7d-synthetic-key');
      let raw = '';
      for await (const chunk of request) raw += chunk;
      const body = JSON.parse(raw);
      assert.equal(body.stream, true);
      const text = JSON.stringify(body.messages);
      const marker = [...text.matchAll(/P7D-(FIRST|SECOND|THIRD)/g)].at(-1)?.[0];
      assert(marker, `unexpected provider prompt: ${text.slice(0, 800)}`);
      const agent = /你是Agent ([AB])/.exec(text)?.[1];
      assert(agent, `missing agent marker: ${text.slice(0, 800)}`);
      const route = `${marker}:${agent}`;
      const round = calls.filter(entry => entry === route).length;
      calls.push(route);
      if (round === 0) {
        toolReply(response, [[`review-${marker}-${agent}`, 'self_review', {
          observations: ['p7d 合成自检'], prompt_rules: ['先声明 workspace 提示词文件'], reason: 'p7d e2e'}]]);
      } else if (round === 1) {
        toolReply(response, [
          [`speech-${marker}-${agent}`, 'broadcast_to_team', {audience: 'user',
            text: `P7D_REPLY_${marker}_${agent}`}],
          [`stop-${marker}-${agent}`, 'stop_working', {action: 'stop', reason: 'p7d e2e 收尾'}],
        ]);
      } else if (round === 2) {
        // 公开发言冲突：另一名 Agent 已先向用户回复，本 Agent 收尾即可。
        assert.match(text, /channelConflict|channel_conflict/);
        toolReply(response, [[`stop-conflict-${marker}-${agent}`, 'stop_working',
          {action: 'stop', reason: 'p7d 信道冲突后收尾'}]]);
      } else {
        assert.fail(`unexpected provider round ${round} for ${route}`);
      }
    } catch (error) {
      errors.push(error.message);
      response.destroy();
    }
  });
  gateway.listen(0, '127.0.0.1');
  await once(gateway, 'listening');
  context.after(async () => {
    gateway.closeAllConnections();
    await new Promise(done => gateway.close(done));
  });

  const settings = profile(workspace, `https://127.0.0.1:${gateway.address().port}/v1`);
  const config = join(work, 'config.json');
  writeFileSync(config, JSON.stringify({active: 'local', agent_presets: {A: 'local', B: 'local'},
    profiles: {local: settings}}));
  const seeded = await seed(work, settings);

  // 关掉 WAL，让 serve-operations 的写者校验能直接打开。
  {
    const db = new DatabaseSync(seeded.database);
    try { db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get(); } finally { db.close(); }
    for (const suffix of ['-wal', '-shm']) rmSync(`${seeded.database}${suffix}`, {force: true});
  }

  const port = await reservePort();
  const service = spawn(binary('r5-sealed-api'), ['serve-operations', '--approve-write-root',
    seeded.database, config, web, String(port), binary('team-runtime-host'),
    binary('sqlite-manual-dispatch'), '--pi-node', realpathSync(process.execPath)], {
    cwd: root, stdio: ['pipe', 'pipe', 'pipe'], env: {...process.env, NODE_EXTRA_CA_CERTS: cert,
      P7D_PROVIDER_KEY: 'p7d-synthetic-key', TEAMHARNESS_FIXTURE_EXIT_ON_STDIN_EOF: '1'},
  });
  const exited = once(service, 'close');
  let stderr = '';
  service.stderr.on('data', chunk => { stderr += chunk; });
  context.after(async () => {
    service.stdin.end();
    const guard = setTimeout(() => service.kill('SIGKILL'), 5000);
    try { await exited; } finally { clearTimeout(guard); }
  });
  const ready = await Promise.race([once(createInterface({input: service.stdout}), 'line'),
    exited.then(() => null)]);
  assert(ready, stderr);
  assert.equal(JSON.parse(String(ready[0])).address, `127.0.0.1:${port}`);

  async function waitSettled(limit = 10000) {
    const until = Date.now() + limit;
    let state;
    while (Date.now() < until) {
      state = (await get(port, '/api/v2/state')).body;
      if (!errors.length && !state.running.length && !state.queued.length) return state;
      await delay(25);
    }
    return state;
  }

  // 第一条：会话还没有声明 workspace 提示词文件。self_review 必须被拒，但运行要正常收尾。
  const first = await send(port, 'POST', '/api/v2/chat', {text: 'P7D-FIRST 请用 self_review 提交反省'});
  assert.equal(first.status, 200, JSON.stringify(first.body));
  const firstState = await waitSettled();
  const firstDenied = rows(seeded.database,
    "SELECT agent, tool, decision, reason FROM audit_event ORDER BY agent");
  assert.deepEqual(firstDenied.map(row => [row.agent, row.tool, row.decision, row.reason]),
    [['A', 'self_review', 'denied', 'prompt_target_missing'],
      ['B', 'self_review', 'denied', 'prompt_target_missing']],
    `第一条审计=${JSON.stringify(firstDenied)} state=${JSON.stringify(firstState)}`);
  assert.deepEqual(firstState.dispatch_needs_check, [],
    `第一条被拒后不应留下 needs_check：${JSON.stringify(firstState.dispatch_needs_check)}`);
  assert.deepEqual(rows(seeded.database, 'SELECT status FROM team_dispatch ORDER BY id').map(row => row.status),
    ['finished', 'finished'], '第一条派发应正常收尾');
  const firstSpeech = rows(seeded.database,
    "SELECT source, body FROM ledger_message WHERE kind='speech' ORDER BY seq");
  // 同一轮两名 Agent 公开发言只允许一人落流（另一人收到 channelConflict 后收尾）。
  assert(firstSpeech.length >= 1 && firstSpeech.every(row => row.body.startsWith('P7D_REPLY_P7D-FIRST_')),
    `被拒后仍应有正式回复：${JSON.stringify(firstSpeech)}`);
  assert.deepEqual(rows(seeded.database,
    "SELECT source, summary FROM stream WHERE kind='system' AND summary LIKE '%运行失败%'"),
    [], '被拒是一次可解释的工具失败，不应把整轮运行记成失败');
  assert.deepEqual(errors, [], stderr);

  // 声明提示词文件（真实 HTTP PATCH）。
  const patched = await send(port, 'PATCH', '/api/v2/conversations/default/config',
    {workspace_prompt: {A: 'SCOPE.md', B: 'notes.md'}});
  assert.equal(patched.status, 200, JSON.stringify(patched.body));
  assert.equal(patched.body.changed, true);

  // 第二条：同一条消息再发一次，self_review 必须 allowed，版本 +1，聊天流出现正式回复。
  const second = await send(port, 'POST', '/api/v2/chat', {text: 'P7D-SECOND 请用 self_review 提交反省'});
  assert.equal(second.status, 200, JSON.stringify(second.body));
  const secondState = await waitSettled();
  const audit = rows(seeded.database,
    'SELECT agent, tool, decision, reason, target FROM audit_event ORDER BY agent, id');
  const allowed = audit.filter(row => row.decision === 'allowed');
  assert.deepEqual(allowed.map(row => [row.agent, row.tool, row.target]),
    [['A', 'self_review', 'SCOPE.md'], ['B', 'self_review', 'notes.md']],
    `第二条审计=${JSON.stringify(audit)} state=${JSON.stringify(secondState)}`);
  for (const agent of ['A', 'B']) {
    const versions = rows(seeded.database,
      'SELECT version FROM workspace_prompt_version WHERE session=? AND agent=? ORDER BY version', 'default', agent);
    assert.deepEqual(versions.map(row => row.version), [1], `${agent} 版本=${JSON.stringify(versions)}`);
  }
  const secondSpeech = rows(seeded.database,
    "SELECT source, body FROM ledger_message WHERE kind='speech' AND body LIKE 'P7D_REPLY_P7D-SECOND%' ORDER BY seq");
  assert(secondSpeech.length >= 1 && secondSpeech.every(row => row.body.startsWith('P7D_REPLY_P7D-SECOND_')),
    `第二条应有正式回复：${JSON.stringify(secondSpeech)}`);
  assert.deepEqual(secondState.dispatch_needs_check, [], '第二条不应出现 needs_check');
  assert.deepEqual(rows(seeded.database, 'SELECT status FROM team_dispatch ORDER BY id').map(row => row.status),
    ['finished', 'finished', 'finished', 'finished'], '四条派发都应 finished');

  // 第三条：证明后续派发没有被前一次失败永久挡住。
  const third = await send(port, 'POST', '/api/v2/chat', {text: 'P7D-THIRD ping'});
  assert.equal(third.status, 200, JSON.stringify(third.body));
  const thirdState = await waitSettled();
  assert.deepEqual(thirdState.running, []);
  assert.deepEqual(thirdState.queued, []);
  assert.deepEqual(thirdState.dispatch_needs_check, []);

  assert.deepEqual(errors, [], stderr);
  console.log(`P7D PASS: denied(prompt_target_missing) 收尾正常；声明后 allowed、版本 v1、speech 落流；` +
    `后续消息仍可派发，共 ${calls.length} 次 provider 调用，` +
    `状态=${JSON.stringify(thirdState.agents.map(a => [a.agent, a.state]))}`);
  if (process.env.P7D_KEEP === '1') console.log(`P7D KEEP: ${work}`);
  else context.after(() => rmSync(work, {recursive: true, force: true}));
});
