import assert from 'node:assert/strict';
import {spawn, spawnSync} from 'node:child_process';
import {once} from 'node:events';
import {mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {createServer} from 'node:https';
import {createServer as createPortProbe} from 'node:net';
import {join} from 'node:path';
import {createInterface} from 'node:readline';
import {DatabaseSync} from 'node:sqlite';
import {setTimeout as sleep} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';
import test from 'node:test';
import {Ledger} from '../src/infrastructure/ledger.mjs';
import {SqliteDispatch} from '../src/infrastructure/sqlite-dispatch.mjs';
import {Store} from '../src/infrastructure/store.mjs';
import {Trace} from '../src/infrastructure/trace.mjs';
import {providerConfigEnv} from '../src/prototypes/team-runtime-host/provider-settings.mjs';
import {rustBinaries} from './fixtures/rust-binaries.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const route = '/api/v2/conversations/default/agents/A/settings';
const binary = rustBinaries(['r5-sealed-api', 'team-runtime-host', 'sqlite-manual-dispatch'],
  process.env.RUST_HOST_REVIEW_BIN_DIR);

async function until(predicate, message) {
  for (let attempt = 0; attempt < 180; attempt++) {
    const result = await predicate();
    if (result) return result;
    await sleep(20);
  }
  assert.fail(message);
}

test('member settings PATCH revokes a live real Pi claim before another run', {timeout: 20000}, async context => {
  const work = mkdtempSync(join(root, 'tmp/member-patch-'));
  let child, closed, server, reader;
  let stderr = '';
  context.after(async () => {
    reader?.close();
    child?.stdin.end();
    const guard = setTimeout(() => child?.kill(), 2000);
    server?.closeAllConnections();
    try { await Promise.all([closed, server && new Promise(done => server.close(done))]); }
    finally { clearTimeout(guard); rmSync(work, {recursive: true, force: true}); }
  });
  const runtime = join(work, 'isolated.r5-runtime');
  mkdirSync(runtime);
  const key = join(work, 'key.pem');
  const cert = join(work, 'cert.pem');
  const generated = spawnSync('openssl', ['req', '-x509', '-nodes', '-newkey', 'rsa:2048', '-days', '1',
    '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1', '-keyout', key, '-out', cert]);
  assert.ifError(generated.error);
  assert.equal(generated.status, 0);
  let oldResponse;
  let oldClosed = false;
  let oldNames, freshNames;
  const failures = [];
  server = createServer({key: readFileSync(key), cert: readFileSync(cert)}, async (request, response) => {
    try {
      assert.equal(request.url, '/chat/completions');
      let payload = '';
      for await (const chunk of request) payload += chunk;
      const {messages, tools, stream} = JSON.parse(payload);
      const names = tools.map(tool => tool.function.name);
      if (messages.some(message => message.content?.includes?.('G149_OLD')) && !oldResponse) {
        oldNames = names;
        oldResponse = response;
        response.on('close', () => { oldClosed = true; });
        return;
      }
      assert(messages.some(message => message.content?.includes?.('G149_FRESH')));
      freshNames = names;
      const call = {id: 'g149-stop', type: 'function', function: {name:'stop_working',
        arguments: JSON.stringify({reason:'synthetic'})}};
      if (stream) {
        const frame = (delta, finish_reason) => `data: ${JSON.stringify({choices:[{index:0,delta,finish_reason}]})}\n\n`;
        response.writeHead(200, {'Content-Type':'text/event-stream'});
        response.end(frame({tool_calls:[{index:0,...call}]}, null) + frame({}, 'tool_calls') + 'data: [DONE]\n\n');
      } else {
        response.writeHead(200, {'Content-Type':'application/json'});
        response.end(JSON.stringify({choices:[{message:{tool_calls:[call]},finish_reason:'tool_calls'}]}));
      }
    } catch (error) { failures.push(error.message); response.destroy(); }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');

  const file = join(runtime, 'team.manual-dispatch-fixture.sqlite');
  const seed = new Store(file);
  try {
    for (const flag of ['rust-r4-candidate', 'rust-manual-dispatch', 'r5-runtime-writer']) seed.put(`fixture:${flag}`, true);
    seed.put('fixture:rust-r4-recovery-team', 'default');
    seed.put('control:run-generation', 7);
    seed.put('active-profile', 'local');
    seed.put('conversation-permission', 'read-only');
    seed.put('agent-library:A:1', {id: 'A', version: 1, profile: 'local', prompt: 'fixture', tools: ['read'], skills:['sample']});
    new Ledger(seed, {teamId:'default', participants:['A']});
    new SqliteDispatch(seed);
    new Trace(seed).initialize();
  } finally { seed.close(); }
  reader = new DatabaseSync(file, {readOnly:true});
  const config = join(work, 'provider.json');
  mkdirSync(join(work, 'sample'));
  writeFileSync(join(work, 'sample', 'SKILL.md'), '---\nname: sample\ndescription: Sample\n---\nExample');
  writeFileSync(config, JSON.stringify({active: 'local', skills_root: work, providers: {loopback: {
    provider_id: 'loopback', api: 'openai-chat-completions', network: true,
    base_url: `https://127.0.0.1:${server.address().port}`, credential_ref: 'env:G149_SYNTHETIC_KEY',
  }}, profiles: {local: {
    provider: 'loopback', model: 'local', workspace: work, system_prompt: 'fixture', timeout_ms: 12000,
  }}}));
  const web = join(work, 'web');
  mkdirSync(web);
  writeFileSync(join(web, 'index.html'), '<title>member settings test</title>');
  const probe = createPortProbe().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const port = probe.address().port;
  await new Promise(resolve => probe.close(resolve));
  child = spawn(binary('r5-sealed-api'), ['serve-operations', '--approve-write-root', file, config, web, String(port),
    binary('team-runtime-host'), binary('sqlite-manual-dispatch'),
    '--pi-node', process.execPath], {cwd:root, env:{...process.env, [providerConfigEnv]:config, NODE_EXTRA_CA_CERTS:cert,
      TEAMHARNESS_ENABLE_FULL_ACCESS:'0', TEAMHARNESS_FIXTURE_EXIT_ON_STDIN_EOF:'1', G149_SYNTHETIC_KEY:'synthetic-only'}, stdio:['pipe','pipe','pipe']});
  closed = once(child, 'close');
  child.stderr.on('data', chunk => { stderr += chunk; });
  const ready = await Promise.race([once(createInterface({input:child.stdout}), 'line'), closed.then(() => null)]);
  assert(ready, stderr);
  const {address} = JSON.parse(ready[0]);
  assert.match(address, /^127\.0\.0\.1:\d+$/);
  assert.notEqual(address, '127.0.0.1:8765');
  const wire = (path, method = 'GET', body) => fetch(`http://${address}${path}`, {method, signal:AbortSignal.timeout(3000),
    ...(body ? {headers:{'Content-Type':'application/json'},body:JSON.stringify(body)} : {})});
  const setting = () => reader.prepare("SELECT value FROM records WHERE key='agent-settings:A'").get()?.value;
  const catalog = await (await wire('/api/v2/conversations')).json();
  const permissionPath = '/api/v2/conversations/default/permission';
  const permission = await (await wire(permissionPath)).json();
  assert.deepEqual(catalog.available_modes, permission.available_modes);
  assert.equal(catalog.available_modes.find(option => option.mode === 'full-access').available, false);
  const rejected = await wire('/api/v2/conversations', 'POST', {title:'unavailable', agents:['A'], permission_mode:'full-access'});
  assert.equal(rejected.status, 400);
  assert.match(await rejected.text(), /operator_not_enabled/);
  assert.deepEqual((await (await wire('/api/v2/conversations')).json()).sessions, catalog.sessions);
  const deniedSwitch = await wire(permissionPath, 'PATCH', {mode:'full-access'});
  assert.equal(deniedSwitch.status, 400);
  assert.match(await deniedSwitch.text(), /operator_not_enabled/);
  const dispatch = id => reader.prepare('SELECT id,status FROM team_dispatch WHERE id=?').get(id);
  const running = () => reader.prepare("SELECT id,status FROM team_dispatch WHERE status='claimed' ORDER BY id DESC LIMIT 1").get();
  assert.equal((await wire('/api/v2/chat', 'POST', {text:'G149_OLD'})).status, 200);
  await until(() => oldNames, `old provider request missing: ${stderr}`);
  assert(oldNames.includes('read'));
  const oldClaim = running();
  assert(oldClaim);
  assert(oldNames.includes('skill'));
  for (const skills of [['other'], ['sample','sample']]) {
    assert.equal((await wire(route, 'PATCH', {skills})).status, 400);
    assert.equal(setting(), undefined);
    assert.equal(dispatch(oldClaim.id).status, 'claimed');
  }
  const denied = await wire(route, 'PATCH', {tools:['bash']});
  assert.equal(denied.status, 400, 'live PATCH route must reject escalation, not silently lack the endpoint');
  assert.equal((await denied.json()).error, 'permission');
  assert.equal(setting(), undefined);
  assert.equal(dispatch(oldClaim.id).status, 'claimed');
  const changed = await wire(route, 'PATCH', {tools:[], skills:[]});
  assert.equal(changed.status, 200);
  assert.deepEqual((await changed.json()).tools, []);
  assert.deepEqual(JSON.parse(setting()).tools, []);
  assert.equal(dispatch(oldClaim.id).status, 'discarded');
  await until(() => oldClosed, 'revoked provider request stayed open');
  assert.equal((await wire(route, 'PATCH', {tools:[]})).status, 200);
  assert.equal((await wire('/api/v2/chat', 'POST', {text:'G149_FRESH'})).status, 200);
  await until(() => freshNames && !running(), `fresh run did not finish: ${stderr}`);
  assert.deepEqual(failures, []);
  assert(!freshNames.includes('read'));
  assert(!freshNames.includes('skill'));
  const current = await (await wire(route)).json();
  assert.deepEqual(current.skills, []);
  assert.equal(current.skills_inherited, false);
  assert.deepEqual(current.available_skills, ['sample']);
  assert(freshNames.includes('send_message'));
  assert(freshNames.includes('stop_working'));
  const restored = await wire(route, 'PATCH', {tools:null, skills:null});
  assert.equal(restored.status, 200);
  const restoredBody = await restored.json();
  assert.deepEqual(restoredBody.skills, ['sample']);
  assert.equal(restoredBody.skills_inherited, true);
  assert(restoredBody.tools.includes('read'), 'null restores the grantable default and keeps the canonical GET shape');
  assert(restoredBody.core_tools.includes('stop_working'));
});

test('member settings PATCH CAS rejects a stale generation with zero write', {timeout: 15000}, async context => {
  const work = mkdtempSync(join(root, 'tmp/member-cas-'));
  const runtime = join(work, 'cas.r5-runtime');
  mkdirSync(runtime);
  const file = join(runtime, 'team.manual-dispatch-fixture.sqlite');
  const seed = new Store(file);
  try {
    for (const flag of ['rust-r4-candidate', 'rust-manual-dispatch', 'r5-runtime-writer']) seed.put(`fixture:${flag}`, true);
    seed.put('fixture:rust-r4-recovery-team', 'fixture');
    seed.put('control:run-generation', 7);
    seed.put('active-profile', 'local');
    seed.put('agent-library:A:1', {id: 'A', version: 1, profile: 'local', prompt: 'fixture'});
    new Ledger(seed, {teamId: 'fixture', participants: ['A']});
    new SqliteDispatch(seed);
    new Trace(seed).initialize();
  } finally { seed.close(); }
  const child = spawn(binary('team-runtime-host'), [file, binary('sqlite-manual-dispatch')],
    {cwd: root, stdio: ['pipe', 'pipe', 'pipe']});
  const closed = once(child, 'close');
  closed.catch(() => {});
  let stderr = '';
  child.stderr.on('data', chunk => { stderr += chunk; });
  const lines = createInterface({input: child.stdout});
  const queue = [];
  lines.on('line', line => queue.push(line));
  context.after(async () => {
    lines.close();
    child.stdin.end('quit');
    const guard = setTimeout(() => child.kill(), 2000);
    await closed.catch(() => {});
    clearTimeout(guard);
    rmSync(work, {recursive: true, force: true});
  });
  const nextFrame = async event => {
    for (let attempt = 0; attempt < 200; attempt++) {
      if (queue.length) {
        const frame = JSON.parse(queue.shift());
        if (frame.event === event) return frame;
        continue;
      }
      await sleep(20);
    }
    assert.fail(`missing ${event} frame: ${stderr}`);
  };
  const ready = await nextFrame('ready');
  assert.equal(ready.generation, 7);
  const frame = (id, generation) => JSON.stringify({request_id: id, op: 'patch_member_tools', agent: 'A', generation,
    scope: {actor: 'A', roleBinding: null, activeProfile: 'local', permission: null, memberSettings: null},
    projection: {availability: 'configured', tools: [], available_tools: [], core_tools: ['stop_working'],
      defaults: {tools: []}, unsupported_tools: [], restricted_tools: []},
    request: {tools: []}});
  child.stdin.write(`${frame('1', 6)}\n`);
  const stale = await nextFrame('control_result');
  assert.equal(stale.request_id, '1');
  assert.equal(stale.ok, false);
  assert.match(stale.error, /^permission: /);
  const reader = new DatabaseSync(file, {readOnly: true});
  assert.equal(reader.prepare("SELECT value FROM records WHERE key='agent-settings:A'").get(), undefined);
  assert.equal(reader.prepare("SELECT count(*) AS n FROM team_dispatch WHERE status='discarded'").get().n, 0);
  reader.close();
  child.stdin.write(`${frame('2', 7)}\n`);
  const applied = await nextFrame('control_result');
  assert.equal(applied.request_id, '2');
  assert.deepEqual(applied.result, {event: 'member_tools_patched', changed: true});
  const after = new DatabaseSync(file, {readOnly: true});
  assert.deepEqual(JSON.parse(after.prepare("SELECT value FROM records WHERE key='agent-settings:A'").get().value), {tools: [], revision: 1});
  after.close();
});
