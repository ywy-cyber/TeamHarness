import assert from 'node:assert/strict';
import {spawn, spawnSync} from 'node:child_process';
import {once} from 'node:events';
import {mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync} from 'node:fs';
import {createServer} from 'node:https';
import {join, resolve} from 'node:path';
import {createInterface} from 'node:readline';
import {test} from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';
import {ConversationApplication} from '../src/application/conversations.mjs';
import {Store} from '../src/infrastructure/store.mjs';
import {openContextReader} from '../src/prototypes/team-runtime-host/context.mjs';
import {providerConfigEnv} from '../src/prototypes/team-runtime-host/provider-settings.mjs';

const project = realpathSync(fileURLToPath(new URL('../', import.meta.url)));
const args = process.argv.slice(2);
const rootIdentity = file => {
  const stat = statSync(file, {bigint: true});
  return `${stat.dev}:${stat.ino}`;
};

async function seed(work) {
  const settings = JSON.parse(readFileSync(join(project, 'configs/teamharness.example.json')));
  settings.agent_presets = {A: 'proposed', B: 'saved'};
  const profile = settings.profiles.proposed;
  Object.assign(profile, {workspace: work, model: 'ops-root'});
  settings.profiles.saved = {...profile, model: 'ops-saved'};
  const file = join(work, 'harness.sqlite');
  const store = new Store(file);
  const app = new ConversationApplication(store, profile, {
    databasePath: file, presets: settings.agent_presets, profiles: settings.profiles,
    defaultProfile: settings.active, participants: ['A'],
  });
  let saved;
  try {
    saved = await app.dispatch('POST', '/api/v2/conversations', {title: '保存会话', agents: ['B']});
    await app.dispatch('POST', '/api/v2/chat', {text: 'history root', run: false});
    await app.dispatch('POST', `/api/v2/conversations/${saved.id}/chat`, {text: 'history saved', run: false});
  } finally { app.closeConversations(); store.close(); }
  return {file, settings, saved, child: join(`${file}.conversations`, `${saved.id}.sqlite`)};
}

function records(file, fn) {
  const store = new Store(file);
  try { return fn(store.database, store); } finally { store.close(); }
}

test('Pi context binds current claims to canonical Node root and saved identities', async () => {
  const work = mkdtempSync(join(project, 'tmp/r5-ops-scope-'));
  try {
    const {file, saved, child} = await seed(work);
    for (const [database, session, agent, previous] of [
      [file, 'default', 'A', 'history root'], [child, saved.id, 'B', 'history saved'],
    ]) {
      const [id, generation] = records(database, (db, store) => {
        assert.deepEqual(db.prepare('SELECT DISTINCT team_id FROM ledger_roster WHERE active=1').all().map(x => x.team_id), ['default']);
        const generation = store.get('control:run-generation') ?? 0;
        const inserted = db.prepare(`INSERT INTO team_dispatch(generation,agent,context,status,claimant_pid)
          VALUES (?,?,'{"replyMode":"user_chat"}','claimed',?)`).run(generation, agent, process.pid);
        return [Number(inserted.lastInsertRowid), generation];
      });
      const operation = {session, identity: rootIdentity(database), root: file, rootIdentity: rootIdentity(file)};
      const scope = {id, generation, owner: process.pid, operation};
      assert.throws(() => openContextReader(database, {...scope, operation: undefined}), /isolated fixture/);
      assert.throws(() => openContextReader(database, {...scope, operation: {...operation, identity: '0:0'}}), /provider_config/);
      const denied = openContextReader(database, {...scope, owner: process.pid + 1});
      try { assert.throws(() => denied.readRunContext(), /control_stop/); } finally { denied.close(); }
      const reader = openContextReader(database, scope);
      try {
        assert.equal(reader.readRunContext().toolScope.agent, agent);
        assert.equal(reader.readModelScope().saved, session !== 'default');
        const context = reader.readPreload({chatCursor: 0, inboxCursor: 0, broadcastCursor: 0});
        assert(JSON.stringify(context.messages).includes(previous));
      } finally { reader.close(); }
    }
  } finally { rmSync(work, {recursive: true, force: true}); }
});

if (args.length) test('explicit operations Pi sends only new work from the correct physical session', {timeout: 30_000}, async () => {
  const [http, host, worker, port] = args;
  assert(args.length === 4 && /^\d+$/.test(port) && Number(port) >= 1024 && Number(port) <= 65535 && Number(port) !== 8765);
  const work = mkdtempSync(join(project, 'tmp/r5-ops-online-'));
  const calls = [];
  const errors = [];
  let server, terminate;
  try {
    const {file, settings, saved, child} = await seed(work);
    const web = join(work, 'web');
    mkdirSync(web);
    writeFileSync(join(web, 'index.html'), '<title>operations probe</title>');
    const cert = join(work, 'cert.pem');
    const key = join(work, 'key.pem');
    const openssl = spawnSync('openssl', ['req', '-x509', '-nodes', '-newkey', 'rsa:2048', '-days', '1',
      '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1', '-keyout', key, '-out', cert],
    {encoding: 'utf8', timeout: 10_000});
    assert.ifError(openssl.error);
    assert.equal(openssl.status, 0, openssl.stderr);
    server = createServer({key: readFileSync(key), cert: readFileSync(cert)}, async (request, response) => {
      try {
        let raw = '';
        for await (const chunk of request) raw += chunk;
        const body = JSON.parse(raw);
        assert.equal(request.url, '/v1/chat/completions');
        assert.equal(request.headers.authorization, 'Bearer synthetic-ops-key');
        assert.equal(body.stream, true);
        assert(['ops-root', 'ops-saved'].includes(body.model));
        const suffix = body.model === 'ops-root' ? 'root' : 'saved';
        const narrative = JSON.stringify(body.messages);
        assert(narrative.includes(`history ${suffix}`) && narrative.includes(`new ${suffix}`));
        assert(!narrative.includes(suffix === 'root' ? 'history saved' : 'history root'));
        const seen = calls.filter(model => model === body.model).length;
        calls.push(body.model);
        assert(seen < 2);
        const [name, value] = seen === 0 ? ['broadcast_to_team', {text: `SSE_${suffix}`, audience: 'user'}]
          : ['stop_working', {action: 'stop', reason: 'done'}];
        const frame = (delta, finish_reason) => `data: ${JSON.stringify({choices: [{index: 0, delta, finish_reason}]})}\n\n`;
        response.writeHead(200, {'Content-Type': 'text/event-stream'});
        response.end(frame({tool_calls: [{index: 0, id: `${suffix}-${seen}`, type: 'function',
          function: {name, arguments: JSON.stringify(value)}}]}, null) + frame({}, 'tool_calls') + 'data: [DONE]\n\n');
      } catch (error) { errors.push(error.message); response.destroy(); }
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    for (const profile of Object.values(settings.profiles)) Object.assign(profile, {
      network: true, tools: ['view'], base_url: `https://127.0.0.1:${server.address().port}/v1`, credential_ref: 'env:R5_OPS_TEST_KEY',
    });
    const config = join(work, 'operator.json');
    writeFileSync(config, JSON.stringify(settings));
    const env = {...process.env, R5_OPS_TEST_KEY: 'synthetic-ops-key', NODE_EXTRA_CA_CERTS: cert,
      TEAMHARNESS_FIXTURE_EXIT_ON_STDIN_EOF: '1', [providerConfigEnv]: join(work, 'must-not-be-read.json')};
    const launch = ['serve-operations', '--approve-write-root', file, config, web, port,
      resolve(host), resolve(worker), '--pi-node', realpathSync(process.execPath)];
    const deny = (command, reason) => {
      const processResult = spawnSync(resolve(http), command, {env, encoding: 'utf8', timeout: 5000});
      assert.ifError(processResult.error);
      assert.equal(processResult.status, 1);
      assert.match(processResult.stderr, reason);
    };
    deny(launch.slice(0, -2), /offline active profile/);
    records(child, db => db.exec(`INSERT INTO team_dispatch(id,generation,agent,context,status)
      VALUES (777,0,'B','{"prompt":"do not replay"}','pending')`));
    deny(launch, /nonterminal|reconcile/);
    records(child, db => {
      assert.equal(db.prepare('SELECT status FROM team_dispatch WHERE id=777').get().status, 'pending');
      db.exec("UPDATE team_dispatch SET status='discarded' WHERE id=777");
    });
    assert.deepEqual(calls, []);
    const service = spawn(resolve(http), launch, {env, cwd: project, stdio: ['pipe', 'pipe', 'pipe']});
    const exit = once(service, 'close');
    const lines = createInterface({input: service.stdout});
    let diagnostics = '';
    service.stderr.on('data', chunk => { diagnostics += chunk; });
    terminate = async () => {
      service.stdin.end();
      const guard = setTimeout(() => service.kill(), 3000);
      try { assert.equal((await exit)[0], 0, diagnostics); } finally { clearTimeout(guard); }
    };
    const ready = await Promise.race([once(lines, 'line'), exit.then(() => null)]);
    assert(ready, diagnostics);
    assert.equal(JSON.parse(ready[0]).address, `127.0.0.1:${port}`);
    const query = async (path, text) => {
      const result = await fetch(`http://127.0.0.1:${port}/api/v2${path}`, {signal: AbortSignal.timeout(3000),
        ...(text && {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify({text})})});
      assert.equal(result.status, 200, await result.clone().text());
      return result.json();
    };
    assert((await query('/conversations')).presets.every(preset => preset.run_status === 'ready'));
    assert.deepEqual((await query('/state')).running, []);
    assert.deepEqual(calls, []);
    const savedRoute = `/conversations/${saved.id}`;
    const receipts = await Promise.all([query('/conversations/default/chat', 'new root'), query(`${savedRoute}/chat`, 'new saved')]);
    assert(receipts.every(receipt => receipt.run_status === 'ready' && receipt.message.team_id === 'default'));
    let states;
    for (let attempt = 0; attempt < 250; attempt++) {
      states = await Promise.all([query('/state'), query(`${savedRoute}/state`)]);
      if (errors.length || (calls.length === 4 && states.every(state => !state.running.length && !state.queued.length))) break;
      await delay(25);
    }
    assert.deepEqual(errors, [], diagnostics);
    assert.deepEqual(calls.sort(), ['ops-root', 'ops-root', 'ops-saved', 'ops-saved'], diagnostics);
    for (const [index, suffix, agent] of [[0, 'root', 'A'], [1, 'saved', 'B']]) {
      assert(states[index].messages.some(message => message.source === agent && message.body === `SSE_${suffix}`));
      assert(states[index].messages.every(message => message.team_id === 'default'));
    }
    await terminate();
    terminate = undefined;
    for (const [path, suffix] of [[file, 'root'], [child, 'saved']]) records(path, db => {
      assert.equal(db.prepare('SELECT team_id FROM ledger_message WHERE body=?').get(`SSE_${suffix}`).team_id, 'default');
      assert.deepEqual(db.prepare("SELECT count(*) AS count FROM team_dispatch WHERE status NOT IN ('finished','discarded')").get().count, 0);
    });
  } finally {
    try { await terminate?.(); } finally {
      if (server?.listening) {
        server.closeAllConnections();
        await new Promise(done => server.close(done));
      }
      rmSync(work, {recursive: true, force: true});
    }
  }
});
