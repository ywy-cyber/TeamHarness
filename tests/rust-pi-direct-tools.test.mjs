import assert from 'node:assert/strict';
import {spawn, spawnSync} from 'node:child_process';
import {once} from 'node:events';
import {mkdirSync, mkdtempSync, readFileSync, writeFileSync} from 'node:fs';
import {createServer} from 'node:https';
import {join} from 'node:path';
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
const build = join(root, 'tmp/g86-build');
const binaries = ['r5-sealed-api', 'team-runtime-host', 'sqlite-manual-dispatch'].map(crate => {
  const built = spawnSync(process.env.CARGO ?? join(process.env.HOME, '.cargo/bin/cargo'),
    ['build', '--locked', '--offline', '--target-dir', build, '--manifest-path', `src/prototypes/${crate}/Cargo.toml`],
    {cwd: root, encoding: 'utf8', timeout: 90_000});
  assert.ifError(built.error);
  assert.equal(built.status, 0, built.stderr);
  return join(build, 'debug', `teamharness-${crate}`);
});

function fixture() {
  const work = mkdtempSync(join(root, 'tmp/g95-direct-'));
  const runtime = join(work, 'direct.r5-runtime');
  mkdirSync(runtime);
  const file = join(runtime, 'team.manual-dispatch-fixture.sqlite');
  const inspect = callback => {
    const store = new Store(file);
    try { return callback(store); } finally { store.close(); }
  };
  inspect(store => {
    for (const name of ['rust-r4-candidate', 'rust-manual-dispatch', 'r5-runtime-writer']) store.put(`fixture:${name}`, true);
    store.put('fixture:rust-r4-recovery-team', 'fixture');
    store.put('control:run-generation', 7);
    store.put('active-profile', 'local');
    new Ledger(store, {teamId: 'fixture', participants: ['A', 'B', 'C']});
    new SqliteDispatch(store);
    new Trace(store).initialize();
  });
  return {work, file, inspect};
}

function start(context, executable, args, env) {
  const child = spawn(executable, args, {cwd: root, env, stdio: ['pipe', 'pipe', 'pipe']});
  const closed = once(child, 'close');
  const frames = [];
  let diagnostics = '';
  createInterface({input: child.stdout}).on('line', line => frames.push(JSON.parse(line)));
  child.stderr.on('data', chunk => { diagnostics += chunk; });
  context.after(async () => {
    child.stdin.end();
    const guard = setTimeout(() => child.kill(), 3000);
    try { await closed; } finally { clearTimeout(guard); }
  });
  return {child, closed, async wait(predicate) {
    for (let attempt = 0; attempt < 300; attempt++) {
      const match = frames.find(predicate);
      if (match) return match;
      if (child.exitCode !== null) break;
      await sleep(15);
    }
    assert.fail(`${JSON.stringify(frames)} ${diagnostics}`);
  }};
}

function respond(response, name, args) {
  const delta = {tool_calls: [{index: 0, id: `call-${name}`, type: 'function',
    function: {name, arguments: JSON.stringify(args)}}]};
  const frame = (data, reason) => `data: ${JSON.stringify({choices: [{index: 0, delta: data, finish_reason: reason}]})}\n\n`;
  response.writeHead(200, {'Content-Type': 'text/event-stream'});
  response.end(frame(delta, null) + frame({}, 'tool_calls') + 'data: [DONE]\n\n');
}

test('loopback SSE wakes B while A continues, routes reply, and keeps private text out of C and public state',
  {timeout: 30_000}, async context => {
    const {work, file, inspect} = fixture();
    inspect(store => {
      const queue = new SqliteDispatch(store);
      queue.enqueue(7, 'A', {replyMode: 'user_chat'});
      queue.enqueue(7, 'C', {replyMode: 'user_chat'});
    });
    const key = join(work, 'key.pem');
    const cert = join(work, 'cert.pem');
    const generated = spawnSync('openssl', ['req', '-x509', '-nodes', '-newkey', 'rsa:2048', '-days', '1',
      '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1', '-keyout', key, '-out', cert],
    {encoding: 'utf8'});
    assert.ifError(generated.error);
    assert.equal(generated.status, 0, generated.stderr);
    const delivered = Promise.withResolvers();
    const privateText = '乙方专收甲的合成正文';
    const privatePoint = '乙方专收甲的合成要点';
    const replyText = '甲方专收乙的合成回复';
    const requests = [];
    const failures = [];
    const stop = ['stop_working', {action: 'stop', reason: '处理完毕'}];
    const server = createServer({key: readFileSync(key), cert: readFileSync(cert)}, async (request, response) => {
      try {
        assert.equal(request.url, '/v1/chat/completions');
        let raw = '';
        for await (const chunk of request) raw += chunk;
        const {messages, tools} = JSON.parse(raw);
        const actor = messages.find(message => message.role === 'user' && /你是Agent [ABC]/.test(message.content))
          ?.content.match(/你是Agent ([ABC])/)[1];
        assert(actor);
        const seen = messages.filter(message => message.role === 'user').map(message => message.content).join('\n');
        const toolResult = messages.find(message => message.role === 'tool');
        requests.push({actor, toolResult: !!toolResult, seen});
        assert(tools.some(entry => entry.function.name === 'reply_message'));
        if (actor === 'A' && !toolResult && !seen.includes(replyText)) {
          respond(response, 'send_message_to_team_member', {action: 'send', targets: ['B'],
            text: privateText, points: [privatePoint]});
        } else if (actor === 'A' && toolResult) {
          assert.equal(JSON.parse(toolResult.content).source, 'A');
          await delivered.promise;
          respond(response, ...stop);
        } else if (actor === 'B' && !toolResult) {
          assert(seen.includes(privateText) && seen.includes(privatePoint));
          assert(seen.includes('这是队友消息触发的轮次'));
          const id = seen.match(/\[点对点 (M-\d+)\] A -> B/)?.[1];
          assert(id);
          respond(response, 'reply_message', {action: 'reply', message_id: id, text: replyText});
        } else if (actor === 'B') {
          assert.equal(JSON.parse(toolResult.content).source, 'B');
          delivered.resolve();
          respond(response, ...stop);
        } else if (actor === 'C' && !toolResult) {
          await delivered.promise;
          respond(response, 'broadcast_to_team', {audience: 'team', text: '合成同步点'});
        } else {
          if (actor === 'C') assert(!seen.includes(privateText) && !seen.includes(privatePoint) && !seen.includes(replyText));
          respond(response, ...stop);
        }
      } catch (error) {
        failures.push(error.message);
        delivered.resolve();
        response.destroy();
      }
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    context.after(async () => {
      delivered.resolve();
      server.closeAllConnections();
      await new Promise(done => server.close(done));
    });
    const config = join(work, 'provider.json');
    writeFileSync(config, JSON.stringify({active: 'local', profiles: {local: {
      ...settingsFor(work), network: true, timeout_ms: 8000, provider_id: 'loopback', model: 'local',
      base_url: `https://127.0.0.1:${server.address().port}/v1`, credential_ref: 'env:G95_PROVIDER_KEY',
    }}}));
    const [front, host, dispatch] = binaries;
    const candidate = start(context, front, ['serve-runtime', file, host, dispatch, '--pi-node', process.execPath],
      {...process.env, [providerConfigEnv]: config, NODE_EXTRA_CA_CERTS: cert,
        G95_PROVIDER_KEY: 'synthetic-only', TEAMHARNESS_FIXTURE_EXIT_ON_STDIN_EOF: '1'});
    const {address} = await candidate.wait(frame => frame.address);
    assert.match(address, /^127\.0\.0\.1:\d+$/);
    assert.notEqual(address, '127.0.0.1:8765');
    let state;
    for (let attempt = 0; attempt < 350; attempt++) {
      const response = await fetch(`http://${address}/api/v2/state`, {signal: AbortSignal.timeout(2500)});
      assert.equal(response.status, 200);
      state = await response.json();
      for (const text of [privateText, privatePoint, replyText]) assert(!JSON.stringify(state).includes(text));
      if (failures.length || (requests.length >= 7 && !state.running.length && !state.queued.length)) break;
      await sleep(20);
    }
    assert.deepEqual(failures, []);
    assert.deepEqual(state.running, []);
    assert.deepEqual(state.queued, []);
    assert.deepEqual(state.dispatch_needs_check, []);
    assert(requests.some(request => request.actor === 'A' && request.seen.includes(replyText)));
    assert(requests.some(request => request.actor === 'C' && request.toolResult));
    assert(requests.filter(request => request.actor === 'C').every(request => !request.seen.includes(privateText)));
    assert.equal(state.stream.filter(entry => entry.kind === 'direct_exchange').length, 2);
    inspect(store => {
      const ledger = new Ledger(store, {teamId: 'fixture'});
      assert.deepEqual(ledger.inbox('B').map(message => message.body), [privateText]);
      assert.deepEqual(ledger.inbox('A').map(message => message.body), [replyText]);
      assert.deepEqual(ledger.inbox('C'), []);
      assert.deepEqual(store.database.prepare('SELECT agent,status FROM team_dispatch ORDER BY id').all()
        .map(row => [row.agent, row.status]), [['A', 'finished'], ['C', 'finished'], ['B', 'finished'], ['A', 'finished']]);
    });
});

test('Rust rejects a child-bound send after the persisted generation advances', {timeout: 15000}, async context => {
  const {work, file, inspect} = fixture();
  inspect(store => new SqliteDispatch(store).enqueue(7, 'A', {replyMode: 'user_chat'}));
  const shim = join(work, 'synthetic-pi');
  writeFileSync(shim, `#!${process.execPath}
const [id, generation] = process.argv.slice(3).map(Number);
const lines = require('node:readline').createInterface({input: process.stdin});
process.stdout.write(JSON.stringify({event:'stale_fixture_ready', id, generation})+'\\n');
lines.on('line', line => {
  if (line === 'finish') process.stdout.write(JSON.stringify({event:'tool_request', id, generation,
    name:'send_message_to_team_member', call_id:'late', observed_broadcast_seq:0,
    args:{action:'send',targets:['B'],text:'stale synthetic body'}})+'\\n');
  else if (line.startsWith('{')) {
    const result = JSON.parse(line);
    process.stdout.write(JSON.stringify({event:'stale_fixture_result',id,generation,
      ok:result.ok,error:result.error})+'\\n', () => process.exit(1));
  }
});
`, {mode: 0o700});
  const [, host, dispatch] = binaries;
  const run = start(context, host, [file, dispatch, '--pi-node', shim], process.env);
  const started = await run.wait(frame => frame.event === 'stale_fixture_ready');
  inspect(store => store.put('control:run-generation', 8));
  run.child.stdin.write(`release ${started.id}\n`);
  const result = await run.wait(frame => frame.event === 'stale_fixture_result');
  assert.equal(result.ok, false);
  assert.equal(result.error, 'control_stop');
  run.child.stdin.write('refresh\n');
  await sleep(50);
  inspect(store => {
    assert.equal(store.database.prepare('SELECT count(*) AS count FROM ledger_message').get().count, 0);
    assert.equal(store.database.prepare("SELECT count(*) AS count FROM team_dispatch WHERE agent='B'").get().count, 0);
  });
});
