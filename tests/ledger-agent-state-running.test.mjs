// 验收：Agent 运行期间 `ledger_agent_state.state` 必须是 `running`，
// 正常结束回 `idle`，已知失败回 `error`，stop 打断按既有语义回 `idle`。
//
// 只驱动 Rust 候选（r5-sealed-api + team-runtime-host + sqlite-manual-dispatch），
// 隔离 sqlite + 本地 HTTPS 假 provider + 随机端口；不触碰 8765/59431，不联网。
//
// 用法：CARGO_TARGET_DIR=$PWD/tmp/asr-target node --test tests/ledger-agent-state-running.test.mjs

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
const build = resolve(root, process.env.CARGO_TARGET_DIR ?? 'tmp/asr-target');
const cargo = process.env.CARGO ?? join(process.env.HOME, '.cargo/bin/cargo');
const binary = name => join(build, 'debug', `teamharness-${name}`);
const providerKey = 'asr-synthetic-only';

for (const crate of ['r5-sealed-api', 'team-runtime-host', 'sqlite-manual-dispatch']) {
  const result = spawnSync(cargo, ['build', '--offline', '--locked', '--target-dir', build,
    '--manifest-path', join(root, `src/prototypes/${crate}/Cargo.toml`)], {cwd: root, encoding: 'utf8',
    timeout: 300_000});
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
}

async function freePort() {
  const server = createNetServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const {port} = server.address();
  await new Promise(done => server.close(done));
  assert.notEqual(port, 8765);
  assert.notEqual(port, 59431);
  return port;
}

/// 与 p7 端到端用例同口径的本地假 provider profile（仅工具面，网络指向回环 HTTPS）。
function profile(workspace, baseUrl) {
  return {
    provider_id: 'asr-loopback', base_url: baseUrl, api: 'openai-chat-completions', model: 'asr-local',
    credential_ref: 'env:ASR_PROVIDER_KEY', system_prompt: '你是 ASR 合成验收 Agent；只用授予的工具。',
    workspace, timeout_ms: 15000, max_output: 2048, max_turns: 12, max_context_chars: 60000,
    retries: 0, network: true,
    tools: ['team_task', 'team_event', 'send_message_to_team_member', 'reply_message', 'handoff',
      'satisfy_item', 'review_item', 'stop_working', 'view', 'broadcast_to_team',
      'read', 'write', 'edit', 'exec', 'update_workspace_prompt', 'self_review'],
  };
}

async function seed(work, settings) {
  const database = join(work, 'agent-state.sqlite');
  const store = new Store(database);
  try {
    const app = new ConversationApplication(store, settings, {
      databasePath: database, presets: {A: 'local'}, profiles: {local: settings},
      defaultProfile: 'local', participants: ['A'],
    });
    try {
      // 显式声明提示词文件：self_review 才能落成宿主可见副作用。
      const db = new DatabaseSync(database);
      try {
        db.prepare("INSERT INTO records(key,value) VALUES('conversation-config:default',?) "
          + 'ON CONFLICT(key) DO UPDATE SET value=excluded.value')
          .run(JSON.stringify({agents: ['A'], workspace_prompt: {A: 'SCOPE.md'}}));
      } finally { db.close(); }
    } finally { app.closeConversations(); }
  } finally { store.close(); }
  return {database};
}

function readAgentState(file, agent = 'A') {
  const db = new DatabaseSync(file, {readOnly: true});
  try {
    db.exec('PRAGMA busy_timeout=5000');
    const row = db.prepare('SELECT team_id,agent,state,chat_cursor,inbox_cursor,updated_at '
      + 'FROM ledger_agent_state WHERE agent=?').get(agent);
    return row ? {...row} : null;
  } finally { db.close(); }
}

function rows(file, sql, ...values) {
  const db = new DatabaseSync(file, {readOnly: true});
  try {
    db.exec('PRAGMA busy_timeout=5000');
    return db.prepare(sql).all(...values);
  } finally { db.close(); }
}

async function get(port, target) {
  const response = await fetch(`http://127.0.0.1:${port}${target}`, {signal: AbortSignal.timeout(10_000)});
  return {status: response.status, body: await response.json()};
}

async function send(port, method, target, body) {
  const response = await fetch(`http://127.0.0.1:${port}${target}`, {method,
    signal: AbortSignal.timeout(20_000), ...(body === undefined ? {} : {
      headers: {'Content-Type': 'application/json'}, body: JSON.stringify(body)})});
  return {status: response.status, body: await response.json()};
}

function toolReply(response, calls) {
  response.writeHead(200, {'Content-Type': 'text/event-stream; charset=utf-8'});
  response.end(`data: ${JSON.stringify({choices: [{index: 0, delta: {tool_calls: calls.map(([id, name, args], index) =>
    ({index, id, type: 'function', function: {name, arguments: JSON.stringify(args)}}))},
  finish_reason: 'tool_calls'}]})}\r\n\r\ndata: [DONE]\r\n\r\n`);
}

function waitFor(port, file, predicate, label, limit = 20_000) {
  return (async () => {
    const until = Date.now() + limit;
    let last;
    while (Date.now() < until) {
      const state = (await get(port, '/api/v2/state')).body;
      const row = readAgentState(file);
      last = {state, row};
      if (predicate(state, row)) return last;
      await delay(20);
    }
    assert.fail(`${label} 超时：${JSON.stringify(last)}`);
  })();
}

const running = (state, row) => state.running.includes('A')
  && state.agents.find(agent => agent.agent === 'A')?.state === 'running'
  && row?.state === 'running';

const settled = (state, row) => state.running.length === 0 && state.queued.length === 0
  && (row === null || row.state !== 'running');

test('Agent 运行期间 ledger_agent_state.state=running，收尾 running→idle / running→error / stop→idle',
  {timeout: 180_000}, async context => {
    const work = mkdtempSync(join(root, 'tmp/asr-agent-state-'));
    const workspace = join(work, 'workspace');
    mkdirSync(workspace);
    writeFileSync(join(workspace, 'SCOPE.md'), '# ASR scope\n');
    const web = join(work, 'web');
    mkdirSync(web);
    writeFileSync(join(web, 'index.html'), '<title>asr-agent-state</title>');

    const cert = join(work, 'cert.pem');
    const key = join(work, 'key.pem');
    const tls = spawnSync('openssl', ['req', '-x509', '-nodes', '-newkey', 'rsa:2048', '-days', '1',
      '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1', '-keyout', key, '-out', cert],
    {encoding: 'utf8', timeout: 15_000});
    assert.ifError(tls.error);
    assert.equal(tls.status, 0, tls.stderr);

    const calls = [];
    const failures = [];
    const gateway = createHttpsServer({cert: readFileSync(cert), key: readFileSync(key)},
      async (request, response) => {
        try {
          assert.equal(request.url, '/v1/chat/completions');
          assert.equal(request.headers.authorization, `Bearer ${providerKey}`);
          let raw = '';
          for await (const chunk of request) raw += chunk;
          const body = JSON.parse(raw);
          assert.equal(body.stream, true);
          const text = JSON.stringify(body.messages);
          const marker = [...text.matchAll(/ASR-(ONE|TWO|THREE)/g)].at(-1)?.[0];
          assert(marker, `unexpected provider context: ${text.slice(0, 500)}`);
          const round = calls.filter(entry => entry === marker).length;
          calls.push(marker);
          if (marker === 'ASR-ONE') {
            // 第一轮先落 self_review（宿主可见副作用），第二轮 provider 500：
            // 已知失败必须收尾成 error，并沿用既有 system 流保留 http_500。
            if (round === 0) {
              await delay(1500);
              toolReply(response, [['asr-one-review', 'self_review', {
                observations: ['ASR 运行中状态验收'], prompt_rules: ['失败也要可核对'], reason: 'ASR 回归'}]]);
            } else {
              assert.equal(round, 1);
              assert(body.messages.some(message => message.role === 'tool'));
              await delay(1500);
              response.writeHead(500, {'Content-Type': 'application/json'});
              response.end(JSON.stringify({error: 'synthetic outage after side effect'}));
            }
            return;
          }
          if (marker === 'ASR-TWO') {
            assert.equal(round, 0);
            await delay(2000);
            toolReply(response, [['asr-two-stop', 'stop_working', {action: 'stop', reason: 'ASR done'}]]);
            return;
          }
          // ASR-THREE：挂起 SSE，等 /stop 取消；验证 stop 打断后的状态语义。
          response.writeHead(200, {'Content-Type': 'text/event-stream'});
          response.write(`data: ${JSON.stringify({choices: [{index: 0, delta: {content: 'holding'}}]})}\r\n\r\n`);
          await new Promise(done => response.once('close', done));
        } catch (error) {
          failures.push(error.message);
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
    const configFile = join(work, 'provider.json');
    writeFileSync(configFile, JSON.stringify({active: 'local', agent_presets: {A: 'local'},
      profiles: {local: settings}}));
    const seeded = await seed(work, settings);

    const port = await freePort();
    const env = {...process.env, NODE_EXTRA_CA_CERTS: cert, ASR_PROVIDER_KEY: providerKey,
      TEAMHARNESS_FIXTURE_EXIT_ON_STDIN_EOF: '1'};
    delete env.TEAMHARNESS_CANDIDATE_PROVIDER_CONFIG;
    const service = spawn(binary('r5-sealed-api'), ['serve-operations', '--approve-write-root',
      seeded.database, configFile, web, String(port), binary('team-runtime-host'),
      binary('sqlite-manual-dispatch'), '--pi-node', realpathSync(process.execPath)],
    {cwd: root, stdio: ['pipe', 'pipe', 'pipe'], env});
    const exited = once(service, 'close');
    let stderr = '';
    service.stderr.on('data', chunk => { stderr += chunk; });
    context.after(async () => {
      if (service.exitCode === null && service.signalCode === null) {
        try { await send(port, 'POST', '/api/v2/runtime/stop', {}); } catch {}
        service.stdin.end();
        const guard = setTimeout(() => service.kill('SIGKILL'), 5000);
        try { await exited; } finally { clearTimeout(guard); }
      }
      if (process.env.ASR_KEEP === '1') console.log(`ASR KEEP: ${work}`);
      else rmSync(work, {recursive: true, force: true});
    });
    const ready = await Promise.race([once(createInterface({input: service.stdout}), 'line'),
      exited.then(() => null)]);
    assert(ready, stderr);
    assert.equal(JSON.parse(String(ready[0])).address, `127.0.0.1:${port}`);
    const call = (target, method = 'GET', body) => send(port, method, `/api/v2${target}`, body);

    const initial = await call('/state');
    assert.equal(initial.status, 200, JSON.stringify(initial.body));
    assert.deepEqual(initial.body.running, []);
    assert.equal(initial.body.agents.find(agent => agent.agent === 'A').state, 'idle');
    console.log('ASR initial:', JSON.stringify({running: initial.body.running,
      agents: initial.body.agents.map(agent => [agent.agent, agent.state])}));

    // ① 失败路径：running → error（self_review 副作用后 provider 500）。
    const failed = await call('/chat', 'POST', {text: 'ASR-ONE 先 self_review，再失败'});
    assert.equal(failed.status, 200, JSON.stringify(failed.body));
    const duringFailure = await waitFor(port, seeded.database, running, '失败路径未观察到 running');
    console.log('ASR failure during:', JSON.stringify({running: duringFailure.state.running,
      state: duringFailure.row.state, providerCalls: calls.length}));
    const failedState = await waitFor(port, seeded.database, settled, '失败路径未收尾');
    const failedRow = readAgentState(seeded.database);
    assert.equal(failedRow.state, 'error', JSON.stringify(failedRow));
    assert.equal(failedState.state.agents.find(agent => agent.agent === 'A').state, 'error');
    assert.deepEqual(rows(seeded.database, 'SELECT agent,status FROM team_dispatch ORDER BY id')
      .map(row => [row.agent, row.status]), [['A', 'finished']]);
    const errors = rows(seeded.database, "SELECT source,summary,payload FROM stream WHERE kind='system' ORDER BY seq");
    assert.equal(errors.length, 1, JSON.stringify(errors));
    assert.equal(errors[0].source, 'A');
    assert.equal(JSON.parse(errors[0].payload).error, 'http_500');
    console.log('ASR failure settled:', JSON.stringify({state: failedRow.state,
      dispatch: 'finished', system: JSON.parse(errors[0].payload).error}));

    // ② 成功路径：running → idle。
    const ok = await call('/chat', 'POST', {text: 'ASR-TWO 运行一会儿再结束'});
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    const duringSuccess = await waitFor(port, seeded.database, running, '成功路径未观察到 running');
    console.log('ASR success during:', JSON.stringify({running: duringSuccess.state.running,
      state: duringSuccess.row.state, providerCalls: calls.length}));
    await waitFor(port, seeded.database, settled, '成功路径未收尾');
    const idleRow = readAgentState(seeded.database);
    assert.equal(idleRow.state, 'idle', JSON.stringify(idleRow));
    assert.equal((await call('/state')).body.agents.find(agent => agent.agent === 'A').state, 'idle');
    assert.deepEqual(rows(seeded.database, 'SELECT status FROM team_dispatch ORDER BY id')
      .map(row => row.status), ['finished', 'finished']);
    console.log('ASR success settled:', JSON.stringify({state: idleRow.state, dispatch: 'finished'}));

    // ③ stop 打断：既有语义 user_cancelled 属正常停止 → idle，不新增 system 失败行。
    const held = await call('/chat', 'POST', {text: 'ASR-THREE 挂起等 stop'});
    assert.equal(held.status, 200, JSON.stringify(held.body));
    await waitFor(port, seeded.database, running, 'stop 路径未观察到 running');
    for (let attempt = 0; attempt < 350 && !calls.includes('ASR-THREE'); attempt++) await delay(20);
    assert(calls.includes('ASR-THREE'), 'stop 前 provider 未收到挂起请求');
    const stopped = await call('/runtime/stop', 'POST', {});
    assert.equal(stopped.status, 200, JSON.stringify(stopped.body));
    await waitFor(port, seeded.database, settled, 'stop 后未收尾');
    const stopRow = readAgentState(seeded.database);
    assert.equal(stopRow.state, 'idle', JSON.stringify(stopRow));
    assert.deepEqual((await call('/state')).body.running, []);
    assert.deepEqual(rows(seeded.database, 'SELECT status FROM team_dispatch ORDER BY id')
      .map(row => row.status), ['finished', 'finished', 'discarded']);
    assert.equal(rows(seeded.database, "SELECT count(*) AS count FROM stream WHERE kind='system'")[0].count, 1,
      'stop 不应新增 system 失败行');
    console.log('ASR stop settled:', JSON.stringify({state: stopRow.state, dispatch: 'discarded',
      systemLines: 1}));

    assert.deepEqual(failures, [], failures.join('\n'));
    assert.deepEqual(calls, ['ASR-ONE', 'ASR-ONE', 'ASR-TWO', 'ASR-THREE']);
    console.log('ASR PASS: running→idle / running→error / stop→idle；provider calls=',
      JSON.stringify(calls));
  });
