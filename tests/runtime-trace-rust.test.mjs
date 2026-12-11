// 运行轨迹落库验收：隔离宿主 + 本地回环 HTTPS 假 provider，真跑一轮
// （一次成功工具 + 一次参数非法工具），断言 runtime_trace 行与 GET /api/v2/trace 投影。
//
// 边界：只起在 127.0.0.1 的随机高位端口，用临时目录与临时 SQLite；不碰 8765/59431，
// 不读正式库、不联网（假 provider 只监听回环，证书自签）。
import assert from 'node:assert/strict';
import {spawn, spawnSync} from 'node:child_process';
import {once} from 'node:events';
import {
  mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync,
} from 'node:fs';
import {createServer} from 'node:https';
import {createServer as createNetServer} from 'node:net';
import {createInterface} from 'node:readline';
import {join, resolve} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {test} from 'node:test';
import {fileURLToPath} from 'node:url';
import {ConversationApplication} from '../src/application/conversations.mjs';
import {Store} from '../src/infrastructure/store.mjs';

const project = realpathSync(fileURLToPath(new URL('../', import.meta.url)));
const target = resolve(process.env.TRACE_TARGET_DIR || join(project, 'tmp/trace-target'));
const schema = JSON.parse(readFileSync(join(project, 'contracts/trace.schema.json'), 'utf8'));
const allowed = new Set(Object.keys(schema.$defs.event.properties));
const required = schema.$defs.event.required;
const errorCodes = new Set(schema.$defs.event.properties.code.enum);
const SECRET = 'sk-traceE2E0123456789abcdef';
const MARKER = `SECRET_MARKER_${SECRET}`;
const KINDS = ['run_started', 'tool_started', 'tool_finished', 'tool_started', 'tool_failed',
  'tool_started', 'tool_finished', 'run_finished'];

function build() {
  if (process.env.TRACE_SKIP_BUILD === '1') return;
  const cargo = process.env.CARGO || join(process.env.HOME, '.cargo/bin/cargo');
  for (const crate of ['r5-sealed-api', 'team-runtime-host', 'sqlite-manual-dispatch']) {
    const result = spawnSync(cargo, ['build', '--offline', '--locked', '--manifest-path',
      join(project, `src/prototypes/${crate}/Cargo.toml`), '--target-dir', target],
    {cwd: project, encoding: 'utf8', timeout: 300_000});
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
  }
}

const binary = name => join(target, 'debug', `teamharness-${name}`);

async function freePort() {
  const listener = createNetServer();
  listener.listen(0, '127.0.0.1');
  await once(listener, 'listening');
  const {port} = listener.address();
  await new Promise(done => listener.close(done));
  return port;
}

function cleanSidecars(file) {
  const db = new DatabaseSync(file);
  try { db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get(); } finally { db.close(); }
  for (const suffix of ['-wal', '-shm']) rmSync(file + suffix, {force: true});
}

function traceRows(file) {
  const db = new DatabaseSync(file, {readOnly: true});
  try {
    return db.prepare('SELECT seq, event FROM runtime_trace ORDER BY seq').all()
      .map(row => ({seq: Number(row.seq), ...JSON.parse(row.event)}));
  } finally { db.close(); }
}

function seed(database, settings) {
  const store = new Store(database);
  try {
    const app = new ConversationApplication(store, settings, {
      databasePath: database, presets: {A: 'fake'}, profiles: {fake: settings},
      defaultProfile: 'fake', participants: ['A'],
    });
    app.closeConversations();
  } finally { store.close(); }
}

function spawnServer({port, database, config, web, key, cert}) {
  // 宿主以快照方式校验写者库；Node/WAL 留下的 sidecar 必须先 checkpoint 清掉。
  cleanSidecars(database);
  const child = spawn(binary('r5-sealed-api'), ['serve-operations', '--approve-write-root',
    database, config, web, String(port), binary('team-runtime-host'), binary('sqlite-manual-dispatch'),
    '--pi-node', realpathSync(process.execPath)], {
    cwd: project,
    env: {...process.env, TRACE_FAKE_KEY: key, NODE_EXTRA_CA_CERTS: cert,
      TEAMHARNESS_FIXTURE_EXIT_ON_STDIN_EOF: '1'},
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const lines = createInterface({input: child.stdout});
  let stderr = '';
  child.stderr.on('data', chunk => { stderr += chunk; });
  return {child, lines, exited: once(child, 'close'), stderr: () => stderr};
}

async function ready(server) {
  const line = await Promise.race([once(server.lines, 'line'), server.exited.then(() => null)]);
  assert(line, server.stderr());
  return `http://${JSON.parse(line[0]).address}`;
}

async function stop(server) {
  if (server.child.exitCode !== null || server.child.signalCode !== null) {
    await server.exited;
    return;
  }
  server.child.stdin.end();
  const guard = setTimeout(() => server.child.kill(), 5000);
  try { assert.equal((await server.exited)[0], 0, server.stderr()); } finally { clearTimeout(guard); }
}

// 假 provider：turn 1 成功工具、turn 2 参数非法工具、turn 3 收尾；绝不真调模型。
function fakeProvider(cert, key, errors, calls) {
  const frame = (delta, finish) => `data: ${JSON.stringify({choices: [{index: 0, delta, finish_reason: finish}]})}\n\n`;
  return createServer({key: readFileSync(cert.key), cert: readFileSync(cert.cert)}, async (request, response) => {
    try {
      let raw = '';
      for await (const chunk of request) raw += chunk;
      const body = JSON.parse(raw);
      assert.equal(request.url, '/v1/chat/completions');
      assert.equal(request.headers.authorization, `Bearer ${key}`);
      assert.equal(body.stream, true);
      calls.push(body.model);
      // 第二轮专门演一次供应商 401：run 本身失败、错误码落到 run_failed。
      if (JSON.stringify(body.messages).includes('FORCE_PROVIDER_401')) {
        response.writeHead(401, {'Content-Type': 'application/json'});
        response.end(JSON.stringify({error: {message: 'synthetic provider 401'}}));
        return;
      }
      const turn = body.messages.filter(message => message.role === 'tool').length + 1;
      const [name, args, id] = turn === 1 ? ['read', {path: 'secret.txt'}, 'trace-1']
        : turn === 2 ? ['read', {path: ''}, 'trace-2']
          : turn === 3 ? ['stop_working', {action: 'stop', reason: 'done'}, 'trace-3']
            : [undefined, undefined, undefined];
      if (!name) throw new Error(`unexpected provider turn ${turn}`);
      response.writeHead(200, {'Content-Type': 'text/event-stream'});
      response.end(frame({tool_calls: [{index: 0, id, type: 'function',
        function: {name, arguments: JSON.stringify(args)}}]}, null) + frame({}, 'tool_calls') + 'data: [DONE]\n\n');
    } catch (error) {
      errors.push(error.message);
      response.destroy();
    }
  });
}

function assertShape(event, label) {
  for (const field of Object.keys(event)) assert(allowed.has(field), `${label}: 多余字段 ${field}`);
  for (const field of required) assert(Object.hasOwn(event, field), `${label}: 缺少字段 ${field}`);
  assert(Number.isSafeInteger(event.seq) && event.seq >= 1, `${label}: seq`);
  assert(Number.isSafeInteger(event.at) && event.at >= 0, `${label}: at`);
}

test('Rust 宿主把 run/step 写进 runtime_trace，读接口与重开均自洽', {timeout: 300_000}, async () => {
  build();
  const work = mkdtempSync(join(project, 'tmp/trace-accept-'));
  const workspace = join(work, 'workspace');
  const web = join(work, 'web');
  mkdirSync(workspace);
  mkdirSync(web);
  writeFileSync(join(web, 'index.html'), '<title>trace</title>');
  writeFileSync(join(workspace, 'secret.txt'), `private file body ${MARKER}\n`);
  const database = join(work, 'harness.sqlite');
  const config = join(work, 'config.json');
  const provider = await freePort();
  const openssl = spawnSync('openssl', ['req', '-x509', '-nodes', '-newkey', 'rsa:2048', '-days', '1',
    '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1',
    '-keyout', join(work, 'key.pem'), '-out', join(work, 'cert.pem')], {encoding: 'utf8', timeout: 20_000});
  assert.ifError(openssl.error);
  assert.equal(openssl.status, 0, openssl.stderr);
  const settings = {
    provider_id: 'trace-fake', base_url: `https://127.0.0.1:${provider}/v1`,
    api: 'openai-chat-completions', model: 'trace-fake', credential_ref: 'env:TRACE_FAKE_KEY',
    system_prompt: '运行轨迹验收', workspace, timeout_ms: 20_000, max_output: 1024,
    max_turns: 8, max_context_chars: 60_000, retries: 0, network: true, tools: ['read'],
  };
  writeFileSync(config, `${JSON.stringify({active: 'fake', agent_presets: {A: 'fake'},
    harness_system_prompt: {prompt: '运行轨迹验收', version: 1, source: 'runtime-trace-rust'},
    profiles: {fake: settings}}, null, 2)}\n`);
  seed(database, settings);
  const errors = [];
  const calls = [];
  const providerServer = fakeProvider({key: join(work, 'key.pem'), cert: join(work, 'cert.pem')},
    'synthetic-trace-key', errors, calls);
  providerServer.listen(provider, '127.0.0.1');
  await once(providerServer, 'listening');

  let server;
  let reopened;
  let passed = false;
  let history;
  let runId = '';
  try {
    server = spawnServer({port: await freePort(), database, config, web, key: 'synthetic-trace-key',
      cert: join(work, 'cert.pem')});
    const base = await ready(server);
    const response = await fetch(`${base}/api/v2/run`, {method: 'POST',
      signal: AbortSignal.timeout(60_000), headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({agent: 'A', prompt: `跑一轮 ${MARKER}`})});
    assert.equal(response.status, 200, await response.clone().text());
    const receipt = await response.json();
    assert.equal(receipt.status, 'ended', `${JSON.stringify(receipt)}\n${server.stderr()}`);
    assert.deepEqual(errors, [], server.stderr());

    // ① 库内行：类型、字段、run 与 step 的因果链、错误码。
    const rows = traceRows(database);
    assert.deepEqual(rows.map(event => event.kind), KINDS, server.stderr());
    assert.deepEqual(rows.map(event => event.seq), [1, 2, 3, 4, 5, 6, 7, 8]);
    rows.forEach((event, index) => assertShape(event, `row ${index + 1}`));
    rows.forEach((event, index) => {
      assert.equal(event.agent_id, 'A');
      if (event.code !== undefined) assert(errorCodes.has(event.code), `非法错误码 ${event.code}`);
      if (index > 0) assert(rows[index - 1].at <= event.at, 'at 必须单调');
    });
    const [root, firstStart, firstEnd, secondStart, secondEnd, stopStart, stopEnd, end] = rows;
    assert(rows.every(event => event.run_id === root.run_id));
    runId = root.run_id;
    assert.equal(root.step_id, root.run_id);
    assert.equal(root.parent_step_id, null);
    for (const step of [firstStart, secondStart, stopStart]) {
      assert.equal(step.parent_step_id, root.run_id);
    }
    assert.equal(firstStart.tool_name, 'read');
    assert.equal(secondStart.tool_name, 'read');
    assert.equal(stopStart.tool_name, 'stop_working');
    assert.equal(firstStart.step_id, firstEnd.step_id);
    assert.equal(secondStart.step_id, secondEnd.step_id);
    assert.equal(stopStart.step_id, stopEnd.step_id);
    assert.equal(new Set([firstStart.step_id, secondStart.step_id, stopStart.step_id]).size, 3);
    assert.equal(firstEnd.kind, 'tool_finished');
    assert.equal(firstEnd.code, undefined);
    assert.equal(secondEnd.kind, 'tool_failed');
    assert.equal(secondEnd.code, 'invalid_tool_arguments');
    assert.equal(stopEnd.kind, 'tool_finished');
    assert.equal(stopEnd.code, undefined);
    assert.equal(end.kind, 'run_finished');
    assert.equal(end.step_id, root.run_id);
    assert.equal(end.code, undefined);
    console.log(`PASS rows ${rows.map(event => `${event.seq}:${event.kind}${event.code ? `(${event.code})` : ''}`).join(' ')}`);
    console.log(`PASS chain run=${root.run_id} steps=${firstStart.step_id},${secondStart.step_id},${stopStart.step_id}`);
    // ③ 脱敏：库内任何一行都不出现合成密钥或提示词标记。
    assert(!JSON.stringify(rows).includes(SECRET));
    assert(!JSON.stringify(rows).includes(MARKER));

    // ② GET /api/v2/trace：形状与前端 TraceEvent 契约一致。
    const traceResponse = await fetch(`${base}/api/v2/trace?recent=1&limit=200`,
      {signal: AbortSignal.timeout(10_000)});
    assert.equal(traceResponse.status, 200, await traceResponse.clone().text());
    history = await traceResponse.json();
    assert.deepEqual(Object.keys(history).sort(), ['events', 'next_cursor']);
    assert.equal(history.next_cursor, 8);
    assert.deepEqual(history.events.map(event => event.seq), [1, 2, 3, 4, 5, 6, 7, 8]);
    assert.deepEqual(history.events.map(event => event.kind), KINDS);
    history.events.forEach((event, index) => assertShape(event, `projection ${index + 1}`));
    for (const event of history.events) assert.equal(event.agent_id, 'A');
    assert(!JSON.stringify(history).includes(SECRET));
    const page = await fetch(`${base}/api/v2/trace?after=2&limit=2`, {signal: AbortSignal.timeout(10_000)});
    assert.equal(page.status, 200);
    assert.deepEqual((await page.json()).events.map(event => event.seq), [3, 4]);
    assert.deepEqual(traceRows(database), history.events);

    // run 失败码：供应商 401 → run_failed(provider_error)，与上一条 run 各自成链。
    const denied = await fetch(`${base}/api/v2/run`, {method: 'POST',
      signal: AbortSignal.timeout(60_000), headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({agent: 'A', prompt: 'FORCE_PROVIDER_401'})});
    assert.equal(denied.status, 200, await denied.clone().text());
    const deniedReceipt = await denied.json();
    assert.equal(deniedReceipt.status, 'error', `${JSON.stringify(deniedReceipt)}
${server.stderr()}`);
    assert.match(deniedReceipt.error, /http_401/);
    const all = traceRows(database);
    assert.equal(all.length, 10);
    assert.deepEqual(all.slice(8).map(event => event.kind), ['run_started', 'run_failed']);
    assert.equal(all[9].code, 'provider_error');
    assert.equal(all[8].step_id, all[8].run_id);
    assert.equal(all[9].step_id, all[8].run_id);
    assert.notEqual(all[8].run_id, runId);
    assert(!JSON.stringify(all).includes(SECRET));
    history = await (await fetch(`${base}/api/v2/trace?recent=1&limit=200`,
      {signal: AbortSignal.timeout(10_000)})).json();
    assert.equal(history.next_cursor, 10);
    assert.deepEqual(history.events.map(event => event.seq), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    console.log(`PASS failure run=${all[8].run_id} kind=${all[9].kind} code=${all[9].code}`);
    console.log(`PASS projection next_cursor=${history.next_cursor} events=${history.events.length} fields=${Object.keys(history.events[0]).join(',')}`);
    assert.deepEqual(traceRows(database), history.events);

    // ④ 重开宿主：历史行仍可读、不重复写。
    await stop(server);
    server = undefined;
    const persisted = traceRows(database);
    assert.equal(persisted.length, 10);
    reopened = spawnServer({port: await freePort(), database, config, web, key: 'synthetic-trace-key',
      cert: join(work, 'cert.pem')});
    const address = await ready(reopened);
    const again = await fetch(`${address}/api/v2/trace?recent=1&limit=200`,
      {signal: AbortSignal.timeout(10_000)});
    assert.equal(again.status, 200, await again.clone().text());
    assert.deepEqual(await again.json(), history);
    assert.equal(traceRows(database).length, 10);
    console.log(`PASS reopen rows=${persisted.length}->${traceRows(database).length} secret_absent=true`);
    passed = true;
  } finally {
    try {
      if (server) await stop(server);
      if (reopened) await stop(reopened);
    } finally {
      providerServer.closeAllConnections();
      await new Promise(done => providerServer.close(done));
      if (passed && process.env.TRACE_KEEP !== '1') rmSync(work, {recursive: true, force: true});
    }
  }
  assert.deepEqual(errors, []);
  assert.equal(calls.length, 4);
  console.log(`PASS kinds ${KINDS.join(',')}`);
  console.log(`PASS run_id ${runId}`);
});
