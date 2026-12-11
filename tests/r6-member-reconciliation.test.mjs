// R6 成员一致性回归：上游删了，下游必须消失。
//
// 有效成员 = config 预设 ∪ Agent 库里的 id ∪ 本会话历史绑定且版本存在。
// 覆盖：单失效成员、mixed 成员、无效派发 unknown_member、空会话可打开、
// 库内 Agent 经 /add_agent 加入（大小写规范名）以及 sample 假 provider 正常运行。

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
import {Ledger} from '../src/infrastructure/ledger.mjs';
import {SqliteDispatch} from '../src/infrastructure/sqlite-dispatch.mjs';
import {Store} from '../src/infrastructure/store.mjs';

const root = realpathSync(fileURLToPath(new URL('../', import.meta.url)));
const build = resolve(root, process.env.R6_ROSTER_BUILD ?? 'tmp/cas-target');
const binary = name => join(build, 'debug', `teamharness-${name}`);
const cargo = process.env.CARGO ?? join(process.env.HOME, '.cargo/bin/cargo');

buildCrates();

function buildCrates() {
  for (const crate of ['team-runtime-host', 'sqlite-manual-dispatch', 'r5-sealed-api']) {
    const result = spawnSync(cargo, ['build', '--offline', '--locked', '--target-dir', build,
      '--manifest-path', `src/prototypes/${crate}/Cargo.toml`], {cwd: root, encoding: 'utf8', timeout: 300_000});
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
  }
}

function profile(workspace, baseUrl = 'https://example.invalid/v1', network = false) {
  return {
    provider_id: 'r6-roster', base_url: baseUrl, api: 'openai-chat-completions', model: 'r6-local',
    credential_ref: 'env:R6_ROSTER_KEY', system_prompt: 'R6 roster fixture',
    workspace, timeout_ms: 15000, max_output: 1024, max_turns: 4, max_context_chars: 60000,
    retries: 0, network, tools: [],
  };
}

function fixture(name, {participants = [], presets = {sample: 'local'}, agents, library = []} = {}) {
  const directory = mkdtempSync(join(root, `tmp/r6-roster-${name}-`));
  const runtime = join(directory, 'case.r5-runtime');
  const workspace = join(directory, 'workspace');
  mkdirSync(runtime);
  mkdirSync(workspace);
  const database = join(runtime, 'root.manual-dispatch-fixture.sqlite');
  const configFile = join(runtime, 'fixture-config.json');
  writeFileSync(configFile, JSON.stringify({active: 'local', agent_presets: presets,
    profiles: {local: profile(workspace)}}));
  const store = new Store(database);
  try {
    store.put('fixture:rust-r4-recovery-team', 'fixture');
    store.put('fixture:r5-runtime-writer', true);
    new Ledger(store, {teamId: 'fixture', participants});
    new SqliteDispatch(store);
    if (agents !== undefined) store.put('conversation-config:default', {agents, workspace_prompt: {}});
    for (const record of library) store.put(`agent-library:${record.id}:${record.version}`, record);
  } finally { store.close(); }
  const checkpoint = new DatabaseSync(database);
  try { checkpoint.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get(); } finally { checkpoint.close(); }
  for (const suffix of ['-wal', '-shm', '-journal']) rmSync(`${database}${suffix}`, {force: true});
  return {directory, runtime, workspace, database, configFile};
}

async function launch(fix) {
  const child = spawn(binary('r5-sealed-api'), ['serve-runtime', fix.database,
    binary('team-runtime-host'), binary('sqlite-manual-dispatch')], {
    cwd: root, stdio: ['pipe', 'pipe', 'pipe'],
    env: {...process.env, TEAMHARNESS_FIXTURE_EXIT_ON_STDIN_EOF: '1'},
  });
  child.stdin.on('error', () => {});
  const exited = once(child, 'close');
  let stderr = '';
  child.stderr.on('data', chunk => { stderr += chunk; });
  const output = createInterface({input: child.stdout});
  const ready = await Promise.race([once(output, 'line').then(([line]) => line),
    exited.then(() => { throw new Error(stderr || 'candidate exited before ready'); })]);
  const {address} = JSON.parse(ready);
  assert.match(address, /^127\.0\.0\.1:\d+$/);
  let closed;
  const close = () => closed ??= (async () => {
    child.stdin.end();
    const guard = setTimeout(() => child.kill('SIGKILL'), 5000);
    try { await exited; } finally { clearTimeout(guard); output.close(); }
  })();
  const request = async (method, path, body) => {
    const response = await fetch(`http://${address}${path}`, {method, signal: AbortSignal.timeout(10000),
      ...(body === undefined ? {} : {headers: {'content-type': 'application/json'}, body: JSON.stringify(body)})});
    return {status: response.status, body: await response.json()};
  };
  return {address, request, close, stderr: () => stderr,
    get: path => request('GET', path), post: (path, body) => request('POST', path, body)};
}

function rows(database, sql, ...args) {
  const db = new DatabaseSync(`file:${database}?mode=ro`, {readOnly: true});
  try { return db.prepare(sql).all(...args); } finally { db.close(); }
}

function roster(database) {
  return rows(database, 'SELECT agent FROM ledger_roster WHERE team_id=? AND active=1 ORDER BY agent', 'fixture')
    .map(row => row.agent);
}

function configAgents(database) {
  const row = rows(database, "SELECT value FROM records WHERE key='conversation-config:default'")[0];
  return row ? JSON.parse(row.value).agents : null;
}

function removalNotes(database) {
  return rows(database, "SELECT summary FROM stream WHERE kind='system' AND summary LIKE '%已从本会话移除%' ORDER BY seq")
    .map(row => row.summary);
}

test('① 只剩失效成员：打开即移除并写 system 流，空会话保留', {timeout: 60_000}, async () => {
  const fix = fixture('single-invalid', {participants: ['A'], agents: ['A']});
  const server = await launch(fix);
  try {
    assert.deepEqual(roster(fix.database), []);
    assert.deepEqual(configAgents(fix.database), []);
    assert.deepEqual(removalNotes(fix.database), ['成员 A 已不在 Agent 配置中，已从本会话移除']);
    const state = await server.get('/api/v2/conversations/default/state');
    assert.equal(state.status, 200, JSON.stringify(state.body));
    assert.deepEqual(state.body.participants, []);
    const config = await server.get('/api/v2/conversations/default/config');
    assert.equal(config.status, 200, JSON.stringify(config.body));
    assert.deepEqual(config.body.agents, []);
    assert.deepEqual(config.body.roster, []);
    assert(rows(fix.database, "SELECT summary FROM stream WHERE kind='system'").some(
      row => row.summary === '本会话暂无成员，请用 /add_agent 添加'));
  } finally { await server.close(); }
});

test('② sample + 失效成员：只移除 A，sample 保留', {timeout: 60_000}, async () => {
  const fix = fixture('mixed', {participants: ['sample', 'A'], agents: ['sample', 'A']});
  const server = await launch(fix);
  try {
    assert.deepEqual(roster(fix.database), ['sample']);
    assert.deepEqual(configAgents(fix.database), ['sample']);
    assert.deepEqual(removalNotes(fix.database), ['成员 A 已不在 Agent 配置中，已从本会话移除']);
    const state = await server.get('/api/v2/conversations/default/state');
    assert.equal(state.status, 200, JSON.stringify(state.body));
    assert.deepEqual(state.body.participants, ['sample']);
  } finally { await server.close(); }
});

test('③ 无效成员派发被拒 unknown_member，且不进 needs_check', {timeout: 60_000}, async () => {
  const fix = fixture('dispatch-invalid', {participants: ['A'], agents: ['A']});
  const server = await launch(fix);
  try {
    const run = await server.post('/api/v2/conversations/default/run', {agent: 'A', prompt: 'should not run'});
    assert.equal(run.status, 400, JSON.stringify(run.body));
    assert.equal(run.body.error, 'unknown_member');
    assert.match(run.body.message, /A/);
    const dispatches = rows(fix.database, 'SELECT status FROM team_dispatch ORDER BY id');
    assert.deepEqual(dispatches, []);
    const state = await server.get('/api/v2/conversations/default/state');
    assert.deepEqual(state.body.dispatch_needs_check, []);
  } finally { await server.close(); }
});

test('④ 空成员会话正常打开、不崩', {timeout: 60_000}, async () => {
  const fix = fixture('empty', {participants: [], agents: []});
  const server = await launch(fix);
  try {
    const state = await server.get('/api/v2/conversations/default/state');
    assert.equal(state.status, 200, JSON.stringify(state.body));
    assert.deepEqual(state.body.participants, []);
    assert.deepEqual(state.body.agents, []);
    const listed = await server.post('/api/v2/conversations/default/chat', {text: '/list_agent'});
    assert.equal(listed.status, 200, JSON.stringify(listed.body));
    assert.deepEqual(listed.body.participants, []);
  } finally { await server.close(); }
});

test('⑥ 库内 Agent 可通过 /add_agent 加入并回显规范名，重开后仍有效', {timeout: 60_000}, async () => {
  const fix = fixture('library', {participants: [], library: [
    {id: 'Fuhua', version: 1, profile: 'local', prompt: '库内 Agent'},
  ]});
  const first = await launch(fix);
  try {
    const added = await first.post('/api/v2/conversations/default/chat', {text: '/add_agent @fuhua'});
    assert.equal(added.status, 200, JSON.stringify(added.body));
    assert.deepEqual(added.body.agents, ['Fuhua']);
    assert.deepEqual(added.body.participants, ['Fuhua']);
    assert.deepEqual(roster(fix.database), ['Fuhua']);
    const created = await first.post('/api/v2/conversations', {title: '库内会话', agents: ['Fuhua']});
    assert.equal(created.status, 200, JSON.stringify(created.body));
    assert.match(created.body.id, /^[0-9a-f-]{36}$/);
    const createdState = await first.get(`/api/v2/conversations/${created.body.id}/state`);
    assert.equal(createdState.status, 200, JSON.stringify(createdState.body));
    assert.deepEqual(createdState.body.participants, ['Fuhua']);
  } finally { await first.close(); }
  const reopened = await launch(fix);
  try {
    const listed = await reopened.post('/api/v2/conversations/default/chat', {text: '/list_agent'});
    assert.equal(listed.status, 200, JSON.stringify(listed.body));
    assert.deepEqual(listed.body.participants, ['Fuhua']);
  } finally { await reopened.close(); }
});

test('⑤ sample 成员在假 provider 下正常运行', {timeout: 120_000}, async () => {
  const directory = mkdtempSync(join(root, 'tmp/r6-roster-sample-'));
  const workspace = join(directory, 'workspace');
  const web = join(directory, 'web');
  mkdirSync(workspace);
  mkdirSync(web);
  writeFileSync(join(web, 'index.html'), '<title>r6 roster</title>');
  const cert = join(directory, 'cert.pem');
  const key = join(directory, 'key.pem');
  const tls = spawnSync('openssl', ['req', '-x509', '-nodes', '-newkey', 'rsa:2048', '-days', '1',
    '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1', '-keyout', key, '-out', cert],
  {encoding: 'utf8', timeout: 15000});
  assert.ifError(tls.error);
  assert.equal(tls.status, 0, tls.stderr);
  const calls = [];
  const gateway = createHttpsServer({cert: readFileSync(cert), key: readFileSync(key)}, async (request, response) => {
    let raw = '';
    for await (const chunk of request) raw += chunk;
    calls.push(JSON.parse(raw));
    response.writeHead(200, {'Content-Type': 'text/event-stream'});
    response.end(`data: ${JSON.stringify({choices: [{index: 0, delta: {content: 'R6_SAMPLE_OK'},
      finish_reason: 'stop'}]})}\n\n` + 'data: [DONE]\n\n');
  });
  gateway.listen(0, '127.0.0.1');
  await once(gateway, 'listening');
  try {
    const baseUrl = `https://127.0.0.1:${gateway.address().port}/v1`;
    const config = join(directory, 'config.json');
    writeFileSync(config, JSON.stringify({active: 'local', agent_presets: {sample: 'local'},
      profiles: {local: profile(workspace, baseUrl, true)}}));
    const database = join(directory, 'harness.sqlite');
    const store = new Store(database);
    try {
      store.put('fixture:rust-r4-recovery-team', 'default');
      new Ledger(store, {teamId: 'default', participants: ['sample']});
      new SqliteDispatch(store);
    } finally { store.close(); }
    const checkpoint = new DatabaseSync(database);
    try { checkpoint.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get(); } finally { checkpoint.close(); }
    for (const suffix of ['-wal', '-shm', '-journal']) rmSync(`${database}${suffix}`, {force: true});
    const port = await reservePort();
    const service = spawn(binary('r5-sealed-api'), ['serve-operations', '--approve-write-root',
      database, config, web, String(port), binary('team-runtime-host'), binary('sqlite-manual-dispatch'),
      '--pi-node', realpathSync(process.execPath)], {
      cwd: root, stdio: ['pipe', 'pipe', 'pipe'],
      env: {...process.env, NODE_EXTRA_CA_CERTS: cert, R6_ROSTER_KEY: 'r6-synthetic',
        NODE_NO_WARNINGS: '1', TEAMHARNESS_FIXTURE_EXIT_ON_STDIN_EOF: '1'},
    });
    const exited = once(service, 'close');
    const lines = createInterface({input: service.stdout});
    let stderr = '';
    service.stderr.on('data', chunk => { stderr += chunk; });
    let closed;
    const close = () => closed ??= (async () => {
      service.stdin.end();
      const guard = setTimeout(() => service.kill('SIGKILL'), 5000);
      try { await exited; } finally { clearTimeout(guard); }
    })();
    try {
      const ready = await Promise.race([once(lines, 'line').then(([line]) => line),
        exited.then(() => { throw new Error(stderr || 'service exited before ready'); })]);
      assert.equal(JSON.parse(ready).address, `127.0.0.1:${port}`);
      const run = await fetch(`http://127.0.0.1:${port}/api/v2/conversations/default/run`, {
        method: 'POST', headers: {'content-type': 'application/json'},
        body: JSON.stringify({agent: 'sample', prompt: 'R6-SAMPLE hello'}), signal: AbortSignal.timeout(30000),
      });
      const body = await run.json();
      assert.equal(run.status, 200, JSON.stringify(body));
      assert.equal(body.agent, 'sample');
      assert.equal(body.status, 'ended', JSON.stringify(body));
      assert(calls.length > 0);
      const dispatch = rows(database, 'SELECT status FROM team_dispatch ORDER BY id');
      assert.equal(dispatch.length, 1);
      assert.equal(dispatch[0].status, 'finished');
      const state = await (await fetch(`http://127.0.0.1:${port}/api/v2/state`)).json();
      assert.deepEqual(state.participants, ['sample']);
      assert.deepEqual(state.dispatch_needs_check, []);
      assert.equal(stderr, '');
    } finally { await close(); lines?.close?.(); }
  } finally {
    gateway.closeAllConnections();
    await new Promise(done => gateway.close(done));
    rmSync(directory, {recursive: true, force: true});
  }
});

async function reservePort() {
  const server = createNetServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const {port} = server.address();
  await new Promise(done => server.close(done));
  return port;
}
