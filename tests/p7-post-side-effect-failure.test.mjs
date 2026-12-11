// P7 第三轮回归：同一轮消息里 A 正常 finished，B 在已有工具副作用（self_review 落库）后
// 遇到 provider 故障。B 必须以明确错误码收尾，不能留下 needs_check 卡死后续派发。
//
// 另验证发言校验失败（broadcast_to_team 参数错）是 advisory：不打断运行、不进 needs_check。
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
const build = resolve(root, process.env.P7D3_BUILD ?? 'tmp/p7d3-target');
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
    provider_id: 'p7d3-loopback', base_url: baseUrl, api: 'openai-chat-completions', model: 'p7d3-local',
    credential_ref: 'env:P7D3_PROVIDER_KEY', system_prompt: '你是 p7d3 合成验收 Agent；只用授予的工具。',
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
    const created = await app.dispatch('POST', '/api/v2/conversations', {title: 'p7d3 post side effect',
      agents: ['A', 'B']});
    assert(created?.id);
  } finally {
    app.closeConversations();
    store.close();
  }
  // 显式声明提示词文件，self_review 才能落版本（B 的副作用）。
  const db = new DatabaseSync(database);
  try {
    db.prepare("INSERT INTO records(key,value) VALUES('conversation-config:default',?) "
      + 'ON CONFLICT(key) DO UPDATE SET value=excluded.value')
      .run(JSON.stringify({agents: ['A', 'B'], workspace_prompt: {A: 'SCOPE.md', B: 'notes.md'}}));
  } finally { db.close(); }
  return {database};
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

function toolReply(response, calls) {
  response.writeHead(200, {'Content-Type': 'text/event-stream'});
  response.end(`data: ${JSON.stringify({choices: [{index: 0, delta: {tool_calls: calls.map(([id, name, args], index) =>
    ({index, id, type: 'function', function: {name, arguments: JSON.stringify(args)}}))},
  finish_reason: 'tool_calls'}]})}\n\ndata: [DONE]\n\n`);
}

test('A finished 后 B 有副作用故障必须收尾并给出错误码；needs_check 为空', {timeout: 120_000}, async context => {
  buildCrates();
  const work = mkdtempSync(join(root, 'tmp/p7d3-e2e-'));
  const workspace = join(work, 'workspace');
  mkdirSync(workspace);
  writeFileSync(join(workspace, 'README.md'), '# p7d3 workspace\n');
  writeFileSync(join(workspace, 'SCOPE.md'), '# A scope\n');
  writeFileSync(join(workspace, 'notes.md'), '# B notes\n');
  const web = join(work, 'web');
  mkdirSync(web);
  writeFileSync(join(web, 'index.html'), '<title>p7d3</title>');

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
      assert.equal(request.headers.authorization, 'Bearer p7d3-synthetic-key');
      let raw = '';
      for await (const chunk of request) raw += chunk;
      const body = JSON.parse(raw);
      assert.equal(body.stream, true);
      assert(['exec', 'self_review', 'broadcast_to_team'].every(name =>
        body.tools.some(tool => tool.function.name === name)),
      `tools=${JSON.stringify(body.tools.map(tool => tool.function.name))}`);
      const text = JSON.stringify(body.messages);
      const marker = [...text.matchAll(/P7D3-(ONE|TWO|THREE)/g)].at(-1)?.[0];
      assert(marker, `unexpected provider prompt: ${text.slice(0, 800)}`);
      const agent = /你是Agent ([AB])/.exec(text)?.[1];
      assert(agent, `missing agent marker: ${text.slice(0, 800)}`);
      const route = `${marker}:${agent}`;
      const round = calls.filter(entry => entry === route).length;
      calls.push(route);
      if (round > 0) {
        assert(body.messages.some(message => message.role === 'tool'),
          `round ${round} 没有工具结果：${JSON.stringify(body.messages.slice(-4))}`);
      }
      if (marker === 'P7D3-ONE') {
        if (round === 0) {
          toolReply(response, [[`${marker}-${agent}-exec`, 'exec', {command: '', args: []}]]);
        } else if (round === 1) {
          toolReply(response, [[`${marker}-${agent}-review`, 'self_review', {
            observations: ['p7d3 副作用'], prompt_rules: ['失败也要可核对'], reason: 'p7d3 回归'}]]);
        } else if (agent === 'B') {
          // B 已有 self_review 副作用，随后 provider 500：已知失败必须收尾并落 http_500。
          response.writeHead(500, {'Content-Type': 'application/json'});
          response.end(JSON.stringify({error: 'synthetic post-side-effect outage'}));
        } else {
          toolReply(response, [
            [`${marker}-${agent}-speech`, 'broadcast_to_team', {audience: 'user', text: 'P7D3_REPLY_ONE_A'}],
            [`${marker}-${agent}-stop`, 'stop_working', {action: 'stop', reason: 'p7d3 A done'}],
          ]);
        }
        return;
      }
      if (marker === 'P7D3-TWO') {
        if (round === 0) {
          toolReply(response, [
            [`${marker}-${agent}-speech`, 'broadcast_to_team', {audience: 'user', text: `P7D3_REPLY_TWO_${agent}`}],
            [`${marker}-${agent}-stop`, 'stop_working', {action: 'stop', reason: 'p7d3 second done'}],
          ]);
        } else {
          // 公开发言只允许一人落流；另一人收到 channelConflict 后只需收尾。
          assert.equal(round, 1);
          assert(body.messages.some(message => message.content?.includes?.('channelConflict')
            || message.content?.includes?.('信道冲突')), JSON.stringify(body.messages.slice(-4)));
          toolReply(response, [[`${marker}-${agent}-stop`, 'stop_working',
            {action: 'stop', reason: 'p7d3 channel conflict done'}]]);
        }
        return;
      }
      // 第三轮：B 先发一条参数非法的发言（advisory），再停止；A 直接停止。
      if (marker === 'P7D3-THREE') {
        assert.equal(round, 0);
        if (agent === 'B') {
          toolReply(response, [
            [`${marker}-${agent}-bad-speech`, 'broadcast_to_team', {text: 'bad', audience: 'user', extra: true}],
            [`${marker}-${agent}-stop`, 'stop_working', {action: 'stop', reason: 'p7d3 after bad speech'}],
          ]);
        } else {
          toolReply(response, [[`${marker}-${agent}-stop`, 'stop_working', {action: 'stop', reason: 'p7d3 A done'}]]);
        }
        return;
      }
      assert.fail(`unexpected provider round ${round} for ${route}`);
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
      P7D3_PROVIDER_KEY: 'p7d3-synthetic-key', TEAMHARNESS_FIXTURE_EXIT_ON_STDIN_EOF: '1'},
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

  async function waitSettled(minimumCalls, limit = 15000) {
    const until = Date.now() + limit;
    let state;
    while (Date.now() < until) {
      state = (await get(port, '/api/v2/state')).body;
      if (!errors.length && calls.length >= minimumCalls && !state.running.length && !state.queued.length) return state;
      await delay(25);
    }
    return state;
  }

  const first = await send(port, 'POST', '/api/v2/chat', {text: 'P7D3-ONE 先 exec，再 self_review，再回复'});
  assert.equal(first.status, 200, JSON.stringify(first.body));
  const firstState = await waitSettled(2);
  const audit = rows(seeded.database, 'SELECT agent, tool, decision, reason, target FROM audit_event ORDER BY agent, id');
  const dispatches = rows(seeded.database, 'SELECT id, agent, status FROM team_dispatch ORDER BY id');
  assert.deepEqual(audit.map(row => [row.agent, row.tool, row.decision, row.reason]),
    [['A', 'exec', 'denied', 'arguments'], ['A', 'self_review', 'allowed', ''],
      ['B', 'exec', 'denied', 'arguments'], ['B', 'self_review', 'allowed', '']],
    `audit=${JSON.stringify(audit)} calls=${JSON.stringify(calls)} stderr=${stderr}`);
  assert.deepEqual(firstState.dispatch_needs_check, [],
    `B 有副作用失败不应 needs_check：dispatch=${JSON.stringify(dispatches)} state=${JSON.stringify(firstState)}`);
  assert.deepEqual(dispatches.map(row => [row.agent, row.status]), [['A', 'finished'], ['B', 'finished']]);
  assert.deepEqual(rows(seeded.database,
    'SELECT agent, state FROM ledger_agent_state ORDER BY agent').map(row => [row.agent, row.state]),
  [['A', 'idle'], ['B', 'error']], 'A 正常 idle；B 已知失败落 error 且可查询');
  const failureRows = rows(seeded.database,
    "SELECT source, summary, payload FROM stream WHERE kind='system' ORDER BY seq");
  assert.equal(failureRows.length, 1, JSON.stringify(failureRows));
  assert.equal(failureRows[0].source, 'B');
  assert.match(failureRows[0].summary, /B 运行失败：http_500/);
  assert.equal(JSON.parse(failureRows[0].payload).error, 'http_500');
  assert(rows(seeded.database,
    'SELECT 1 FROM ledger_message WHERE kind=? AND body=?', 'speech', 'P7D3_REPLY_ONE_A').length === 1);

  // 第二条消息：B 从 error 状态仍能被新消息正常派发。
  const secondCalls = calls.length;
  const second = await send(port, 'POST', '/api/v2/chat', {text: 'P7D3-TWO ping'});
  assert.equal(second.status, 200, JSON.stringify(second.body));
  const secondState = await waitSettled(secondCalls + 2);
  assert.deepEqual(secondState.dispatch_needs_check, []);
  assert.deepEqual(rows(seeded.database, 'SELECT status FROM team_dispatch ORDER BY id').map(row => row.status),
    ['finished', 'finished', 'finished', 'finished']);

  // 第三条：B 的发言参数非法是 advisory，不应产生 system 失败或 needs_check。
  const thirdCalls = calls.length;
  const third = await send(port, 'POST', '/api/v2/chat', {text: 'P7D3-THREE ping'});
  assert.equal(third.status, 200, JSON.stringify(third.body));
  const thirdState = await waitSettled(thirdCalls + 2);
  assert.deepEqual(thirdState.dispatch_needs_check, []);
  assert.equal(rows(seeded.database, "SELECT count(*) AS count FROM stream WHERE kind='system'")[0].count, 1,
    '只有第一条 B 的 provider 故障该落 system；发言参数错误是 advisory');
  assert.deepEqual(errors, [], stderr);

  if (process.env.P7D3_KEEP === '1') console.log(`P7D3 KEEP: ${work}`);
  else context.after(() => rmSync(work, {recursive: true, force: true}));
  console.log(`P7D3 PASS: A finished；B 有 self_review 副作用后 provider 500 → finished + system http_500；` +
    `needs_check=[]；后续两条消息仍可派发；${calls.length} 次 provider 调用`);
});
