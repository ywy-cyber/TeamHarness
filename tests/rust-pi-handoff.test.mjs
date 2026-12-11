import assert from 'node:assert/strict';
import {spawn, execFileSync} from 'node:child_process';
import {once} from 'node:events';
import {mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync} from 'node:fs';
import {createServer} from 'node:https';
import {isAbsolute, join} from 'node:path';
import {createInterface} from 'node:readline';
import {setTimeout as sleep} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';
import test from 'node:test';
import {ConversationApplication} from '../src/application/conversations.mjs';
import {ledgerTools} from '../src/application/ledger-tools.mjs';
import {Ledger} from '../src/infrastructure/ledger.mjs';
import {SqliteDispatch} from '../src/infrastructure/sqlite-dispatch.mjs';
import {Store} from '../src/infrastructure/store.mjs';
import {Trace} from '../src/infrastructure/trace.mjs';
import {providerConfigEnv} from '../src/prototypes/team-runtime-host/provider-settings.mjs';
import {settingsFor} from './accept.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const build = process.env.R5_HANDOFF_DEBUG;
const operationsPort = process.env.R5_HANDOFF_OPERATIONS_PORT;
const prompt = '请说明需要我裁决什么';
const speech = '请用户裁决是否继续';
const reason = '等待用户给出裁决';
const followup = '用户同意继续';
const resumed = '已经收到用户裁决';
const invalid = [
  [{action: 'report', reason}, 'arguments', 'handoff只支持handoff'],
  [{action: 'handoff', reason: '  '}, 'handoff', '交还控制权须说明Agent与原因'],
];
const valid = {action: 'handoff', reason: ` ${reason} `};
const projectMessage = ({kind, source, body, targets, task_id, event_id, reply_to, points}) =>
  ({kind, source, body, targets, task_id, event_id, reply_to, points});
const expected = {kind: 'handoff', source: 'A', body: reason, targets: ['user'],
  task_id: null, event_id: null, reply_to: null, points: []};

test('Node V2 handoff uses bound actor, records status, and rejects invalid requests without writes', async () => {
  const directory = mkdtempSync(join(root, 'tmp/g126-node-'));
  const store = new Store(join(directory, 'node.sqlite'));
  try {
    const ledger = new Ledger(store, {teamId: 'fixture', participants: ['A']});
    const tool = ledgerTools(ledger, {actor: 'A'}).find(({name}) => name === 'handoff');
    assert.deepEqual(tool.parameters.required, ['action', 'reason']);
    assert.deepEqual(Object.keys(tool.parameters.properties), ['action', 'reason']);
    assert.equal(tool.parameters.additionalProperties, false);
    ledger.appendMessage({kind: 'speech', source: 'A', targets: ['user'], text: speech});
    const snapshot = () => [ledger.listMessages(), ledger.recentStream(), ledger.agentState('A')];
    const before = snapshot();
    for (const [args, code, text] of invalid) {
      const reply = await tool.execute('invalid', args);
      assert.deepEqual(reply.details, {ok: false, code, recoverable: true});
      assert.equal(reply.content[0].text, `${code}: ${text}`);
      assert.deepEqual(snapshot(), before);
    }
    const reply = await tool.execute('valid', valid);
    assert.deepEqual(reply.details, {ok: true});
    assert.deepEqual(projectMessage(JSON.parse(reply.content[0].text)), expected);
    assert.deepEqual(ledger.listMessages().map(message => message.kind), ['speech', 'handoff']);
    assert.deepEqual(ledger.recentStream().filter(entry => entry.kind === 'handoff')
      .map(entry => projectMessage(entry.payload.message)), [expected]);
    assert.deepEqual(ledger.agentState('A'), before[2]);
  } finally { store.close(); }
});

for (const operations of [false, true]) test(`${operations ? 'explicit operations saved session' : 'unified fixture'} executes Node handoff with real Pi`,
  {skip: (!build && 'set R5_HANDOFF_DEBUG to the absolute frozen debug directory') ||
    (operations && !operationsPort && 'set R5_HANDOFF_OPERATIONS_PORT to an unused non-production port'), timeout: 25_000},
  async context => {
    assert(isAbsolute(build));
    if (operations) assert(/^\d+$/.test(operationsPort) && Number(operationsPort) >= 1024 &&
      Number(operationsPort) <= 65535 && Number(operationsPort) !== 8765);
    const directory = realpathSync(mkdtempSync(join(root, 'tmp/g126-candidate-')));
    const runtime = join(directory, 'handoff.r5-runtime');
    const rootDatabase = join(directory, 'harness.sqlite');
    const team = operations ? 'default' : 'fixture';
    const profile = settingsFor(directory);
    const settings = {active: 'local', agent_presets: {A: 'local'}, profiles: {local: profile}};
    let saved, file;
    if (operations) {
      const seed = new Store(rootDatabase);
      const app = new ConversationApplication(seed, profile, {databasePath: rootDatabase,
        presets: settings.agent_presets, profiles: settings.profiles, defaultProfile: 'local', participants: ['A']});
      try {
        saved = await app.dispatch('POST', '/api/v2/conversations', {title: '隔离交还控制权', agents: ['A']});
        await app.dispatch('POST', '/api/v2/chat', {text: '默认会话原有记录', run: false});
      } finally { app.closeConversations(); seed.close(); }
      file = join(`${rootDatabase}.conversations`, `${saved.id}.sqlite`);
    } else {
      mkdirSync(runtime);
      file = join(runtime, 'root.manual-dispatch-fixture.sqlite');
      const seed = new Store(file);
      try {
        for (const marker of ['rust-r4-candidate', 'rust-manual-dispatch', 'r5-runtime-writer']) seed.put(`fixture:${marker}`, true);
        seed.put('fixture:rust-r4-recovery-team', team);
        seed.put('active-profile', 'local');
        seed.put('agent-settings:A', {tools: []});
        new Ledger(seed, {teamId: team, participants: ['A']});
        new SqliteDispatch(seed);
        new Trace(seed).initialize();
      } finally { seed.close(); }
    }

    const key = join(directory, 'key.pem');
    const cert = join(directory, 'cert.pem');
    execFileSync('openssl', ['req', '-x509', '-nodes', '-newkey', 'rsa:2048', '-days', '1',
      '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1', '-keyout', key, '-out', cert], {stdio: 'ignore'});
    const script = [['broadcast_to_team', {text: speech, audience: 'user'}],
      ...invalid.map(([args]) => ['handoff', args]), ['handoff', valid],
      ['stop_working', {action: 'stop', reason: '已交还'}],
      ['broadcast_to_team', {text: resumed, audience: 'user'}],
      ['stop_working', {action: 'stop', reason: '已恢复'}]];
    const errors = [];
    let requests = 0;
    const provider = createServer({cert: readFileSync(cert), key: readFileSync(key)}, async (request, response) => {
      try {
        assert.equal(request.url, '/v1/chat/completions');
        assert.equal(request.headers.authorization, 'Bearer g126-fixture');
        let raw = '';
        for await (const chunk of request) raw += chunk;
        const body = JSON.parse(raw);
        const step = requests++;
        const handoff = body.tools.find(tool => tool.function.name === 'handoff');
        assert(handoff, 'candidate native Pi wire does not advertise fixed tool handoff with tools=[]');
        assert.deepEqual(handoff.function.parameters.required, ['action', 'reason']);
        assert.deepEqual(Object.keys(handoff.function.parameters.properties).sort(), ['action', 'reason']);
        assert.equal(handoff.function.parameters.additionalProperties, false);
        if (step >= 2 && step <= 4) {
          const result = body.messages.find(message => message.tool_call_id === `handoff-${step - 1}`);
          if (step <= 3) assert.equal(result?.content, invalid[step - 2].slice(1).join(': '));
          else assert.deepEqual(projectMessage(JSON.parse(result.content)), expected);
        }
        if (step === 5) assert(body.messages.some(message => message.role === 'user' && message.content.includes(followup)));
        const [name, args] = script[step];
        const frame = (delta, finish_reason) => `data: ${JSON.stringify({choices: [{index: 0, delta, finish_reason}]})}\n\n`;
        response.writeHead(200, {'Content-Type': 'text/event-stream'});
        response.end(frame({tool_calls: [{index: 0, id: `handoff-${step}`, type: 'function',
          function: {name, arguments: JSON.stringify(args)}}]}, null) + frame({}, 'tool_calls') + 'data: [DONE]\n\n');
      } catch (error) { errors.push(error.message); response.destroy(); }
    });
    provider.listen(0, '127.0.0.1');
    await once(provider, 'listening');
    context.after(async () => {
      const stopped = once(provider, 'close');
      provider.close();
      provider.closeAllConnections();
      await stopped;
    });
    const config = join(directory, 'provider.json');
    settings.profiles.local = {...profile, provider_id: 'loopback', model: 'g126-local', network: true, timeout_ms: 3000,
      base_url: `https://127.0.0.1:${provider.address().port}/v1`, credential_ref: 'env:G126_KEY',
    };
    writeFileSync(config, JSON.stringify(settings));
    const binary = name => join(build, `teamharness-${name}`);
    const web = join(directory, 'web');
    mkdirSync(web);
    writeFileSync(join(web, 'index.html'), '<title>isolated handoff</title>');
    const args = operations ? ['serve-operations', '--approve-write-root', rootDatabase, config, web, operationsPort] :
      ['serve-runtime', file];
    const candidate = spawn(binary('r5-sealed-api'), [...args, binary('team-runtime-host'),
      binary('sqlite-manual-dispatch'), '--pi-node', realpathSync(process.execPath)], {cwd: root,
      env: {HOME: process.env.HOME, PATH: process.env.PATH, NODE_EXTRA_CA_CERTS: cert,
        [providerConfigEnv]: operations ? join(directory, 'must-not-be-read.json') : config,
        G126_KEY: 'g126-fixture', TEAMHARNESS_FIXTURE_EXIT_ON_STDIN_EOF: '1'},
      stdio: ['pipe', 'pipe', 'pipe']});
    candidate.stdin.on('error', () => {});
    const exited = once(candidate, 'close');
    let diagnostics = '';
    candidate.stderr.on('data', chunk => { diagnostics += chunk; });
    let stopping;
    const stopCandidate = () => stopping ??= (async () => {
      candidate.stdin.end();
      const guard = setTimeout(() => candidate.kill(), 2000);
      try { assert.deepEqual(await exited, [0, null], diagnostics); } finally { clearTimeout(guard); }
    })();
    context.after(stopCandidate);
    const lines = createInterface({input: candidate.stdout});
    const ready = await Promise.race([once(lines, 'line', {signal: AbortSignal.timeout(5000)}), exited.then(() => null)]);
    assert(ready, diagnostics);
    const {address} = JSON.parse(ready[0]);
    assert.match(address, /^127\.0\.0\.1:[1-9]\d*$/);
    assert.notEqual(address, '127.0.0.1:8765');
    if (operations) assert.equal(address, `127.0.0.1:${operationsPort}`);
    async function request(endpoint, body, prefix = saved ? `conversations/${saved.id}/` : '') {
      const response = await fetch(`http://${address}/api/v2/${prefix}${endpoint}`, {signal: AbortSignal.timeout(3000),
        ...(body && {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(body)})});
      assert.equal(response.status, 200);
      return response.json();
    }
    assert.equal((await request('chat', {text: prompt})).deferred, false);
    async function settled(count) {
      let state;
      for (let attempt = 0; attempt < 250; attempt++) {
        state = await request('state');
        if (errors.length || (requests >= count && !state.running.length && !state.queued.length)) break;
        await sleep(20);
      }
      assert.deepEqual(errors, [], errors.join('\n'));
      assert.equal(requests, count, diagnostics);
      assert.deepEqual([state.running, state.queued, state.dispatch_needs_check], [[], [], []]);
      return state;
    }
    const state = await settled(5);
    assert.deepEqual(state.messages.filter(message => message.kind === 'speech').map(message => message.body), [speech]);
    assert.deepEqual(state.messages.filter(message => message.kind === 'handoff').map(projectMessage), [expected]);
    assert.deepEqual(state.stream.filter(entry => entry.kind === 'handoff')
      .map(entry => projectMessage(entry.payload.message)), [expected]);
    await sleep(100);
    assert.equal(requests, 5, 'handoff must not dispatch another turn on its own');
    assert.equal((await request('chat', {text: followup})).deferred, false);
    const continued = await settled(script.length);
    assert.deepEqual(continued.messages.filter(message => message.kind === 'speech').map(message => message.body), [speech, resumed]);
    assert.deepEqual(continued.messages.filter(message => message.kind === 'handoff').map(projectMessage), [expected]);
    assert(continued.messages.every(message => message.team_id === team));
    if (operations) assert.deepEqual((await request('state', undefined, '')).messages.map(message => message.body), ['默认会话原有记录']);
    await stopCandidate();
    const reader = new Store(file);
    try {
      const ledger = new Ledger(reader, {teamId: team});
      assert.deepEqual(ledger.listMessages().filter(message => message.kind === 'handoff').map(projectMessage), [expected]);
      const rows = reader.database.prepare(`SELECT stream.kind, stream.summary, ledger_search.index_text
        FROM stream JOIN ledger_search ON ledger_search.rowid=stream.seq WHERE stream.kind='handoff'`).all();
      assert.equal(rows.length, 1);
      assert.equal(rows[0].summary, 'A 在群聊发言');
      assert(rows[0].index_text.includes(reason));
    } finally { reader.close(); }
  });
