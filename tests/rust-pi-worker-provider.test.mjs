import assert from 'node:assert/strict';
import {spawn, spawnSync} from 'node:child_process';
import {once} from 'node:events';
import {mkdtempSync, readFileSync, writeFileSync} from 'node:fs';
import {createServer} from 'node:https';
import path from 'node:path';
import {createInterface} from 'node:readline';
import {setTimeout as sleep} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';
import test from 'node:test';
import {Ledger} from '../src/infrastructure/ledger.mjs';
import {SqliteDispatch} from '../src/infrastructure/sqlite-dispatch.mjs';
import {Store} from '../src/infrastructure/store.mjs';
import {candidateProvider, providerConfigEnv} from '../src/prototypes/team-runtime-host/provider-settings.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const directory = mkdtempSync(path.join(root, 'tmp/g82-provider-'));
const proof = 'local-fake-secret-marker';
const responseMarker = 'synthetic-private-model-output';
const credential = 'TEAMHARNESS_TEST_LOCAL_PROVIDER_KEY';
const configFile = path.join(directory, 'profiles.json');
const cert = path.join(directory, 'certificate.pem');
const key = path.join(directory, 'test-key.pem');
const shell = spawnSync('openssl', ['req', '-x509', '-nodes', '-newkey', 'rsa:2048', '-days', '1',
  '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1', '-keyout', key, '-out', cert],
{encoding: 'utf8'});
assert.ifError(shell.error);
assert.equal(shell.status, 0, shell.stderr);
const build = process.env.R4_HOST_BUILD || path.join(directory, 'build', 'debug');
assert(path.isAbsolute(build));
if (!process.env.R4_HOST_BUILD) {
  for (const crate of ['sqlite-manual-dispatch', 'team-runtime-host']) {
    const result = spawnSync(process.env.CARGO || path.join(process.env.HOME, '.cargo/bin/cargo'),
      ['build', '--offline', '--locked', '--target-dir', path.dirname(build),
        '--manifest-path', `src/prototypes/${crate}/Cargo.toml`], {cwd: root, encoding: 'utf8', timeout: 60_000});
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
  }
}

const providerCalls = [];
const fixtureFailures = [];
let cancelledStream = false;
const frame = (delta, finish = null) =>
  `data: ${JSON.stringify({choices: [{index: 0, delta, finish_reason: finish}]})}\r\n\r\n`;
async function handle(request, response) {
  let raw = '';
  for await (const chunk of request) raw += chunk;
  assert.equal(request.method, 'POST');
  assert.equal(request.url, '/v1/chat/completions');
  assert(request.headers.authorization === `Bearer ${proof}`, 'server credential header differs');
  assert(!raw.includes(proof), 'credential leaked into request body');
  const body = JSON.parse(raw);
  assert.equal(body.stream, true);
  assert.equal(body.model, 'selected-model');
  assert.deepEqual(body.tools.map(tool => tool.function.name), ['fixture_probe', 'fixture_stop']);
  const prompt = ['stream a tool', 'cancel open SSE', 'provider HTTP error', 'invalid request', 'unfinished SSE', 'broken provider transport', 'provider SSE error']
    .find(text => body.messages.some(message => message.role === 'user' &&
      typeof message.content === 'string' && message.content.trimEnd().endsWith(text)));
  assert(prompt, 'fixture prompt missing from provider request');
  providerCalls.push({prompt, body});
  if (prompt === 'provider HTTP error' || prompt === 'invalid request') {
    response.writeHead(prompt === 'invalid request' ? 400 : 403).end(proof);
    return;
  }
  response.writeHead(200, {'Content-Type': 'text/event-stream; charset=utf-8'});
  const reply = body.messages.find(message => message.role === 'tool');
  const name = reply ? 'fixture_stop' : 'fixture_probe';
  const call = `call-${name}`;
  const initial = frame({content: `模型正文 ${responseMarker}`, tool_calls: [
    {index: 0, id: call, type: 'function', function: {name, arguments: '{'}},
  ]});
  const data = Buffer.from(initial);
  const split = data.indexOf(Buffer.from('模')) + 1;
  response.write(data.subarray(0, split));
  await sleep(10);
  response.write(data.subarray(split));
  if (prompt === 'cancel open SSE') {
    response.on('close', () => { cancelledStream = !response.writableEnded; });
    return;
  }
  if (prompt === 'unfinished SSE') {
    response.end(frame({tool_calls: [{index: 0, function: {arguments: '}'}}]}, 'tool_calls'));
    return;
  }
  if (prompt === 'broken provider transport') {
    response.destroy();
    return;
  }
  if (prompt === 'provider SSE error') {
    response.end(`data: ${JSON.stringify({error: {message: responseMarker}})}\n\n`);
    return;
  }
  if (reply) {
    assert.equal(reply.tool_call_id, 'call-fixture_probe');
    assert.equal(reply.content, 'fixture-ok');
  }
  response.end(frame({tool_calls: [{index: 0, function: {arguments: '}'}}]}, 'tool_calls') + 'data: [DONE]\r\n\r\n');
}
const server = createServer({key: readFileSync(key), cert: readFileSync(cert)}, (request, response) => {
  handle(request, response).catch(error => {
    fixtureFailures.push(error);
    response.destroy();
  });
});
server.listen(0, '127.0.0.1');
await once(server, 'listening');
test.after(async () => {
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
});
const provider = {provider_id: 'loopback', api: 'openai-chat-completions',
  base_url: `https://127.0.0.1:${server.address().port}/v1`, credential_ref: `env:${credential}`};
const profile = {workspace: directory, system_prompt: 'fixture', timeout_ms: 5000};
writeFileSync(configFile, JSON.stringify({active: 'offline', providers: {
  online: {...provider, network: true},
  offline: {...provider, network: false},
}, profiles: {
  offline: {...profile, provider: 'offline', model: 'offline-model'},
  selected: {...profile, provider: 'online', model: 'selected-model'},
}}));

function start(t, prompt, {active = 'selected', enabled = true, suppliedKey = true} = {}) {
  const file = path.join(directory, `${prompt.replaceAll(' ', '-')}.manual-dispatch-fixture.sqlite`);
  const store = new Store(file);
  try {
    store.put('fixture:rust-r4-recovery-team', 'fixture');
    store.put('control:run-generation', 7);
    store.put('active-profile', active);
    store.put('conversation-permission', 'read-only');
    store.put('agent-library:A:1', {id: 'A', version: 1, profile: 'selected', prompt: 'fixture'});
    new Ledger(store, {teamId: 'fixture', participants: ['A']});
    new SqliteDispatch(store).enqueue(7, 'A', {prompt});
  } finally { store.close(); }
  const env = {...process.env, NODE_EXTRA_CA_CERTS: cert};
  delete env[providerConfigEnv];
  delete env[credential];
  if (enabled) env[providerConfigEnv] = configFile;
  if (suppliedKey) env[credential] = proof;
  const child = spawn(path.join(build, 'teamharness-team-runtime-host'),
    [file, path.join(build, 'teamharness-sqlite-manual-dispatch'), '--pi-node', process.execPath],
    {cwd: root, env, stdio: ['pipe', 'pipe', 'pipe']});
  const exited = once(child, 'close');
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await exited;
  });
  const frames = [];
  let stderr = '';
  createInterface({input: child.stdout}).on('line', line => frames.push(JSON.parse(line)));
  child.stderr.on('data', chunk => { stderr += chunk; });
  return {frames, send: line => child.stdin.write(`${line}\n`), async event(kind) {
    const polls = prompt === 'broken provider transport' && kind === 'needs_check' ? 3000 : 350;
    for (let attempt = 0; attempt < polls; attempt++) {
      const result = frames.find(candidate => candidate.event === kind);
      if (result) return result;
      if (child.exitCode !== null) break;
      await sleep(15);
    }
    assert.fail(`missing ${kind} (${frames.map(candidate => candidate.event).join(', ')}): ${stderr}`);
  }, async quit() {
    child.stdin.write('quit\n');
    assert.deepEqual(await exited, [0, null]);
    const logs = JSON.stringify(frames) + stderr;
    assert(!logs.includes(proof) && !logs.includes(responseMarker), 'provider data or credential appeared in worker logs');
    assert.deepEqual(fixtureFailures.map(error => error.message), []);
  }};
}

test('real Chat Completions authenticates, assembles SSE tool deltas, and returns the tool result', async t => {
  const run = start(t, 'stream a tool');
  await run.event('finished');
  assert.equal((await run.event('pi_outcome')).status, 'ended');
  assert.deepEqual(run.frames.filter(frame => frame.event === 'pi_tool').map(frame => [frame.name, frame.ok]),
    [['fixture_probe', true], ['fixture_stop', true]]);
  assert.equal(providerCalls.filter(call => call.prompt === 'stream a tool').length, 2);
  await run.quit();
});

test('hard stop closes active SSE and does not execute a partial tool', async t => {
  const run = start(t, 'cancel open SSE');
  for (let attempt = 0; attempt < 350 && !providerCalls.some(call => call.prompt === 'cancel open SSE'); attempt++) {
    await sleep(15);
  }
  assert(providerCalls.some(call => call.prompt === 'cancel open SSE'));
  await sleep(50);
  run.send('stop');
  assert.deepEqual((await run.event('stopped')).piConfirmed, [1]);
  assert.equal((await run.event('pi_outcome')).status, 'cancelled');
  for (let attempt = 0; attempt < 100 && !cancelledStream; attempt++) await sleep(15);
  assert(cancelledStream);
  assert(!run.frames.some(frame => frame.event === 'pi_tool'));
  await run.quit();
});

test('HTTP 400 closes the rejected dispatch without retrying or locking the agent', async t => {
  const run = start(t, 'invalid request');
  const finished = await run.event('finished');
  assert.equal(finished.status, 'error');
  assert.equal(finished.error, 'http_400');
  assert.equal(finished.generation, (await run.event('started')).generation);
  assert.ok(Number.isSafeInteger(finished.at));
  assert.equal(providerCalls.filter(call => call.prompt === 'invalid request').length, 1);
  assert(!run.frames.some(frame => ['needs_check', 'pi_tool'].includes(frame.event)));
  await run.quit();
});

test('provider failures have distinct safe reasons and never dispatch a partial tool', async t => {
  for (const [prompt, reason] of [['provider HTTP error', 'http_403'], ['unfinished SSE', 'provider_protocol_error'],
    ['broken provider transport', 'provider_transport_error'], ['provider SSE error', 'provider_in_band_error']]) {
    const run = start(t, prompt);
    const check = await run.event('needs_check');
    const outcome = await run.event('pi_outcome');
    assert.equal(check.id, outcome.id);
    assert.equal(check.generation, outcome.generation);
    assert.equal(check.error, reason);
    assert.ok(Number.isSafeInteger(check.at) && Number.isSafeInteger(outcome.at));
    assert.equal(outcome.status, 'error');
    assert.equal(outcome.reason, reason);
    assert.equal(providerCalls.filter(call => call.prompt === prompt).length,
      reason === 'provider_transport_error' ? 6 : 1);
    assert(!run.frames.some(frame => frame.event === 'pi_tool'));
    await run.quit();
  }
});

test('worker requires explicit opt-in, enabled profile, and referenced credential', async t => {
  const before = providerCalls.length;
  const injected = start(t, 'default stays injected', {enabled: false});
  await injected.event('pi_waiting');
  injected.send('release 1');
  await injected.event('finished');
  await injected.quit();
  const missing = start(t, 'missing key', {suppliedKey: false});
  await missing.event('needs_check');
  await missing.quit();
  assert.equal(providerCalls.length, before);
  const member = {agent: 'A', saved: true, libraryIds: ['A']};
  assert.equal(candidateProvider(configFile, {...member, role: {profile: 'selected'}}).model, 'selected-model');
  assert.throws(() => candidateProvider(configFile, {...member, agent: 'B'}), {code: 'unknown_member'});
  assert.throws(() => candidateProvider(configFile, {...member, activeProfile: 'selected', role: {profile: 'offline'}}),
    {code: 'network_denied'});
});
