// P7 第二轮回归：exec 参数非法 / 白名单外被拒（denied/arguments 或 tool_permission）
// 之后，Agent 仍可正式发言、handoff 与普通 final 收尾；派发必须 finished，不能进 needs_check。
//
// 真实链路：serve-operations（Rust HTTP + host + Pi worker）→ 本地 HTTPS 假 provider。

import assert from 'node:assert/strict';
import {spawn, spawnSync} from 'node:child_process';
import {once} from 'node:events';
import {mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync} from 'node:fs';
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
const build = resolve(root, process.env.P7D2_BUILD ?? 'tmp/p7d2-target');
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
    provider_id: 'p7d2-loopback', base_url: baseUrl, api: 'openai-chat-completions', model: 'p7d2-local',
    credential_ref: 'env:P7D2_PROVIDER_KEY', system_prompt: '你是 p7d2 合成验收 Agent；只用授予的工具。',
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
    databasePath: database, presets: {A: 'local'}, profiles: {local: settings},
    defaultProfile: 'local', participants: ['A'],
  });
  try {
    const created = await app.dispatch('POST', '/api/v2/conversations', {title: 'p7d2 exec', agents: ['A']});
    assert(created?.id);
    return {database};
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

function toolReply(response, calls, text) {
  const delta = {tool_calls: calls.map(([id, name, args], index) => ({index, id, type: 'function',
    function: {name, arguments: JSON.stringify(args)}}))};
  if (text) delta.content = text;
  response.writeHead(200, {'Content-Type': 'text/event-stream'});
  response.end(`data: ${JSON.stringify({choices: [{index: 0, delta, finish_reason: 'tool_calls'}]})}\n\n`
    + 'data: [DONE]\n\n');
}

function textReply(response, text) {
  response.writeHead(200, {'Content-Type': 'text/event-stream'});
  response.end(`data: ${JSON.stringify({choices: [{index: 0, delta: {content: text}, finish_reason: 'stop'}]})}\n\n`
    + 'data: [DONE]\n\n');
}

test('exec 参数/白名单拒绝后仍正常收尾，不进 needs_check', {timeout: 120_000}, async context => {
  buildCrates();
  const work = mkdtempSync(join(root, 'tmp/p7d2-e2e-'));
  const workspace = join(work, 'workspace');
  mkdirSync(workspace);
  writeFileSync(join(workspace, 'README.md'), '# p7d2 workspace\n');
  const web = join(work, 'web');
  mkdirSync(web);
  writeFileSync(join(web, 'index.html'), '<title>p7d2</title>');

  const cert = join(work, 'cert.pem');
  const key = join(work, 'key.pem');
  const tls = spawnSync('openssl', ['req', '-x509', '-nodes', '-newkey', 'rsa:2048', '-days', '1',
    '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1', '-keyout', key, '-out', cert],
  {encoding: 'utf8', timeout: 15000});
  assert.ifError(tls.error);
  assert.equal(tls.status, 0, tls.stderr);

  const calls = [];
  const errors = [];
  const gateway = createHttpsServer({cert: readFileSync(cert), key: readFileSync(key)}, async (request, response) => {
    try {
      assert.equal(request.url, '/v1/chat/completions');
      assert.equal(request.headers.authorization, 'Bearer p7d2-synthetic-key');
      let raw = '';
      for await (const chunk of request) raw += chunk;
      const body = JSON.parse(raw);
      assert.equal(body.stream, true);
      const text = JSON.stringify(body.messages);
      const marker = [...text.matchAll(/P7D2-(ONE|TWO)/g)].at(-1)?.[0];
      assert(marker, `unexpected provider prompt: ${text.slice(0, 800)}`);
      const route = `${marker}:A`;
      const round = calls.filter(entry => entry === route).length;
      calls.push(route);
      if (marker === 'P7D2-TWO') {
        // 后续消息：一次正常发言 + 收尾，证明没有被前一次的 needs_check 卡住。
        assert.equal(round, 0);
        toolReply(response, [
          ['two-speech', 'broadcast_to_team', {audience: 'user', text: 'P7D2_REPLY_TWO'}],
          ['two-stop', 'stop_working', {action: 'stop', reason: 'p7d2 second done'}],
        ]);
        return;
      }
      if (round === 0) {
        // 一个参数非法（空 command -> arguments），一个白名单外（/bin/ls -> tool_permission）。
        toolReply(response, [
          ['exec-bad-args', 'exec', {command: '', args: []}],
          ['exec-not-allowlisted', 'exec', {command: '/bin/ls', args: []}],
        ]);
      } else if (round === 1) {
        // A 的做法：先向用户正式说明，再 handoff；不调用 stop_working。
        toolReply(response, [
          ['one-speech', 'broadcast_to_team', {audience: 'user', text: 'P7D2_REPLY_ONE'}],
          ['one-handoff', 'handoff', {action: 'handoff', reason: '参数通道不可用，请用户裁决'}],
        ]);
      } else {
        // 普通 final 文本收尾（不靠 stop_working）。
        assert(round <= 3, `unexpected provider round ${round}`);
        textReply(response, `P7D2_FINAL_ONE round=${round}`);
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
  writeFileSync(config, JSON.stringify({active: 'local', agent_presets: {A: 'local'},
    profiles: {local: settings}}));
  const seeded = await seed(work, settings);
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
      P7D2_PROVIDER_KEY: 'p7d2-synthetic-key', TEAMHARNESS_FIXTURE_EXIT_ON_STDIN_EOF: '1'},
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

  const first = await send(port, 'POST', '/api/v2/chat', {text: 'P7D2-ONE 执行命令后一句话回复'});
  assert.equal(first.status, 200, JSON.stringify(first.body));
  const firstState = await waitSettled();
  const audit = rows(seeded.database,
    'SELECT agent, tool, decision, reason, target FROM audit_event ORDER BY id');
  const dispatches = rows(seeded.database, 'SELECT id, agent, status FROM team_dispatch ORDER BY id');
  assert.deepEqual(audit.map(row => [row.agent, row.tool, row.decision, row.reason]),
    [['A', 'exec', 'denied', 'arguments'], ['A', 'exec', 'denied', 'tool_permission']],
    `审计=${JSON.stringify(audit)}`);
  assert.deepEqual(firstState.dispatch_needs_check, [],
    `exec 拒绝后不应 needs_check：dispatch=${JSON.stringify(dispatches)} state=${JSON.stringify(firstState)} `
      + `calls=${JSON.stringify(calls)} messages=${JSON.stringify(rows(seeded.database,
        'SELECT kind, source, body FROM ledger_message ORDER BY seq'))}`);
  assert.deepEqual(dispatches.map(row => row.status), ['finished']);
  const messages = rows(seeded.database, 'SELECT kind, source, body FROM ledger_message ORDER BY seq');
  assert(messages.some(row => row.kind === 'speech' && row.body === 'P7D2_REPLY_ONE'),
    JSON.stringify(messages));
  assert(messages.some(row => row.kind === 'handoff'), JSON.stringify(messages));
  assert.deepEqual(rows(seeded.database, 'SELECT state FROM ledger_agent_state WHERE agent=?', 'A')
    .map(row => row.state), ['idle'], '正常收尾后 Agent 应回到 idle');
  assert.deepEqual(rows(seeded.database,
    "SELECT source, summary FROM stream WHERE kind='system' AND summary LIKE '%运行失败%'"), [],
  '参数拒绝不应把整轮运行写成失败');

  // 后续消息仍能派发。
  const second = await send(port, 'POST', '/api/v2/chat', {text: 'P7D2-TWO ping'});
  assert.equal(second.status, 200, JSON.stringify(second.body));
  const secondState = await waitSettled();
  assert.deepEqual(secondState.running, []);
  assert.deepEqual(secondState.queued, []);
  assert.deepEqual(secondState.dispatch_needs_check, []);
  assert.deepEqual(rows(seeded.database, 'SELECT status FROM team_dispatch ORDER BY id').map(row => row.status),
    ['finished', 'finished']);
  assert(messages.concat(rows(seeded.database, 'SELECT kind, source, body FROM ledger_message ORDER BY seq'))
    .some(row => row.body === 'P7D2_REPLY_TWO'));
  assert.deepEqual(errors, [], stderr);

  if (process.env.P7D2_KEEP === '1') console.log(`P7D2 KEEP: ${work}`);
  else context.after(() => rmSync(work, {recursive: true, force: true}));
  console.log(`P7D2 PASS: exec denied(arguments/tool_permission) 后 speech+handoff+final 正常收尾，` +
    `派发 finished、needs_check=[]、后续消息可派发；${calls.length} 次 provider 调用`);
});
