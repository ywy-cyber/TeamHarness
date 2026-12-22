// P9 会话工作区绑定：自足验收（只驱动 Rust 候选 + 假 provider）。
//
// 覆盖：
// ① 新建会话带 workspace → `.teamharness/`、`config.toml`、`workspace-prompts/` 三样都在，
//    config.toml 内容正确且二次初始化不覆盖；
// ② 不存在 / 相对 / 文件 / 符号链接 / 不可写目录 → 400 error:"workspace"；
// ③ /add_agent @X 后 `<ws>/.teamharness/workspace-prompts/X.md` 存在且为空，配置记相对路径；
// ④ 同会话已有该文件时不覆盖、不清空；
// ⑤ 派发时 read 工具的相对根是该会话 workspace；
// ⑥ 未设 workspace 的旧会话仍回退到 approve-write-root 的全局 workspace；
// ⑦ 不再读取 agent-role：绑定 v1，实际用 Agent 库最新版 v2 的模型与个人提示词。
//
// 用法：node --test tests/session-workspace.test.mjs
// 构建目录由 SW_BUILD 指定（默认 tmp/sw-target）。

import assert from 'node:assert/strict';
import {spawn, spawnSync} from 'node:child_process';
import {once} from 'node:events';
import {
  chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs';
import {createServer as createHttpsServer} from 'node:https';
import {createServer as createNetServer} from 'node:net';
import {join} from 'node:path';
import {createInterface} from 'node:readline';
import {DatabaseSync} from 'node:sqlite';
import {fileURLToPath} from 'node:url';
import test from 'node:test';
import {Ledger} from '../src/infrastructure/ledger.mjs';
import {SqliteDispatch} from '../src/infrastructure/sqlite-dispatch.mjs';
import {Store} from '../src/infrastructure/store.mjs';

const root = realpathSync(fileURLToPath(new URL('../', import.meta.url)));
const build = join(root, process.env.SW_BUILD ?? 'tmp/sw-target');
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
  const server = createNetServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const {port} = server.address();
  await new Promise(done => server.close(done));
  return port;
}

function providerConfig(workspace, baseUrl, models = {local: 'sw-base'}) {
  const profiles = Object.fromEntries(Object.entries(models).map(([name, model]) => [name,
    {provider: 'sw', model, system_prompt: 'SW_BASE', workspace, timeout_ms: 5000, max_output: 256}]));
  return {active: 'local', providers: {sw: {
    provider_id: 'sw', api: 'openai-chat-completions',
    base_url: baseUrl, credential_ref: 'env:SW_TEST_KEY', network: true,
  }}, profiles};
}

const workspaceAgent = (id, fields = {}) =>
  ({id, version: 1, profile: 'local', personal_prompt: '', tools: ['read'], ...fields});

function seedRoot(file, {participants = [], library = [], role = null} = {}) {
  const store = new Store(file);
  try {
    store.put('fixture:rust-r4-recovery-team', 'default');
    store.put('active-profile', 'local');
    store.put('conversation-permission', 'read-only');
    new Ledger(store, {teamId: 'default', participants});
    new SqliteDispatch(store);
    for (const record of library) store.put(`agent-library:${record.id}:${record.version}`, record);
    if (role) store.put('agent-role:A', role);
  } finally { store.close(); }
  const checkpoint = new DatabaseSync(file);
  try { checkpoint.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get(); } finally { checkpoint.close(); }
  for (const suffix of ['-wal', '-shm', '-journal']) rmSync(`${file}${suffix}`, {force: true});
}

async function startService({database, config, web, pi}) {
  const port = await freePort();
  const args = [binary('r5-sealed-api'), 'serve-operations', '--approve-write-root', database, config, web,
    String(port), binary('team-runtime-host'), binary('sqlite-manual-dispatch')];
  if (pi) args.push('--pi-node', realpathSync(process.execPath));
  const child = spawn(args[0], args.slice(1), {
    cwd: root, stdio: ['pipe', 'pipe', 'pipe'],
    env: {...process.env, SW_TEST_KEY: 'synthetic-sw-key', TEAMHARNESS_FIXTURE_EXIT_ON_STDIN_EOF: '1',
      ...(pi?.env ?? {})},
  });
  const exit = once(child, 'close');
  let stderr = '';
  child.stderr.on('data', chunk => { stderr += chunk; });
  const lines = createInterface({input: child.stdout});
  const ready = await Promise.race([once(lines, 'line').then(([line]) => line),
    exit.then(() => { throw new Error(stderr || 'service exited before ready'); })]);
  assert.equal(JSON.parse(ready).address, `127.0.0.1:${port}`);
  const request = async (method, path, body) => {
    const response = await fetch(`http://127.0.0.1:${port}/api/v2${path}`, {
      method, headers: body === undefined ? undefined : {'content-type': 'application/json'},
      body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(30_000),
    });
    const text = await response.text();
    return {status: response.status, body: text ? JSON.parse(text) : null, text, address: `127.0.0.1:${port}`};
  };
  const stop = async () => {
    child.stdin.end();
    const guard = setTimeout(() => child.kill('SIGKILL'), 5_000);
    try { assert.equal((await exit)[0], 0, stderr); } finally { clearTimeout(guard); lines.close(); }
  };
  return {port, request, stop, stderr: () => stderr};
}

test('P9 ①③④ 工作区结构与 /add_agent 空提示词', {timeout: 180_000}, async context => {
  const work = mkdtempSync(join(root, 'tmp/sw-structure-'));
  const globalWorkspace = join(work, 'global');
  const workspace = join(work, 'session-ws');
  mkdirSync(globalWorkspace);
  mkdirSync(workspace);
  writeFileSync(join(workspace, 'probe.txt'), 'SW_SESSION_ROOT');
  writeFileSync(join(globalWorkspace, 'probe.txt'), 'SW_GLOBAL_ROOT');
  const web = join(work, 'web');
  mkdirSync(web);
  writeFileSync(join(web, 'index.html'), '<title>sw</title>');
  const config = join(work, 'online.json');
  writeFileSync(config, JSON.stringify(providerConfig(globalWorkspace, 'https://127.0.0.1:1/v1')));
  const database = join(work, 'harness.sqlite');
  seedRoot(database, {library: [workspaceAgent('A'), workspaceAgent('B')]});

  let service;
  context.after(async () => {
    try { await service?.stop(); } finally { rmSync(work, {recursive: true, force: true}); }
  });
  service = await startService({database, config, web, pi: true});

  // ① 新建会话带 workspace。
  const created = await service.request('POST', '/conversations',
    {title: '工作区会话', agents: ['A'], workspace});
  assert.equal(created.status, 200, created.text);
  const session = `/conversations/${created.body.id}`;
  const configToml = join(workspace, '.teamharness', 'config.toml');
  assert.equal(readFileSync(configToml, 'utf8'), `[workspace]\npath = "${workspace}"\n`);
  assert.ok(readFileSync(join(workspace, '.teamharness', 'workspace-prompts', 'A.md'), 'utf8') === '');
  let firstView = (await service.request('GET', `${session}/config`)).body;
  assert.equal(firstView.workspace, workspace);
  assert.deepEqual(firstView.workspace_prompt, {A: '.teamharness/workspace-prompts/A.md'});
  assert.equal(firstView.workspace_prompt_text.A, '');
  assert.deepEqual(firstView.workspace_prompt_errors, {});
  // ① 二次初始化同目录：config.toml 已存在绝不覆盖。
  writeFileSync(configToml, 'sentinel\n');
  const again = await service.request('POST', '/conversations',
    {title: '同一工作区', agents: ['B'], workspace});
  assert.equal(again.status, 200, again.text);
  assert.equal(readFileSync(configToml, 'utf8'), 'sentinel\n');
  assert.equal(readFileSync(join(workspace, '.teamharness', 'workspace-prompts/B.md'), 'utf8'), '');

  // ① 缺省 workspace = 当前工程根（运维配置里的唯一 workspace）。
  const fallback = await service.request('POST', '/conversations', {title: '缺省工作区', agents: ['A']});
  assert.equal(fallback.status, 200, fallback.text);
  const fallbackView = (await service.request('GET', `/conversations/${fallback.body.id}/config`)).body;
  assert.equal(fallbackView.workspace, globalWorkspace);
  assert.equal(readFileSync(join(globalWorkspace, '.teamharness', 'config.toml'), 'utf8'),
    `[workspace]\npath = "${globalWorkspace}"\n`);

  // ③ /add_agent @B 之后 B.md 存在且为空，配置记相对路径。
  const added = await service.request('POST', `${session}/chat`, {text: '/add_agent @B'});
  assert.equal(added.status, 200, added.text);
  const promptB = join(workspace, '.teamharness', 'workspace-prompts/B.md');
  assert.equal(readFileSync(promptB, 'utf8'), '');
  let view = (await service.request('GET', `${session}/config`)).body;
  assert.equal(view.workspace_prompt.B, '.teamharness/workspace-prompts/B.md');
  const command = text => service.request('POST', `${session}/chat`, {text});
  const promptPath = `${session}/agents/B/workspace-prompt`;
  const readRole = async () => (await service.request('GET', promptPath)).body;
  assert.notEqual((await command('/compact')).status, 200);
  assert.notEqual((await command('/compact @A @missing')).status, 200);
  const compact = await command('/compact @B，@A, @B');
  assert.equal(compact.status, 200, compact.text);
  assert.equal(compact.body.dispatched, false);
  assert.deepEqual(compact.body.results, [{agent:'B', status:'not_needed'}, {agent:'A', status:'not_needed'}]);
  const afterCompact = (await service.request('GET', `${session}/state`)).body;
  assert.deepEqual(afterCompact.stream.filter(entry => entry.ref_id === 'compact').map(entry => entry.summary),
    ['@B 暂无可压缩的历史，未创建检查点', '@A 暂无可压缩的历史，未创建检查点']);
  const preview = (await service.request('GET', `${session}/agents/A/context`)).body;
  assert.ok(Array.isArray(preview.messages));
  assert.doesNotMatch(JSON.stringify(preview.messages), /暂无可压缩的历史/);
  assert.equal((await command('/commander_permission @A')).status, 200);
  assert.deepEqual((await command('/commander_permission @B')).body.commanders, ['A','B']);
  assert.match((await readRole()).fixed, /@A、@B.*\n你具有指挥官权限/);
  assert.notEqual((await command('/commander_permission revoke @A @missing')).status, 200);
  assert.deepEqual((await command('/commander_permission')).body.commanders, ['A','B']);
  assert.deepEqual((await command('/commander_permission revoke @A')).body.commanders, ['B']);
  assert.equal((await service.request('PATCH',promptPath,{content:'复核交付',expected_version:0})).status,200);
  assert.notEqual((await service.request('PATCH',promptPath,{content:'过期',expected_version:0})).status,200);
  assert.equal((await readRole()).content,'复核交付');
  const separate = await service.request('GET',`/conversations/${again.body.id}/agents/B/workspace-prompt`);
  assert.equal(separate.body.content,'');
  assert.deepEqual(separate.body.commanders,[]);

  // ④ 已有文件不清空：写内容 → 移除再添加 → 内容仍在。
  writeFileSync(promptB, 'AUTHORED_BY_AGENT');
  assert.equal((await service.request('POST', `${session}/chat`, {text: '/remove_agent @B'})).status, 200);
  assert.equal((await service.request('POST', `${session}/chat`, {text: '/add_agent @B'})).status, 200);
  assert.equal(readFileSync(promptB, 'utf8'), 'AUTHORED_BY_AGENT');
  assert.equal((await readRole()).content,'复核交付');
  assert.deepEqual((await readRole()).commanders,[]);
  view = (await service.request('GET', `${session}/config`)).body;
  assert.equal(view.workspace_prompt.B, '.teamharness/workspace-prompts/B.md');
  const stale = new DatabaseSync(`${database}.conversations/${created.body.id}.sqlite`);
  stale.exec(`INSERT INTO team_dispatch(generation,agent,context,status) VALUES(0,'OldName','{}','needs_check');
    DELETE FROM records WHERE key='conversation-permission'`);
  stale.close();
  assert.equal((await service.request('DELETE', session)).body.error, 'session_busy');
  assert.equal((await service.request('DELETE', '/conversations/default', {stop:true})).body.error, 'permission');
  const removed = await service.request('DELETE', session, {stop:true});
  assert.deepEqual(removed.body, {id:created.body.id, archived:true});
  assert.equal((await service.request('GET', `${session}/state`)).status, 404);
  const remaining = (await service.request('GET', '/conversations')).body.sessions.map(item => item.id);
  assert.ok(!remaining.includes(created.body.id) && remaining.includes(again.body.id));
  assert.equal(readFileSync(promptB, 'utf8'), 'AUTHORED_BY_AGENT');
  console.log('①③④ 结构/空提示词/不覆盖 通过');
});

test('P9 ② 不安全 workspace 一律 400 workspace', {timeout: 120_000}, async context => {
  const work = mkdtempSync(join(root, 'tmp/sw-invalid-'));
  const globalWorkspace = join(work, 'global');
  mkdirSync(globalWorkspace);
  const web = join(work, 'web');
  mkdirSync(web);
  writeFileSync(join(web, 'index.html'), '<title>sw</title>');
  const config = join(work, 'online.json');
  writeFileSync(config, JSON.stringify(providerConfig(globalWorkspace, 'https://127.0.0.1:1/v1')));
  const database = join(work, 'harness.sqlite');
  seedRoot(database, {library: [workspaceAgent('A')]});
  const readOnly = join(work, 'readonly');
  const filePath = join(work, 'not-a-directory.txt');
  mkdirSync(readOnly);
  writeFileSync(filePath, 'x');
  symlinkSync(readOnly, join(work, 'link'));

  let service;
  context.after(async () => {
    try { await service?.stop(); } finally {
      chmodSync(readOnly, 0o755);
      rmSync(work, {recursive: true, force: true});
    }
  });
  service = await startService({database, config, web, pi: true});

  chmodSync(readOnly, 0o555);
  const cases = [
    ['相对路径', 'relative/workspace'],
    ['不存在', join(work, 'missing')],
    ['文件而非目录', filePath],
    ['符号链接', join(work, 'link')],
    ['不可写目录', readOnly],
  ];
  for (const [name, path] of cases) {
    const reply = await service.request('POST', '/conversations',
      {title: `invalid-${name}`, agents: ['A'], workspace: path});
    assert.equal(reply.status, 400, `${name}: ${reply.text}`);
    assert.equal(reply.body.error, 'workspace', `${name}: ${reply.text}`);
    assert.ok(reply.body.message.length > 0);
    console.log(`② ${name} -> 400 ${reply.body.error}`);
  }
});

test('P9 ⑤⑥⑦ 派发根按会话 workspace、旧会话回退、agent-role 不参与解析', {timeout: 180_000}, async context => {
  const work = mkdtempSync(join(root, 'tmp/sw-runtime-'));
  const globalWorkspace = join(work, 'global');
  const sessionWorkspace = join(work, 'session-ws');
  mkdirSync(globalWorkspace);
  mkdirSync(sessionWorkspace);
  writeFileSync(join(globalWorkspace, 'probe.txt'), 'SW_GLOBAL_ROOT');
  writeFileSync(join(sessionWorkspace, 'probe.txt'), 'SW_SESSION_ROOT');
  const web = join(work, 'web');
  mkdirSync(web);
  writeFileSync(join(web, 'index.html'), '<title>sw</title>');

  const key = join(work, 'key.pem');
  const cert = join(work, 'cert.pem');
  const generated = spawnSync('openssl', ['req', '-x509', '-nodes', '-newkey', 'rsa:2048', '-days', '1',
    '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1', '-keyout', key, '-out', cert],
  {encoding: 'utf8', timeout: 15_000});
  assert.ifError(generated.error);
  assert.equal(generated.status, 0, generated.stderr);

  const calls = [];
  const planned = [];
  const failures = [];
  const gateway = createHttpsServer({key: readFileSync(key), cert: readFileSync(cert)}, async (request, response) => {
    try {
      assert.equal(request.url, '/v1/chat/completions');
      let raw = '';
      for await (const chunk of request) raw += chunk;
      const body = JSON.parse(raw);
      calls.push(body);
      const completed = body.messages.filter(message => message.role === 'assistant' &&
        Array.isArray(message.tool_calls) && message.tool_calls.length).length;
      const step = planned.shift() ?? (completed === 0 ? {name: 'read', args: {path: 'probe.txt'}}
        : {name: 'stop_working', args: {reason: 'synthetic'}});
      const frame = (delta, reason) => `data: ${JSON.stringify({choices: [
        {index: 0, delta, finish_reason: reason},
      ]})}\n\n`;
      response.writeHead(200, {'Content-Type': 'text/event-stream'});
      response.end(frame({tool_calls: [{index: 0, id: `sw-${calls.length}`, type: 'function',
        function: {name: step.name, arguments: JSON.stringify(step.args)}}]}, null) +
        frame({}, 'tool_calls') + 'data: [DONE]\n\n');
    } catch (error) { failures.push(error.stack); response.destroy(); }
  });
  gateway.listen(0, '127.0.0.1');
  await once(gateway, 'listening');
  const baseUrl = `https://127.0.0.1:${gateway.address().port}/v1`;

  const library = [workspaceAgent('B'),workspaceAgent('A', {personal_prompt: 'SW_PERSONAL_V1'}),
    workspaceAgent('A', {version: 2, profile: 'latest', personal_prompt: 'SW_PERSONAL_V2'})];
  const config = join(work, 'online.json');
  writeFileSync(config, JSON.stringify(providerConfig(globalWorkspace, baseUrl, {local: 'sw-v1', latest: 'sw-v2'})));
  const database = join(work, 'harness.sqlite');
  seedRoot(database, {participants: ['A'], library, role: {agent_ref: {id: 'A', version: 1}}});

  let service;
  context.after(async () => {
    try { await service?.stop(); } finally {
      gateway.closeAllConnections();
      await new Promise(done => gateway.close(done));
      rmSync(work, {recursive: true, force: true});
    }
  });
  service = await startService({database, config, web, pi: {env: {NODE_EXTRA_CA_CERTS: cert}}});

  const created = await service.request('POST', '/conversations',
    {title: '运行态工作区', agents: ['A'], workspace: sessionWorkspace});
  assert.equal(created.status, 200, created.text);
  const session = `/conversations/${created.body.id}`;

  const run = async (path, prompt) => {
    const before = calls.length;
    const reply = await service.request('POST', `${path}/run`, {agent: 'A', prompt});
    assert.equal(reply.status, 200, reply.text);
    assert.equal(reply.body.status, 'ended', JSON.stringify(reply.body));
    return calls.slice(before);
  };

  // ⑤ 保存会话：read 的相对根是会话 workspace（不是全局 workspace）。
  const sessionCalls = await run(session, 'SW_SESSION_READ');
  assert.equal(sessionCalls.length, 2, 'one dispatch makes two provider requests');
  const sessionWire = JSON.stringify(sessionCalls.at(-1).messages);
  assert.ok(sessionWire.includes('SW_SESSION_ROOT'), sessionWire);
  assert.ok(!sessionWire.includes('SW_GLOBAL_ROOT'), 'session run must not read the global root');
  const command = text => service.request('POST', `${session}/chat`, {text});
  assert.equal((await command('/add_agent @B')).status,200);
  const update = args => planned.push({name:'update_workspace_prompt', args});
  const role = async agent => (await service.request('GET',`${session}/agents/${agent}/workspace-prompt`)).body;
  update({agent:'B',content:'unauthorized'});
  update({content:'SW_REVIEWER'});
  const self = await run(session,'SW_SELF');
  assert.equal((await role('B')).content,'');
  assert.equal((await role('A')).content,'SW_REVIEWER');
  assert.match(JSON.stringify(self[1].messages),/tool_permission/);
  assert.deepEqual(self[2].messages.slice(0,self[1].messages.length),self[1].messages);
  assert.match(self[2].messages.at(-1).content,/SW_REVIEWER/);
  assert.equal((await command('/commander_permission @B @A')).status,200);
  update({agent:'B',content:'SW_DESIGNER'});
  const delegated = await run(session,'SW_DELEGATE');
  assert.equal((await role('B')).content,'SW_DESIGNER');
  assert.match(delegated[0].messages.at(-1).content,/@A、@B.*\n你具有指挥官权限/);
  assert.equal((await command('/commander_permission revoke @A')).status,200);
  update({agent:'B',content:'revoked'});
  const revoked = await run(session,'SW_REVOKED');
  assert.equal((await role('B')).content,'SW_DESIGNER');
  assert.doesNotMatch(revoked[0].messages.at(-1).content,/你具有指挥官权限/);
  const preview = await service.request('GET',`${session}/agents/B/context`);
  assert.equal(preview.status,200,preview.text);
  assert.match(JSON.stringify(preview.body.role_messages),/SW_DESIGNER.*指挥官：@B/);

  // ⑥ 未设 workspace 的默认会话：回退到 approve-write-root 的全局 workspace。
  const defaultCalls = await run('/conversations/default', 'SW_DEFAULT_READ');
  const defaultWire = JSON.stringify(defaultCalls.at(-1).messages);
  assert.ok(defaultWire.includes('SW_GLOBAL_ROOT'), defaultWire);
  assert.ok(!defaultWire.includes('SW_SESSION_ROOT'), 'default run must not read the session root');

  // ⑦ agent-role 指向 v1，但解析必须用 Agent 库最新版 v2 的模型与个人提示词。
  for (const call of defaultCalls) {
    assert.equal(call.model, 'sw-v2', JSON.stringify(call.model));
    const prompt = JSON.stringify(call.messages);
    assert.ok(prompt.includes('SW_PERSONAL_V2'), 'latest personal prompt must be injected');
    assert.ok(!prompt.includes('SW_PERSONAL_V1'), 'bound v1 personal prompt must not be read');
  }
  // 源码层证据：运行时解析路径不再出现 `agent-role` 读取；只有已弃用的兼容端点还保留。
  const runtimeSources = [
    'src/prototypes/team-runtime-host/run-preflight.mjs',
    'src/prototypes/team-runtime-host/context.mjs',
    'src/prototypes/team-runtime-host/src/members.rs',
    'src/prototypes/team-runtime-host/src/permission.rs',
    'src/prototypes/team-runtime-host/src/member_tools_write.rs',
  ].map(file => readFileSync(join(root, file), 'utf8')).join('\n');
  for (const needle of ['agent-role:${', 'format!("agent-role:', '"agent-role:"']) {
    assert.ok(!runtimeSources.includes(needle), `runtime resolution must not read ${needle}`);
  }
  assert.deepEqual(failures, []);
  console.log('⑤⑥⑦ 会话根/回退/最新版本 通过');
});
