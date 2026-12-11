import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {request} from 'node:http';
import {isAbsolute, join} from 'node:path';
import {createInterface} from 'node:readline';
import {fileURLToPath} from 'node:url';
import {ConversationApplication} from '../src/application/conversations.mjs';
import {server} from '../src/interfaces/http/server.mjs';
import {Store} from '../src/infrastructure/store.mjs';
import {callReply} from './accept.mjs';

const [api, host, dispatch] = process.argv.slice(2);
assert([api, host, dispatch].every(path => path && isAbsolute(path)));
const temp = mkdtempSync(fileURLToPath(new URL('../tmp/r5-manual-run-', import.meta.url)));
const config = JSON.parse(readFileSync(new URL('./r5-contract/requests.json', import.meta.url))).setup.config;
for (const profile of Object.values(config.profiles)) {
  profile.workspace = temp;
  profile.timeout_ms = 8000;
}
const localTransport = async (_url, options) => {
  const wire = JSON.parse(options.body);
  if (wire.messages.some(message => message.content === 'held manual prompt')) {
    options.signal.throwIfAborted();
    await once(options.signal, 'abort');
    options.signal.throwIfAborted();
  }
  return callReply('stop_working', {action: 'stop', reason: 'fixture completed'});
};
function open(database, transport, presets = config.agent_presets) {
  const store = new Store(database);
  const app = new ConversationApplication(store, config.profiles[config.active], {
    databasePath: database, profiles: config.profiles, presets,
    defaultProfile: config.active, transport,
  });
  return {app, close() { app.closeConversations(); store.close(); }};
}
async function seed(name, transport) {
  const directory = join(temp, `${name}.r5-runtime`);
  mkdirSync(directory);
  const database = join(directory, 'root.manual-dispatch-fixture.sqlite');
  const instance = open(database, transport);
  const saved = await instance.app.dispatch('POST', '/api/v2/conversations', {title: 'Manual', agents: ['A', 'B']});
  for (const id of ['default', saved.id]) {
    await instance.app.dispatch('POST', `/api/v2/conversations/${id}/chat`, {text: 'Fixture history', run: false});
  }
  instance.close();
  const child = join(`${database}.conversations`, `${saved.id}.sqlite`);
  for (const file of [database, child]) {
    const store = new Store(file);
    try {
      store.put('fixture:r5-runtime-writer', true);
      store.put('fixture:rust-r4-recovery-team', 'fixture');
      if (file === child) store.put('fixture:r5-runtime-conversation', saved.id);
      if (name === 'rust') store.database.exec(`INSERT INTO ledger_roster(team_id,agent,active,joined_at)
        SELECT 'fixture',agent,active,joined_at FROM ledger_roster WHERE team_id='default'`);
      store.put('fixture:rust-r4-tool-policy:B', {tools: ['fixture_stop']});
    } finally { store.close(); }
  }
  return {database, child, prefix: `/api/v2/conversations/${saved.id}`};
}

function send(port, path, body, admissionPort = port) {
  const headers = {Host: `127.0.0.1:${admissionPort}`, 'Content-Type': 'application/json'};
  const payload = body === undefined ? undefined : JSON.stringify(body);
  if (payload !== undefined) headers['Content-Length'] = Buffer.byteLength(payload);
  return new Promise((resolve, reject) => {
    const call = request(`http://127.0.0.1:${port}${path}`, {method: body === undefined ? 'GET' : 'POST',
      headers, signal: AbortSignal.timeout(12_000)}, async response => {
      try {
        const chunks = [];
        for await (const chunk of response) chunks.push(chunk);
        resolve({status: response.statusCode, body: JSON.parse(Buffer.concat(chunks))});
      } catch (error) { reject(error); }
    });
    call.on('error', reject);
    call.end(payload);
  });
}

async function waitForRunning(getState, agent) {
  for (let attempt = 0; attempt < 120; attempt++) {
    const {status, body} = await getState();
    assert.equal(status, 200);
    if (body.running.includes(agent)) return;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  assert.fail(`Agent ${agent} did not start`);
}

function rows(file) {
  const store = new Store(file);
  try {
    return store.database.prepare('SELECT agent,status,context FROM team_dispatch ORDER BY id').all()
      .map(({agent, status, context}) => {
        const {prompt, taskId, eventId} = JSON.parse(context);
        return {agent, status, prompt, taskId, eventId};
      });
  } finally { store.close(); }
}

async function exercise(call, fixture) {
  const {prefix} = fixture;
  const run = body => call(`${prefix}/run`, body);
  const malformed = await run({});
  const denied = await run({agent: 'C'});
  const held = run({agent: 'A', prompt: 'held manual prompt', task_id: 'T-7', event_id: 'E-9'});
  held.catch(() => {});
  await Promise.race([
    waitForRunning(() => call(`${prefix}/state`), 'A'),
    held.then(result => assert.fail(`Run completed before it could be stopped: ${JSON.stringify(result)}`)),
  ]);
  assert.deepEqual((await call('/api/v2/state')).body.running, []);
  const busy = await run({agent: 'A', prompt: 'must not replace running payload'});
  const completed = await run({agent: 'B', prompt: 'parallel end'});
  assert.equal(completed.status, 200);
  assert.equal(completed.body.status, 'ended');
  const stopped = await call(`${prefix}/stop`, {});
  assert.equal(stopped.status, 200);
  assert.equal(stopped.body.stopped.length, 1);
  const interrupted = await held;
  assert.equal(interrupted.status, 200);
  assert.equal(interrupted.body.status, 'interrupted');
  assert.deepEqual((await call(`${prefix}/state`)).body.running, []);
  function normalize(reply, token) {
    const {session: id, ...fields} = reply.body;
    assert.match(id, /^[0-9a-f-]{36}$/);
    const store = new Store(fixture.child);
    try {
      const record = store.get(`session:${id}`);
      assert.equal(record?.id, id);
      assert.equal(record.actor, fields.agent);
      assert.equal(record.teamRun, true);
      assert.equal(store.database.prepare('SELECT agent FROM team_dispatch WHERE session_id=?').get(id)?.agent,
        fields.agent);
    } finally { store.close(); }
    return {status: reply.status, body: {...fields, session: token}};
  }
  return {malformed, denied, busy, completed: normalize(completed, 'completed session'),
    interrupted: normalize(interrupted, 'interrupted session')};
}

let node, nodeInstance, rust, rustExit;
try {
  const expected = await seed('node', localTransport);
  const actual = await seed('rust');
  nodeInstance = open(expected.database, localTransport);
  node = server(nodeInstance.app, fileURLToPath(new URL('../src/interfaces', import.meta.url)), 0);
  node.listen(0, '127.0.0.1');
  await once(node, 'listening');
  const nodeResult = await exercise((path, body) => send(node.address().port, path, body, 0), expected);

  const env = {...process.env, TEAMHARNESS_FIXTURE_EXIT_ON_STDIN_EOF: '1'};
  delete env.TEAMHARNESS_CANDIDATE_PROVIDER_CONFIG;
  rust = spawn(api, ['serve-runtime', actual.database, host, dispatch, '--pi-node', process.execPath],
    {env, stdio: ['pipe', 'pipe', 'pipe']});
  rustExit = once(rust, 'exit');
  let diagnostics = '';
  rust.stderr.setEncoding('utf8').on('data', data => { diagnostics += data; });
  const output = createInterface({input: rust.stdout});
  const [ready] = await Promise.race([once(output, 'line', {signal: AbortSignal.timeout(5000)}),
    rustExit.then(() => assert.fail(diagnostics))]);
  const port = Number(JSON.parse(ready).address.split(':').at(-1));
  const rustResult = await exercise((path, body) => send(port, path, body), actual)
    .catch(error => { throw new Error(diagnostics || 'Rust loopback assertion failed', {cause: error}); });
  assert.deepEqual(rustResult, nodeResult);
  assert.deepEqual(rows(actual.child), rows(expected.child));
  assert.deepEqual(rows(actual.database), []);
  console.log('PASS Node/Rust manual run: validation, busy, parallel completion, stop, dispatch context, isolation');

  rust.stdin.end();
  await rustExit;
  await new Promise(resolve => node.close(resolve));
  nodeInstance.close();
  node = nodeInstance = rust = null;

  for (const scenario of ['offline', 'missing_key', 'missing_preset']) {
    const profile = config.profiles[config.active];
    profile.network = scenario !== 'offline';
    profile.credential_ref = 'env:TEAMHARNESS_R5_RUN_TEST_NO_SUCH_KEY';
    delete process.env.TEAMHARNESS_R5_RUN_TEST_NO_SUCH_KEY;
    const nodeFixture = await seed(`node-config-${scenario}`);
    const rustFixture = await seed(`rust-config-${scenario}`);
    const presets = {...config.agent_presets};
    if (scenario === 'missing_preset') delete presets.B;
    nodeInstance = open(nodeFixture.database, undefined, presets);
    node = server(nodeInstance.app, fileURLToPath(new URL('../src/interfaces', import.meta.url)), 0);
    node.listen(0, '127.0.0.1');
    await once(node, 'listening');
    const filename = join(temp, `provider-${scenario}.json`);
    writeFileSync(filename, JSON.stringify({...config, agent_presets: presets}));
    rust = spawn(api, ['serve-runtime', rustFixture.database, host, dispatch, '--pi-node', process.execPath],
      {env: {...env, TEAMHARNESS_CANDIDATE_PROVIDER_CONFIG: filename}, stdio: ['pipe', 'pipe', 'pipe']});
    rustExit = once(rust, 'exit');
    const stream = createInterface({input: rust.stdout});
    const [buffer] = await once(stream, 'line', {signal: AbortSignal.timeout(5000)});
    const port = Number(JSON.parse(buffer).address.split(':').at(-1));
    const body = {agent: 'B', prompt: 'must not be dispatched'};
    const expected = await send(node.address().port, `${nodeFixture.prefix}/run`, body, 0);
    assert.equal(expected.status, 400);
    assert.equal(expected.body.error, scenario === 'missing_key' ? 'missing_key' : 'network');
    assert.deepEqual(await send(port, `${rustFixture.prefix}/run`, body), expected);
    for (const fixture of [nodeFixture, rustFixture]) {
      assert.deepEqual(rows(fixture.child), []);
      const store = new Store(fixture.child);
      try { assert.deepEqual(store.list('session:'), []); } finally { store.close(); }
    }
    console.log(`PASS Node/Rust ${scenario}: exact rejection, zero dispatches and sessions`);
    rust.stdin.end();
    await rustExit;
    await new Promise(resolve => node.close(resolve));
    nodeInstance.close();
    node = nodeInstance = rust = null;
  }
} finally {
  nodeInstance?.app.closeConversations();
  if (node) await new Promise(resolve => node.close(resolve));
  nodeInstance?.close();
  if (rust) {
    rust.stdin.end();
    await rustExit;
  }
  rmSync(temp, {recursive: true, force: true});
}
