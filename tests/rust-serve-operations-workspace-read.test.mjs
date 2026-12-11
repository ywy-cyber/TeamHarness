import assert from 'node:assert/strict';
import {spawn, spawnSync} from 'node:child_process';
import {once} from 'node:events';
import {
  mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs';
import {createServer as createHttpsServer} from 'node:https';
import {createServer as createNetServer} from 'node:net';
import {join} from 'node:path';
import {createInterface} from 'node:readline';
import {DatabaseSync} from 'node:sqlite';
import {setTimeout as sleep} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';
import test from 'node:test';
import {ConversationApplication} from '../src/application/conversations.mjs';
import {Store} from '../src/infrastructure/store.mjs';

const root = realpathSync(fileURLToPath(new URL('../', import.meta.url)));
const build = join(root, process.env.G163_BUILD ?? 'tmp/flash-g163-target');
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

function textContent(message) {
  if (typeof message?.content === 'string') return message.content;
  if (Array.isArray(message?.content)) return message.content.map(part => part?.text ?? '').join('');
  return '';
}

async function seed(file, workspace, settings) {
  const store = new Store(file);
  try {
    const app = new ConversationApplication(store, settings.profiles[settings.active], {
      databasePath: file, profiles: settings.profiles, presets: settings.agent_presets,
      defaultProfile: settings.active, participants: ['A'],
    });
    try {
      await app.dispatch('POST', '/api/v2/chat', {text: 'G163_HISTORY', run: false});
    } finally { app.closeConversations(); }
  } finally { store.close(); }
}

async function startService(args, env) {
  const child = spawn(args[0], args.slice(1), {cwd: root, env, stdio: ['pipe', 'pipe', 'pipe']});
  const exit = once(child, 'close');
  let stderr = '';
  child.stderr.on('data', chunk => { stderr += chunk; });
  const lines = createInterface({input: child.stdout});
  const ready = await Promise.race([once(lines, 'line'), exit.then(() => null)]);
  assert(ready, stderr);
  const address = JSON.parse(ready[0]).address;
  return {child, exit, lines, stderr: () => stderr, address};
}

async function stopService(service) {
  service.child.stdin.end();
  const guard = setTimeout(() => service.child.kill(), 3000);
  try { assert.equal((await service.exit)[0], 0, service.stderr()); } finally { clearTimeout(guard); }
}

test('serve-operations pins the approved workspace root and exposes real read', {timeout: 180_000}, async () => {
  const work = mkdtempSync(join(root, 'tmp/flash-g163-'));
  const workspace = join(work, 'workspace');
  const moved = join(work, 'workspace-moved');
  mkdirSync(workspace);
  writeFileSync(join(workspace, 'fixture.txt'), 'G163_POSITIVE_BYTES');
  writeFileSync(join(work, 'outside.txt'), 'G163_OUTSIDE_SECRET');
  symlinkSync(join(work, 'outside.txt'), join(workspace, 'link.txt'));
  writeFileSync(join(workspace, 'large.txt'), 'x'.repeat(30_001));
  assert.equal(spawnSync('mkfifo', [join(workspace, 'fifo')]).status, 0);

  const key = join(work, 'key.pem');
  const cert = join(work, 'cert.pem');
  const openssl = spawnSync('openssl', ['req', '-x509', '-nodes', '-newkey', 'rsa:2048', '-days', '1',
    '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1', '-keyout', key, '-out', cert],
  {encoding: 'utf8', timeout: 10_000});
  assert.ifError(openssl.error);
  assert.equal(openssl.status, 0, openssl.stderr);

  const advertised = new Map();
  const received = new Map();
  const failures = [];
  const scripted = {positive: 'fixture.txt', readonly: 'fixture.txt', pinned: 'fixture.txt',
    escape: '../outside.txt', symlink: 'link.txt', fifo: 'fifo', large: 'large.txt', revoked: 'fixture.txt'};
  const gateway = createHttpsServer({key: readFileSync(key), cert: readFileSync(cert)}, async (request, response) => {
    try {
      assert.equal(request.url, '/v1/chat/completions');
      assert.equal(request.method, 'POST');
      let raw = '';
      for await (const chunk of request) raw += chunk;
      const body = JSON.parse(raw);
      assert.equal(body.stream, true);
      const modes = [...JSON.stringify(body.messages).matchAll(/G163_MODE_(\w+)/g)].map(match => match[1]);
      const mode = modes.at(-1);
      assert(mode, 'mode marker missing from provider request');
      if (!advertised.has(mode)) advertised.set(mode,
        (body.tools ?? []).map(entry => entry.function?.name).filter(Boolean));
      const completed = body.messages.filter(message => message.role === 'assistant' &&
        Array.isArray(message.tool_calls) && message.tool_calls.length).length;
      if (completed > 0 && !received.has(`${mode}:0`)) {
        const result = body.messages.find(message => message.tool_call_id === `${mode}-0`);
        if (result) received.set(`${mode}:0`, textContent(result));
      }
      const step = mode === 'tighten' || completed > 0 ? {name: 'stop_working',
        args: {action: 'stop', reason: 'synthetic'}} : {name: 'read', args: {path: scripted[mode]}};
      if (mode === 'revoked' && completed === 0) {
        const revoke = new DatabaseSync(join(work, 'online.sqlite'));
        try {
          revoke.exec('PRAGMA busy_timeout=3000');
          revoke.prepare("UPDATE ledger_roster SET active=0 WHERE team_id='default' AND agent='A'").run();
        } finally { revoke.close(); }
      }
      const frame = (delta, reason) => `data: ${JSON.stringify({choices: [{index: 0, delta, finish_reason: reason}]})}\n\n`;
      response.writeHead(200, {'Content-Type': 'text/event-stream'});
      response.end(frame({tool_calls: [{index: 0, id: `${mode}-${completed}`, type: 'function',
        function: {name: step.name, arguments: JSON.stringify(step.args)}}]}, null) +
        frame({}, 'tool_calls') + 'data: [DONE]\n\n');
    } catch (error) { failures.push(error.stack); response.destroy(); }
  });
  gateway.listen(0, '127.0.0.1');
  await once(gateway, 'listening');
  const gatewayPort = gateway.address().port;

  const base = JSON.parse(readFileSync(join(root, 'configs/teamharness.example.json')));
  const online = {active: 'local', agent_presets: {A: 'local'}, profiles: {local: {
    ...base.profiles.proposed, workspace, model: 'g163-read', network: true, tools: ['view', 'read'],
    timeout_ms: 5000, max_turns: 8, max_output: 256, base_url: `https://127.0.0.1:${gatewayPort}/v1`,
    credential_ref: 'env:G163_PROVIDER_KEY',
  }}};
  const offline = {active: 'local', agent_presets: {A: 'local'}, profiles: {local: {
    ...base.profiles.proposed, workspace, model: 'g163-offline', network: false, tools: [],
  }}};
  const web = join(work, 'web');
  mkdirSync(web);
  writeFileSync(join(web, 'index.html'), '<title>g163 workspace read</title>');

  const onlineFile = join(work, 'online.sqlite');
  const offlineFile = join(work, 'offline.sqlite');
  await seed(onlineFile, workspace, online);
  await seed(offlineFile, workspace, offline);
  const onlineConfig = join(work, 'online.json');
  const offlineConfig = join(work, 'offline.json');
  writeFileSync(onlineConfig, JSON.stringify(online));
  writeFileSync(offlineConfig, JSON.stringify(offline));

  const env = {...process.env, G163_PROVIDER_KEY: 'synthetic-g163-key', NODE_EXTRA_CA_CERTS: cert,
    TEAMHARNESS_FIXTURE_EXIT_ON_STDIN_EOF: '1'};
  let service;
  const query = async (port, path, method = 'GET', body) => {
    const response = await fetch(`http://127.0.0.1:${port}/api/v2${path}`, {method,
      headers: body === undefined ? undefined : {'Content-Type': 'application/json'},
      body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(5000)});
    assert.equal(response.status, 200, await response.clone().text());
    return response.json();
  };
  try {
    const offlinePort = await freePort();
    service = await startService([binary('r5-sealed-api'), 'serve-operations', '--approve-write-root',
      offlineFile, offlineConfig, web, String(offlinePort), binary('team-runtime-host'),
      binary('sqlite-manual-dispatch')], env);
    assert.equal(service.address, `127.0.0.1:${offlinePort}`);
    const offlineProjection = await query(offlinePort, '/conversations/default/agents/A/settings');
    assert.equal(offlineProjection.availability, 'offline');
    assert(![...offlineProjection.tools, ...offlineProjection.available_tools, ...offlineProjection.unsupported_tools]
      .includes('read'));
    assert.equal(service.child.exitCode, null);
    await stopService(service);
    service = undefined;

    const port = await freePort();
    service = await startService([binary('r5-sealed-api'), 'serve-operations', '--approve-write-root',
      onlineFile, onlineConfig, web, String(port), binary('team-runtime-host'),
      binary('sqlite-manual-dispatch'), '--pi-node', realpathSync(process.execPath)], env);
    assert.equal(service.address, `127.0.0.1:${port}`);
    const projection = await query(port, '/conversations/default/agents/A/settings');
    assert.equal(projection.availability, 'configured');
    assert(projection.tools.includes('read'));
    assert(projection.available_tools.includes('read'));
    assert(projection.defaults.tools.includes('read'));
    assert(!projection.unsupported_tools.includes('read'));

    const state = async () => query(port, '/conversations/default/state');
    const clean = () => {
      const db = new DatabaseSync(onlineFile);
      try {
        db.exec('PRAGMA busy_timeout=3000');
        db.prepare("UPDATE team_dispatch SET status='finished' WHERE agent='A' " +
          "AND status IN ('pending','claimed','needs_check')").run();
      } finally { db.close(); }
    };
    const run = async (mode, expected) => {
      clean();
      const receipt = await query(port, '/conversations/default/chat', 'POST', {text: `G163_MODE_${mode}`});
      assert.equal(receipt.run_status, 'ready');
      const deadline = Date.now() + 30_000;
      while (Date.now() < deadline) {
        if (advertised.has(mode) && (expected === 'none' || received.has(`${mode}:0`))) {
          const current = await state();
          if (!current.running.length && !current.queued.length) return;
        }
        if (failures.length) break;
        await sleep(25);
      }
      throw new Error(`${mode} did not settle; failures=${JSON.stringify(failures)} ` +
        `advertised=${JSON.stringify([...advertised])} received=${JSON.stringify([...received])} ` +
        `stderr=${service.stderr()}`);
    };

    await run('positive', 'tool');
    assert(advertised.get('positive').includes('read'));
    assert(!advertised.get('positive').some(name => ['write', 'edit', 'exec', 'bash'].includes(name)));
    assert.match(received.get('positive:0'), /G163_POSITIVE_BYTES/);

    await query(port, '/conversations/default/permission', 'PATCH', {mode: 'read-only'});
    await run('readonly', 'tool');
    assert.match(received.get('readonly:0'), /G163_POSITIVE_BYTES/);

    renameSync(workspace, moved);
    mkdirSync(workspace);
    writeFileSync(join(workspace, 'fixture.txt'), 'G163_DECOY_REPLACEMENT');
    await run('pinned', 'tool');
    assert.match(received.get('pinned:0'), /G163_POSITIVE_BYTES/);
    assert.doesNotMatch(received.get('pinned:0'), /G163_DECOY_REPLACEMENT/);

    for (const [mode, code] of [['escape', 'path'], ['symlink', 'tool_permission'],
      ['fifo', 'tool_permission'], ['large', 'output_limit']]) {
      await run(mode, 'tool');
      assert.match(received.get(`${mode}:0`) ?? '', new RegExp(code), mode);
      assert.doesNotMatch(received.get(`${mode}:0`) ?? '', /G163_OUTSIDE_SECRET/);
    }

    writeFileSync(onlineConfig, JSON.stringify({...online, profiles: {local: {
      ...online.profiles.local, tools: ['view']}}}));
    await run('tighten', 'none');
    assert(!advertised.get('tighten').includes('read'));

    writeFileSync(onlineConfig, JSON.stringify(online));
    await run('revoked', 'none');
    await sleep(750);
    assert.doesNotMatch(received.get('revoked:0') ?? '', /G163_POSITIVE_BYTES/);
    assert(advertised.get('revoked').includes('read'));

    assert.equal(readFileSync(join(moved, 'fixture.txt'), 'utf8'), 'G163_POSITIVE_BYTES');
    assert.equal(readFileSync(join(workspace, 'fixture.txt'), 'utf8'), 'G163_DECOY_REPLACEMENT');
    assert.equal(readFileSync(join(work, 'outside.txt'), 'utf8'), 'G163_OUTSIDE_SECRET');
    assert.deepEqual(failures, [], service.stderr());
  } finally {
    if (service) { try { await stopService(service); } catch {} }
    gateway.closeAllConnections();
    await new Promise(done => gateway.close(done));
    mkdirSync(join(root, 'tmp/flash-g163-evidence'), {recursive: true});
    writeFileSync(join(root, 'tmp/flash-g163-evidence', 'provider-frames.json'),
      JSON.stringify({advertised: [...advertised], received: [...received], failures}, null, 2));
    rmSync(work, {recursive: true, force: true});
  }
});

test('host refuses a workspace root whose pinned identity does not match', () => {
  const work = mkdtempSync(join(root, 'tmp/flash-g163-identity-'));
  try {
    const workspace = join(work, 'workspace');
    mkdirSync(workspace);
    const result = spawnSync(binary('team-runtime-host'), [join(work, 'missing.sqlite'),
      binary('sqlite-manual-dispatch'), '--workspace-root', workspace,
      '--workspace-root-identity', '0:0'], {encoding: 'utf8', timeout: 10_000});
    assert.ifError(result.error);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /identity mismatch/);
  } finally { rmSync(work, {recursive: true, force: true}); }
});
