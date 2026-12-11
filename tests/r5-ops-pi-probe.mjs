import assert from 'node:assert/strict';
import {spawn, spawnSync} from 'node:child_process';
import {once} from 'node:events';
import {mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {createServer} from 'node:https';
import {join, resolve} from 'node:path';
import {createInterface} from 'node:readline';
import {setTimeout as sleep} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';
import {test} from 'node:test';
import {ConversationApplication} from '../src/application/conversations.mjs';
import {Ledger} from '../src/infrastructure/ledger.mjs';
import {Store} from '../src/infrastructure/store.mjs';
import {providerConfigEnv} from '../src/prototypes/team-runtime-host/provider-settings.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const [http, host, worker, port] = process.argv.slice(2);
assert([http, host, worker].every(Boolean) && /^\d+$/.test(port ?? '') &&
  Number(port) >= 1024 && Number(port) <= 65535 && Number(port) !== 8765,
'usage: node tests/r5-ops-pi-probe.mjs HTTP HOST DISPATCH ISOLATED_PORT');

test('formal-shaped operations fail closed where the tagged candidate reaches real Pi', {timeout: 30_000}, async () => {
  const work = mkdtempSync(join(root, 'tmp/r5-ops-pi-'));
  const web = join(work, 'web/out');
  mkdirSync(web, {recursive: true});
  writeFileSync(join(web, 'index.html'), '<title>Isolated probe</title>');
  const cert = join(work, 'cert.pem');
  const key = join(work, 'key.pem');
  const children = [];
  const calls = [];
  const prompt = 'isolated operations Pi probe';
  const speech = 'SYNTHETIC_PI_PROBE';
  let server;
  try {
    const openssl = spawnSync('openssl', ['req', '-x509', '-nodes', '-newkey', 'rsa:2048', '-days', '1',
      '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1', '-keyout', key, '-out', cert],
    {encoding: 'utf8', timeout: 10_000});
    assert.ifError(openssl.error);
    assert.equal(openssl.status, 0, openssl.stderr);
    server = createServer({cert: readFileSync(cert), key: readFileSync(key)}, async (request, response) => {
      let raw = '';
      for await (const chunk of request) raw += chunk;
      const index = calls.push({body: JSON.parse(raw), url: request.url, auth: request.headers.authorization}) - 1;
      const [name, args] = index === 0
        ? ['broadcast_to_team', {text: speech, audience: 'user'}]
        : ['stop_working', {action: 'stop', reason: 'probe complete'}];
      const frame = (delta, finish_reason) => `data: ${JSON.stringify({choices: [{index: 0, delta, finish_reason}]})}\n\n`;
      response.writeHead(200, {'Content-Type': 'text/event-stream'});
      response.end(frame({tool_calls: [{index: 0, id: `probe-${index}`, type: 'function',
        function: {name, arguments: JSON.stringify(args)}}]}, null) + frame({}, 'tool_calls') + 'data: [DONE]\n\n');
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const settings = JSON.parse(readFileSync(join(root, 'configs/teamharness.example.json')));
    settings.agent_presets = {A: settings.active};
    const profile = settings.profiles[settings.active];
    Object.assign(profile, {workspace: work, model: 'probe-local', credential_ref: 'env:R5_OPS_PROBE_KEY'});
    const offline = join(work, 'offline.json');
    const online = join(work, 'online.json');
    writeFileSync(offline, JSON.stringify(settings));
    Object.assign(profile, {network: true, base_url: `https://127.0.0.1:${server.address().port}/v1`, tools: ['view']});
    writeFileSync(online, JSON.stringify(settings));
    const env = {...process.env, NODE_EXTRA_CA_CERTS: cert, [providerConfigEnv]: online,
      R5_OPS_PROBE_KEY: 'r5-isolated-probe', TEAMHARNESS_FIXTURE_EXIT_ON_STDIN_EOF: '1'};
    const runtime = join(work, 'probe.r5-runtime');
    mkdirSync(runtime);
    const database = join(work, 'harness.sqlite');
    const tagged = join(runtime, 'team.manual-dispatch-fixture.sqlite');
    for (const file of [database, tagged]) {
      const store = new Store(file);
      const app = new ConversationApplication(store, {...profile, tools: [], network: false}, {
        databasePath: file, presets: settings.agent_presets, profiles: settings.profiles, defaultProfile: settings.active,
      });
      try {
        await app.dispatch('POST', '/api/v2/chat', {text: 'historic synthetic turn', run: false});
        if (file === tagged) {
          for (const marker of ['rust-r4-candidate', 'rust-manual-dispatch', 'r5-runtime-writer']) store.put(`fixture:${marker}`, true);
          store.put('fixture:rust-r4-recovery-team', 'fixture');
          store.put('active-profile', settings.active);
          new Ledger(store, {teamId: 'fixture', participants: ['A']});
        } else {
          const roster = store.database.prepare('SELECT DISTINCT team_id FROM ledger_roster WHERE active=1').all();
          assert.deepEqual(roster.map(row => row.team_id), ['default']);
        }
      } finally { app.closeConversations(); store.close(); }
    }
    const args = config => ['serve-operations', '--approve-write-root', database, config, web, port, resolve(host), resolve(worker)];
    const reject = (command, reason) => {
      const result = spawnSync(resolve(http), command, {env, encoding: 'utf8', timeout: 5000});
      assert.ifError(result.error);
      assert.equal(result.status, 1, result.stdout);
      assert.match(result.stderr, reason);
    };
    reject(args(online), /offline active profile/);
    reject([...args(offline), '--pi-node', process.execPath], /usage/);
    const start = async command => {
      const child = spawn(resolve(http), command, {env, cwd: root, stdio: ['pipe', 'pipe', 'pipe']});
      const exited = once(child, 'close');
      const lines = createInterface({input: child.stdout});
      let errors = '';
      child.stderr.on('data', chunk => { errors += chunk; });
      children.push(async () => {
        child.stdin.end();
        const guard = setTimeout(() => child.kill(), 3000);
        try { await exited; } finally { clearTimeout(guard); }
      });
      const ready = await Promise.race([once(lines, 'line'), exited.then(() => null)]);
      assert(ready, errors);
      return `http://${JSON.parse(ready[0]).address}`;
    };
    const send = (origin, path, body) => fetch(origin + path, {signal: AbortSignal.timeout(3000),
      ...(body && {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(body)})});
    const operations = await start(args(offline));
    const state = async origin => {
      const result = await send(origin, '/api/v2/state');
      assert.equal(result.status, 200);
      return result.json();
    };
    const before = await state(operations);
    const declined = await send(operations, '/api/v2/chat', {text: prompt});
    assert.equal((await declined.json()).error, 'network');
    assert.deepEqual(await state(operations), before);
    assert.equal(calls.length, 0);
    const candidate = await start(['serve-runtime', tagged, resolve(host), resolve(worker), '--pi-node', process.execPath]);
    const accepted = await send(candidate, '/api/v2/chat', {text: prompt});
    assert.equal(accepted.status, 200, await accepted.clone().text());
    assert.equal((await accepted.json()).run_status, 'ready');
    let current;
    for (let attempt = 0; attempt < 300; attempt++) {
      current = await state(candidate);
      if (calls.length >= 2 && !current.running.length && !current.queued.length) break;
      await sleep(25);
    }
    assert.equal(calls.length, 2, JSON.stringify(current));
    assert.match(JSON.stringify(current), /SYNTHETIC_PI_PROBE/);
    assert(calls.every(call => call.url === '/v1/chat/completions' && call.auth === 'Bearer r5-isolated-probe'
      && call.body.model === 'probe-local' && call.body.stream === true));
    assert(calls[0].body.messages.some(message => message.role === 'user' && message.content.includes(prompt)));
  } finally {
    for (const stop of children.reverse()) await stop();
    if (server?.listening) {
      server.closeAllConnections();
      await new Promise(done => server.close(done));
    }
    rmSync(work, {recursive: true, force: true});
  }
});
