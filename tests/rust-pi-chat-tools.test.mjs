import assert from 'node:assert/strict';
import {spawn, spawnSync} from 'node:child_process';
import {once} from 'node:events';
import {mkdirSync, mkdtempSync, readFileSync, writeFileSync} from 'node:fs';
import {createServer} from 'node:https';
import {join, resolve} from 'node:path';
import {createInterface} from 'node:readline';
import {setTimeout as sleep} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';
import test from 'node:test';
import {Ledger} from '../src/infrastructure/ledger.mjs';
import {SqliteDispatch} from '../src/infrastructure/sqlite-dispatch.mjs';
import {Store} from '../src/infrastructure/store.mjs';
import {Trace} from '../src/infrastructure/trace.mjs';
import {providerConfigEnv} from '../src/prototypes/team-runtime-host/provider-settings.mjs';
import {settingsFor} from './accept.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const build = resolve(root, process.env.R4_CHAT_BUILD ?? 'tmp/g86-build');
const binary = crate => join(build, 'debug', `teamharness-${crate}`);
const crates = ['r5-sealed-api', 'team-runtime-host', 'sqlite-manual-dispatch'];
for (const crate of crates) {
  const result = spawnSync(process.env.CARGO ?? join(process.env.HOME, '.cargo/bin/cargo'),
    ['build', '--offline', '--locked', '--target-dir', build, '--manifest-path', `src/prototypes/${crate}/Cargo.toml`],
    {cwd: root, encoding: 'utf8', timeout: 90_000});
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
}

test('HTTP chat uses default Pi and Rust for query, explicit speech and idle', {timeout: 30_000}, context =>
  chat(context, true));
test('empty member allowlist hides view and preserves explicit speech and idle', {timeout: 30_000}, context =>
  chat(context, false));

async function chat(context, allowView) {
  const work = mkdtempSync(join(root, 'tmp/g86-chat-'));
  const runtime = join(work, 'chat.r5-runtime');
  mkdirSync(runtime);
  const file = join(runtime, 'team.manual-dispatch-fixture.sqlite');
  const seed = new Store(file);
  let task;
  try {
    for (const marker of ['rust-r4-candidate', 'rust-manual-dispatch', 'r5-runtime-writer']) seed.put(`fixture:${marker}`, true);
    seed.put('fixture:rust-r4-recovery-team', 'fixture');
    seed.put('control:run-generation', 7);
    seed.put('active-profile', 'local');
    if (!allowView) seed.put('agent-settings:A', {tools: []});
    const ledger = new Ledger(seed, {teamId: 'fixture', participants: ['A']});
    task = ledger.createTask({title: '候选团队任务', goal: 'private fixture body', acceptance: 'fixture', owner: 'A',
      grantId: ledger.issueGrant({kind: 'new_task', message: 'fixture'}).id});
    new SqliteDispatch(seed);
    new Trace(seed).initialize();
  } finally { seed.close(); }

  const key = join(work, 'key.pem');
  const cert = join(work, 'cert.pem');
  const generated = spawnSync('openssl', ['req', '-x509', '-nodes', '-newkey', 'rsa:2048', '-days', '1',
    '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1', '-keyout', key, '-out', cert],
  {encoding: 'utf8'});
  assert.ifError(generated.error);
  assert.equal(generated.status, 0, generated.stderr);

  const calls = [];
  const errors = [];
  const steps = [
    ...(allowView ? [['view', {task_id: task.id}]] : []),
    ['broadcast_to_team', {text: '当前有一项团队任务', audience: 'user'}],
    ['stop_working', {action: 'stop', reason: '已回复'}],
  ];
  const server = createServer({cert: readFileSync(cert), key: readFileSync(key)}, async (request, response) => {
    try {
      assert.equal(request.method, 'POST');
      assert.equal(request.url, '/v1/chat/completions');
      assert.equal(request.headers.authorization, 'Bearer g86-synthetic-key');
      let raw = '';
      for await (const chunk of request) raw += chunk;
      const body = JSON.parse(raw);
      const index = calls.push(body) - 1;
      assert.equal(body.model, 'g86-local');
      assert.equal(body.stream, true);
      assert.deepEqual(body.tools.map(tool => tool.function.name).sort(),
        ['broadcast_to_team', 'handoff', 'reply_message', 'send_message_to_team_member', 'stop_working',
          ...(allowView ? ['view'] : [])]);
      assert(body.messages.some(message => message.role === 'user' && message.content.includes('当前团队在做什么')));
      if (allowView && index === 1) {
        const result = body.messages.find(message => message.tool_call_id === 'call-0');
        assert(result?.content.includes(task.id));
        assert(!result.content.includes('private fixture body'));
      }
      if (index === steps.length - 1) {
        const result = body.messages.find(message => message.tool_call_id === `call-${index - 1}`);
        assert.equal(JSON.parse(result.content).source, 'A');
      }
      const [name, args] = steps[index];
      const delta = {content: '内部模型草稿', tool_calls: [
        {index: 0, id: `call-${index}`, type: 'function', function: {name, arguments: JSON.stringify(args)}},
      ]};
      const frame = (value, reason) => `data: ${JSON.stringify({choices: [
        {index: 0, delta: value, finish_reason: reason},
      ]})}\n\n`;
      response.writeHead(200, {'Content-Type': 'text/event-stream'});
      response.end(frame(delta, null) + frame({}, 'tool_calls') + 'data: [DONE]\n\n');
    } catch (error) {
      errors.push(error.message);
      response.destroy();
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  context.after(async () => {
    server.closeAllConnections();
    await new Promise(done => server.close(done));
  });
  const config = join(work, 'provider.json');
  writeFileSync(config, JSON.stringify({active: 'local', profiles: {local: {
    ...settingsFor(work), model: 'g86-local', provider_id: 'loopback', network: true, timeout_ms: 5000, tools: ['view'],
    base_url: `https://127.0.0.1:${server.address().port}/v1`, credential_ref: 'env:G86_PROVIDER_KEY',
  }}}));

  const candidate = spawn(binary(crates[0]), ['serve-runtime', file, ...crates.slice(1).map(binary), '--pi-node',
    process.execPath], {cwd: root, env: {...process.env, NODE_EXTRA_CA_CERTS: cert,
    [providerConfigEnv]: config, G86_PROVIDER_KEY: 'g86-synthetic-key', TEAMHARNESS_FIXTURE_EXIT_ON_STDIN_EOF: '1'},
  stdio: ['pipe', 'pipe', 'pipe']});
  const lines = createInterface({input: candidate.stdout});
  const closed = once(candidate, 'close');
  let diagnostics = '';
  candidate.stderr.on('data', chunk => { diagnostics += chunk; });
  context.after(async () => {
    candidate.stdin.end();
    const guard = setTimeout(() => candidate.kill(), 3000);
    try { await closed; } finally { clearTimeout(guard); }
  });
  const ready = await Promise.race([once(lines, 'line'), closed.then(() => null)]);
  assert(ready, diagnostics);
  const {address} = JSON.parse(ready[0]);
  assert.match(address, /^127\.0\.0\.1:[1-9]\d*$/);
  assert.notEqual(address, '127.0.0.1:8765');
  const send = await fetch(`http://${address}/api/v2/chat`, {method: 'POST',
    headers: {'Content-Type': 'application/json'}, body: JSON.stringify({text: '当前团队在做什么？'})});
  assert.equal(send.status, 200);
  assert.equal((await send.json()).deferred, false);
  let state;
  for (let attempt = 0; attempt < 350; attempt++) {
    const response = await fetch(`http://${address}/api/v2/state`, {signal: AbortSignal.timeout(5000)});
    assert.equal(response.status, 200);
    state = await response.json();
    if (errors.length || (calls.length === steps.length && !state.running.length && !state.queued.length)) break;
    await sleep(20);
  }
  assert.deepEqual(errors, [], diagnostics);
  assert.equal(calls.length, steps.length, diagnostics);
  assert.deepEqual(state.running, []);
  assert.deepEqual(state.queued, []);
  assert.deepEqual(state.messages.map(({kind, source, body}) => [kind, source, body]),
    [['user', 'user', '当前团队在做什么？'], ['speech', 'A', '当前有一项团队任务']]);
  const reopened = new Store(file);
  try {
    assert.equal(reopened.database.prepare("SELECT state FROM ledger_agent_state WHERE agent='A'").get().state, 'idle');
    assert.equal(reopened.database.prepare("SELECT count(*) AS count FROM ledger_agent_wait").get().count, 0);
    assert.equal(reopened.database.prepare('SELECT count(*) AS count FROM team_dispatch').get().count, 1);
    assert.equal(new Ledger(reopened, {teamId: 'fixture'}).getTask(task.id).goal, task.goal);
  } finally { reopened.close(); }
  candidate.stdin.end();
  assert.deepEqual(await closed, [0, null]);
  assert(!diagnostics.includes('内部模型草稿') && !diagnostics.includes('g86-synthetic-key'));
}

const speech = (id, text) => [id, 'broadcast_to_team', {audience: 'user', text}];
const stop = id => [id, 'stop_working', {action: 'stop', reason: '合成测试结束'}];

function sendReply(response, calls = [], text) {
  const delta = calls.length ? {tool_calls: calls.map(([id, name, args], index) => ({
    index, id, type: 'function', function: {name, arguments: JSON.stringify(args)},
  }))} : {content: text};
  const frame = (value, reason) => `data: ${JSON.stringify({choices: [{index: 0, delta: value, finish_reason: reason}]})}\n\n`;
  response.writeHead(200, {'Content-Type': 'text/event-stream'});
  response.end(frame(delta, null) + frame({}, calls.length ? 'tool_calls' : 'stop') + 'data: [DONE]\n\n');
}

test('real candidate Pi serializes stale public speech and steers bare finals without exposing them', {timeout: 30_000}, async context => {
  const work = mkdtempSync(join(root, 'tmp/g120-channel-'));
  const runtime = join(work, 'channel.r5-runtime');
  mkdirSync(runtime);
  const file = join(runtime, 'team.manual-dispatch-fixture.sqlite');
  const seed = new Store(file);
  try {
    for (const marker of ['rust-r4-candidate', 'rust-manual-dispatch', 'r5-runtime-writer']) seed.put(`fixture:${marker}`, true);
    seed.put('fixture:rust-r4-recovery-team', 'fixture');
    seed.put('control:run-generation', 7);
    const ledger = new Ledger(seed, {teamId: 'fixture'});
    for (const agent of ['A', 'B']) ledger.addAgent(agent);
    new SqliteDispatch(seed);
    new Trace(seed).initialize();
  } finally { seed.close(); }
  const key = join(work, 'key.pem');
  const cert = join(work, 'cert.pem');
  const generated = spawnSync('openssl', ['req', '-x509', '-nodes', '-newkey', 'rsa:2048', '-days', '1',
    '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1', '-keyout', key, '-out', cert],
  {encoding: 'utf8'});
  assert.ifError(generated.error);
  assert.equal(generated.status, 0, generated.stderr);

  const winner = '已提交的明确公告';
  const stale = '不允许提交的过时公告';
  const duplicate = '同批重复过时公告';
  const peer = '独立的仅团队预装';
  const bare = ['内部正式回复一', '内部正式回复二'];
  const initial = [];
  const received = [];
  const errors = [];
  const audited = ['satisfy_item', 'review_item'];
  const advertised = new Set();
  let speaker;
  const server = createServer({cert: readFileSync(cert), key: readFileSync(key)}, async (request, response) => {
    try {
      assert.equal(request.url, '/v1/chat/completions');
      assert.equal(request.headers.authorization, 'Bearer g120-fixture');
      let raw = '';
      for await (const chunk of request) raw += chunk;
      const {messages, tools, stream} = JSON.parse(raw);
      assert.equal(stream, true);
      for (const name of ['broadcast_to_team', 'view', 'stop_working']) assert(tools.some(tool => tool.function.name === name));
      for (const tool of tools) advertised.add(tool.function.name);
      received.push(messages);
      const used = id => messages.some(message => message.tool_call_id === id);
      if (used('winner')) {
        assert.equal(initial.length, 2);
        assert(!initial[1].headersSent, JSON.stringify(messages.slice(-5)));
        const reader = new Store(file);
        let publication;
        try { publication = new Ledger(reader, {teamId: 'fixture'}).listMessages().find(message => message.kind === 'speech'); }
        finally { reader.close(); }
        assert.equal(publication?.body, winner);
        speaker = publication.source;
        assert(!messages.some(message => message.role === 'user' && message.content.includes(winner)));
        sendReply(initial[1], [speech('stale', stale), ['sibling', 'view', {query: ''}],
          speech('stale-repeat', duplicate), stop('stale-stop')]);
        return sendReply(response, [stop('winner-stop')]);
      }
      if (used('stale')) {
        const batch = messages.findIndex(message => message.tool_calls?.some(call => call.id === 'stale'));
        assert(batch >= 0);
        const results = messages.slice(batch + 1, batch + 5);
        assert.deepEqual(results.map(message => [message.role, message.tool_call_id]),
          [['tool', 'sibling'], ['tool', 'stale-repeat'], ['tool', 'stale-stop'], ['tool', 'stale']]);
        assert.equal(results.filter(message => message.content.includes('channel_conflict')).length, 1);
        assert.match(results.at(-1).content, /channel_conflict.*信道冲突/);
        for (const result of results.slice(1, 3)) assert.match(result.content, /已跳过/);
        const publication = messages[batch + 5];
        assert.equal(publication?.role, 'user');
        assert(publication.content.includes(`Agent ${speaker} 向用户回复`));
        assert(publication.content.includes(winner));
        assert.equal(messages.filter(message => message.role === 'user' && message.content.includes(winner)).length, 1);
        assert(messages.slice(batch + 6).some(message => message.role === 'user' && message.content.includes(peer)));
        if (messages.some(message => message.role === 'user' && message.content.includes('重要信息请显式调用'))) {
          assert.equal(messages.filter(message => message.role === 'user' && message.content.includes('重要信息请显式调用')).length, 1);
          assert.equal(messages.filter(message => message.role === 'tool').length, 4);
          return sendReply(response, [], bare[1]);
        }
        return sendReply(response, [], bare[0]);
      }
      initial.push(response);
      assert(initial.length <= 2);
      if (initial.length === 2) sendReply(initial[0], [speech('winner', winner),
        ['peer', 'broadcast_to_team', {audience: 'team', text: peer}]]);
    } catch (error) {
      errors.push(error.stack);
      response.destroy();
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  context.after(async () => {
    server.closeAllConnections();
    await new Promise(done => server.close(done));
  });
  const config = join(work, 'provider.json');
  writeFileSync(config, JSON.stringify({active: 'local', profiles: {local: {
    ...settingsFor(work), model: 'g120-local', provider_id: 'loopback', network: true, timeout_ms: 5000,
    tools: ['view', ...audited],
    base_url: `https://127.0.0.1:${server.address().port}/v1`, credential_ref: 'env:G120_KEY',
  }}}));
  const candidate = spawn(binary(crates[0]), ['serve-runtime', file, ...crates.slice(1).map(binary), '--pi-node',
    process.execPath], {cwd: root, env: {HOME: process.env.HOME, PATH: process.env.PATH, NODE_EXTRA_CA_CERTS: cert,
    [providerConfigEnv]: config, G120_KEY: 'g120-fixture', TEAMHARNESS_FIXTURE_EXIT_ON_STDIN_EOF: '1'},
  stdio: ['pipe', 'pipe', 'pipe']});
  candidate.stdin.on('error', () => {});
  const lines = createInterface({input: candidate.stdout});
  const closed = once(candidate, 'close');
  let diagnostics = '';
  candidate.stderr.on('data', chunk => { diagnostics += chunk; });
  context.after(async () => {
    candidate.stdin.end();
    const guard = setTimeout(() => candidate.kill(), 3000);
    try { assert.deepEqual(await closed, [0, null], diagnostics); } finally { clearTimeout(guard); }
  });
  const ready = await Promise.race([once(lines, 'line', {signal: AbortSignal.timeout(6000)}), closed.then(() => null)]);
  assert(ready, diagnostics);
  const {address} = JSON.parse(ready[0]);
  assert.match(address, /^127\.0\.0\.1:[1-9]\d*$/);
  assert.notEqual(address, '127.0.0.1:8765');
  async function request(resource, body) {
    const response = await fetch(`http://${address}/api/v2/${resource}`, {signal: AbortSignal.timeout(5000),
      ...(body && {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(body)})});
    assert.equal(response.status, 200);
    return response.json();
  }
  await request('chat', {text: '请完成当前并行工作'});
  let state;
  for (let attempt = 0; attempt < 400; attempt++) {
    state = await request('state');
    if (errors.length || (!state.running.length && !state.queued.length)) break;
    await sleep(20);
  }
  assert.deepEqual(errors, [], diagnostics);
  context.diagnostic(`Configured native audit tools absent from actual candidate wire: ${audited.filter(name => !advertised.has(name)).join(', ') || 'none'}`);
  assert.equal(received.length, 5, diagnostics);
  assert.deepEqual(state.running, []);
  assert.deepEqual(state.queued, []);
  assert.equal(state.agents.length, 2);
  assert(state.agents.every(agent => agent.state === 'idle'));
  assert.deepEqual(state.dispatch_needs_check, []);
  assert.deepEqual(state.messages.filter(message => message.kind === 'speech').map(({source, body}) => [source, body]),
    [[speaker, winner]]);
  for (const hidden of [stale, duplicate, ...bare, '重要信息请显式调用']) assert(!JSON.stringify(state).includes(hidden));
  const reader = new Store(file);
  try {
    assert.deepEqual(reader.database.prepare('SELECT status FROM team_dispatch ORDER BY id').all().map(row => row.status),
      ['finished', 'finished']);
  } finally { reader.close(); }
});
