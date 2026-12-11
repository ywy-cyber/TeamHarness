import assert from 'node:assert/strict';
import {spawn, spawnSync} from 'node:child_process';
import {once} from 'node:events';
import {mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync} from 'node:fs';
import {createServer} from 'node:https';
import {join, resolve} from 'node:path';
import {createInterface} from 'node:readline';
import {setTimeout as delay} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';
import {ConversationApplication} from '../src/application/conversations.mjs';
import {Store} from '../src/infrastructure/store.mjs';

const [http, host, worker, port, mode] = process.argv.slice(2);
assert(http && host && worker && /^\d+$/.test(port) && Number(port) >= 1024 && Number(port) <= 65535 && Number(port) !== 8765);
assert(['baseline', 'candidate'].includes(mode));
const project = realpathSync(fileURLToPath(new URL('../', import.meta.url)));
const work = mkdtempSync(join(project, 'tmp/r5-ops-command-matrix-'));
const seen = [];
const providerErrors = [];
const runs = [];
const completedRuns = [];
let gateway, service, exited, node;

function open(file, settings) {
  const store = new Store(file);
  const app = new ConversationApplication(store, settings.profiles.proposed, {
    databasePath: file, profiles: settings.profiles, presets: settings.agent_presets,
    defaultProfile: settings.active, participants: ['A'],
  });
  return {app, store, close() { app.closeConversations(); store.close(); }};
}

async function fixture(name, settings) {
  const file = join(work, `${name}.sqlite`);
  const root = open(file, settings);
  const session = await root.app.dispatch('POST', '/api/v2/conversations', {title: '独立会话', agents: ['B']});
  return {file, root, session: session.id, saved: join(`${file}.conversations`, `${session.id}.sqlite`)};
}

function comparable(value) {
  if (Array.isArray(value)) return value.map(comparable);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value)
    .filter(([key]) => !['created_at', 'updated_at', 'used_at', 'closed_at', 'session'].includes(key))
    .map(([key, entry]) => [key, key === 'expires_at' ? entry - value.created_at : comparable(entry)]));
}

try {
  const cert = join(work, 'cert.pem');
  const key = join(work, 'key.pem');
  const tls = spawnSync('openssl', ['req', '-x509', '-nodes', '-newkey', 'rsa:2048', '-days', '1',
    '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1', '-keyout', key, '-out', cert],
  {encoding: 'utf8', timeout: 10_000});
  assert.ifError(tls.error);
  assert.equal(tls.status, 0, tls.stderr);
  gateway = createServer({key: readFileSync(key), cert: readFileSync(cert)}, async (request, response) => {
    try {
      assert.equal(request.url, '/v1/chat/completions');
      assert.equal(request.headers.authorization, 'Bearer synthetic-ops-command-key');
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks));
      assert.equal(body.stream, true);
      const content = JSON.stringify(body.messages);
      const marker = [...content.matchAll(/OPS_(?:ROOT|SAVED|TASK|EVENT)_RUN/g)].at(-1)?.[0];
      assert(marker, 'received work other than the explicitly requested runs');
      assert.equal(body.model, ['OPS_SAVED_RUN', 'OPS_EVENT_RUN'].includes(marker) ? 'ops-saved' : 'ops-root');
      const tools = body.tools.map(entry => entry.function.name);
      assert(tools.includes('stop_working') && !tools.some(name => name.startsWith('fixture_')), JSON.stringify(tools));
      const slash = ['OPS_TASK_RUN', 'OPS_EVENT_RUN'].includes(marker);
      const count = seen.filter(entry => entry === marker).length;
      assert(count < (slash ? 2 : 1), `unexpected provider continuation: ${marker}`);
      seen.push(marker);
      const respond = () => {
        const [name, value] = slash && count === 0 ? ['broadcast_to_team', {text: `${marker}_OK`, audience: 'user'}] :
          ['stop_working', {action: 'stop', reason: 'matrix finished'}];
        const chunk = (delta, finish_reason) => `data: ${JSON.stringify({choices: [{index: 0, delta, finish_reason}]})}\n\n`;
        response.writeHead(200, {'Content-Type': 'text/event-stream'});
        response.end(chunk({tool_calls: [{index: 0, id: `stop-${seen.length}`, type: 'function', function: {
          name, arguments: JSON.stringify(value),
        }}]}, null) + chunk({}, 'tool_calls') + 'data: [DONE]\n\n');
      };
      if (marker === 'OPS_SAVED_RUN') runs.push(respond);
      else respond();
    } catch (error) { providerErrors.push(error.message); response.destroy(); }
  });
  gateway.listen(0, '127.0.0.1');
  await once(gateway, 'listening');
  const settings = JSON.parse(readFileSync(join(project, 'configs/teamharness.example.json')));
  settings.agent_presets = {A: 'proposed', B: 'saved', C: 'proposed', D: 'offline'};
  Object.assign(settings.profiles.proposed, {network: true, workspace: work, model: 'ops-root', tools: ['view'],
    base_url: `https://127.0.0.1:${gateway.address().port}/v1`, credential_ref: 'env:R5_OPS_COMMAND_KEY'});
  settings.profiles.saved = {...settings.profiles.proposed, model: 'ops-saved'};
  settings.profiles.offline = {...settings.profiles.proposed, network: false};
  process.env.R5_OPS_COMMAND_KEY = 'synthetic-ops-command-key';
  const config = join(work, 'operator.json');
  writeFileSync(config, JSON.stringify(settings));
  const web = join(work, 'web');
  mkdirSync(web);
  writeFileSync(join(web, 'index.html'), '<title>command matrix</title>');
  const expected = await fixture('node', settings);
  node = expected.root;
  const actual = await fixture('rust', settings);
  actual.root.close();
  const env = {...process.env, NODE_EXTRA_CA_CERTS: cert, TEAMHARNESS_FIXTURE_EXIT_ON_STDIN_EOF: '1',
    TEAMHARNESS_CANDIDATE_PROVIDER_CONFIG: join(work, 'unapproved-fixture-config.json')};
  service = spawn(resolve(http), ['serve-operations', '--approve-write-root', actual.file, config, web, port,
    resolve(host), resolve(worker), '--pi-node', realpathSync(process.execPath)], {env, stdio: ['pipe', 'pipe', 'pipe']});
  exited = once(service, 'close');
  let stderr = '';
  service.stderr.on('data', chunk => { stderr += chunk; });
  const lines = createInterface({input: service.stdout});
  const ready = await Promise.race([once(lines, 'line'), exited.then(() => null)]);
  assert(ready, stderr);
  assert.equal(JSON.parse(ready[0]).address, `127.0.0.1:${port}`);
  const getPath = (scope, action, id) => `/api/v2${scope === 'short' ? '' : `/conversations/${scope === 'saved' ? id : 'default'}`}/${action}`;
  const send = async (scope, action, body) => {
    const response = await fetch(`http://127.0.0.1:${port}${getPath(scope, action, actual.session)}`, {
      signal: AbortSignal.timeout(15000), ...(body === undefined ? {} : {method: 'POST',
        headers: {'Content-Type': 'application/json'}, body: JSON.stringify(body)}),
    });
    return {status: response.status, body: await response.json()};
  };
  const oracle = async (scope, action, body) => {
    try { return {status: 200, body: await node.app.dispatch(body === undefined ? 'GET' : 'POST', getPath(scope, action, expected.session), body)}; }
    catch (error) { return {status: 400, body: {error: error.code, message: error.message}}; }
  };
  assert.deepEqual(seen, []);
  for (const scope of ['short', 'saved']) {
    const initial = scope === 'saved' ? 'B' : 'A';
    const task = {text: `/new_task 核对 | 比较合成结果 | 保留独立验收 @${initial}`, run: false, request_id: 'ops-command-key'};
    for (const body of [{text: '/help'}, {text: '/list_agent'}, {text: '/add_agent @C'},
      {text: '/list_agent'}, {text: '/remove_agent @C'}, task, task,
      {...task, text: task.text.replace('核对', '冲突')},
      {text: `/satisfy_task T-0001 核对结果 @正文`}, {text: `/event 事项 | 合成正文 @${initial}`, run: false}]) {
      const contract = await oracle(scope, 'chat', body);
      assert.equal(contract.status, body.text.includes('冲突') ? 400 : 200, JSON.stringify(contract));
      const result = await send(scope === 'short' && body === task ? 'default' : scope, 'chat', body);
      if (mode === 'candidate') assert.deepEqual(comparable(result), comparable(contract), `${scope} ${body.text}`);
      else assert.match(JSON.stringify(result), /operations mode does not admit Agent runs/, `${scope} ${body.text}`);
      console.log(`${scope} ${body.text.split(' ')[0]} Node=${contract.status} Rust=${result.status} ${result.body.error ?? result.body.kind}`);
    }
  }
  assert.deepEqual(seen, [], 'slash run:false and read-only commands must not call the provider');
  if (mode === 'baseline') {
    assert.equal((await oracle('short', 'run', {})).body.error, 'agent');
    assert.equal((await oracle('saved', 'run', {agent: 'A'})).body.error, 'permission');
    for (const [scope, agent] of [['short', 'A'], ['saved', 'B']]) {
      const denied = await send(scope, 'run', {agent});
      assert.equal(denied.body.error, 'network');
      console.log(`${scope} /run Rust=${denied.status} ${denied.body.error}`);
    }
  } else {
    for (const [scope, body] of [['short', {}], ['saved', {agent: 'A'}]]) {
      assert.deepEqual(await send(scope, 'run', body), await oracle(scope, 'run', body));
    }
    const saved = send('saved', 'run', {agent: 'B', prompt: 'OPS_SAVED_RUN'});
    saved.catch(() => {});
    for (let turns = 0; !runs.length && turns < 200; turns++) await delay(25);
    assert.equal(runs.length, 1, JSON.stringify(providerErrors));
    assert.deepEqual((await send('saved', 'state')).body.running, ['B']);
    assert.deepEqual((await send('default', 'state')).body.running, []);
    assert.deepEqual(await send('saved', 'run', {agent: 'B', prompt: 'duplicate'}), {status: 200, body: {status: 'busy', agent: 'B'}});
    const root = await send('default', 'run', {agent: 'A', prompt: 'OPS_ROOT_RUN'});
    assert.equal(root.status, 200, JSON.stringify(root));
    assert.equal(root.body.status, 'ended');
    runs.shift()();
    const savedResult = await saved;
    assert.equal(savedResult.status, 200, JSON.stringify(savedResult));
    assert.equal(savedResult.body.status, 'ended');
    assert.deepEqual(seen.sort(), ['OPS_ROOT_RUN', 'OPS_SAVED_RUN']);
    assert.deepEqual(providerErrors, []);
    completedRuns.push([actual.file, root.body], [actual.saved, savedResult.body]);
    console.log('manual run: Node error parity, two Pi completions, saved busy and concurrent default run');
    const added = await send('saved', 'chat', {text: '/add_agent @D'});
    assert.equal(added.status, 200, JSON.stringify(added));
    const offlineEvent = await send('saved', 'chat', {text: '/event 本地待办 @D'});
    assert.equal(offlineEvent.status, 200, JSON.stringify(offlineEvent));
    assert.equal(offlineEvent.body.run_status, 'offline');
    assert.equal(offlineEvent.body.dispatched, false);
    const task = {text: '/new_task OPS_TASK_RUN @A', request_id: 'online-ops-task'};
    const event = {text: '/event OPS_EVENT_RUN @B @D --task T-0001'};
    const [taskAccepted, eventAccepted] = await Promise.all([send('short', 'chat', task), send('saved', 'chat', event)]);
    for (const result of [taskAccepted, eventAccepted]) {
      assert.equal(result.status, 200, JSON.stringify(result));
      assert.equal(result.body.dispatched, true);
    }
    const replay = await send('default', 'chat', task);
    assert.equal(replay.body.replayed, true);
    assert.equal(replay.body.dispatched, false);
    for (const [scope, marker, taskId, eventId] of [
      ['short', 'OPS_TASK_RUN', taskAccepted.body.task.id, null],
      ['saved', 'OPS_EVENT_RUN', 'T-0001', eventAccepted.body.event.id],
    ]) {
      let state, speech;
      for (let turns = 0; turns < 200; turns++) {
        state = (await send(scope, 'state')).body;
        speech = state.messages.find(message => message.body === `${marker}_OK`);
        if (speech && !state.running.length && !state.queued.length) break;
        await delay(25);
      }
      assert(speech, JSON.stringify(providerErrors));
      assert.equal(speech.task_id, taskId);
      assert.equal(speech.event_id, eventId);
      assert.deepEqual(state.running, []);
      assert.deepEqual(state.dispatch_needs_check, []);
      assert.equal(state.messages.some(message => message.body.startsWith(scope === 'short' ? 'OPS_EVENT_RUN' : 'OPS_TASK_RUN')), false);
    }
    assert.deepEqual(seen.sort(), ['OPS_EVENT_RUN', 'OPS_EVENT_RUN', 'OPS_ROOT_RUN', 'OPS_SAVED_RUN', 'OPS_TASK_RUN', 'OPS_TASK_RUN']);
    assert.deepEqual(providerErrors, []);
    console.log('slash dispatch: per-session task/event Pi, anchored speech, offline target skipped, retry does not run again');
  }
  service.stdin.end();
  assert.equal((await exited)[0], 0, stderr);
  service = undefined;
  for (const file of [actual.file, actual.saved]) {
    const store = new Store(file);
    try {
      const tasks = store.database.prepare('SELECT team_id,status FROM ledger_task ORDER BY id').all();
      assert.deepEqual(tasks.map(row => ({...row})), mode === 'baseline' ? [] : [
        {team_id: 'default', status: 'done'}, ...(file === actual.file ? [{team_id: 'default', status: 'active'}] : []),
      ]);
      for (const [, run] of completedRuns.filter(([database]) => database === file)) {
        const record = store.get(`session:${run.session}`);
        assert.equal(record.actor, run.agent);
        assert.equal(record.status, 'ended');
        assert.equal(store.database.prepare('SELECT status FROM team_dispatch WHERE session_id=?').get(run.session).status, 'finished');
      }
      if (mode === 'candidate') {
        const marker = file === actual.file ? 'OPS_TASK_RUN_OK' : 'OPS_EVENT_RUN_OK';
        const row = store.database.prepare(`SELECT m.task_id,m.event_id,s.task_id AS stream_task,s.event_id AS stream_event
          FROM ledger_message m JOIN stream s ON s.team_id=m.team_id AND s.ref_id=m.id AND s.kind=m.kind
          WHERE m.kind='speech' AND m.body=?`).get(marker);
        assert(row && row.task_id);
        assert.equal(row.stream_task, row.task_id);
        assert.equal(row.stream_event, row.event_id);
        assert.equal(Boolean(row.event_id), file === actual.saved);
      }
    } finally { store.close(); }
  }
  console.log(`PASS ${mode}: Node-created root/saved; no startup model calls; real command responses and Node reopen`);
} finally {
  if (service) { service.kill(); await exited; }
  node?.close();
  gateway?.closeAllConnections();
  gateway?.close();
  rmSync(work, {recursive: true, force: true});
}
