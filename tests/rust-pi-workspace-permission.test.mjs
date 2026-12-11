import assert from 'node:assert/strict';
import {spawn, spawnSync} from 'node:child_process';
import {once} from 'node:events';
import {
  lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs';
import {createServer} from 'node:https';
import {join, resolve} from 'node:path';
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
import {settingsFor} from './accept.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const build = resolve(root, process.env.G162_BUILD ?? 'tmp/flash-g162-target');
const binary = crate => join(build, 'debug', `teamharness-${crate}`);
for (const crate of ['team-runtime-host', 'sqlite-manual-dispatch']) {
  const result = spawnSync(process.env.CARGO ?? join(process.env.HOME, '.cargo/bin/cargo'),
    ['build', '--offline', '--locked', '--target-dir', build, '--manifest-path', `src/prototypes/${crate}/Cargo.toml`],
    {cwd: root, encoding: 'utf8', timeout: 120_000});
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
}

const STOP = {name: 'stop_working', args: {action: 'stop', reason: 'synthetic'}};
const scripts = {
  positive: [{name: 'read', args: {path: 'fixture.txt'}}, STOP],
  readonly: [{name: 'read', args: {path: 'fixture.txt'}}, STOP],
  pinned: [{name: 'read', args: {path: 'fixture.txt'}}, STOP],
  escape: [{name: 'read', args: {path: '../outside.txt'}}, STOP],
  symlink: [{name: 'read', args: {path: 'link.txt'}}, STOP],
  fifo: [{name: 'read', args: {path: 'fifo'}}, STOP],
  large: [{name: 'read', args: {path: 'large.txt'}}, STOP],
  tighten: [{name: 'read', args: {path: 'fixture.txt'}}, STOP],
  revoked: [{name: 'read', args: {path: 'fixture.txt'}}, STOP],
};

function textContent(message) {
  if (typeof message?.content === 'string') return message.content;
  if (Array.isArray(message?.content)) return message.content.map(part => part?.text ?? '').join('');
  return '';
}

test('trusted-root read reaches real Pi, survives rename and denies revocation', {timeout: 90_000}, async context => {
  const work = mkdtempSync(join(root, 'tmp/g162-'));
  const workspace = join(work, 'workspace');
  const moved = join(work, 'workspace-moved');
  mkdirSync(workspace);
  writeFileSync(join(workspace, 'fixture.txt'), 'G162_POSITIVE_BYTES');
  writeFileSync(join(work, 'outside.txt'), 'G162_OUTSIDE_SECRET');
  symlinkSync(join(work, 'outside.txt'), join(workspace, 'link.txt'));
  writeFileSync(join(workspace, 'large.txt'), 'x'.repeat(30_001));
  assert.equal(spawnSync('mkfifo', [join(workspace, 'fifo')]).status, 0);
  const rootIdentity = (() => {
    const stat = lstatSync(workspace, {bigint: true});
    return `${stat.dev}:${stat.ino}`;
  })();

  const key = join(work, 'key.pem');
  const cert = join(work, 'cert.pem');
  const generated = spawnSync('openssl', ['req', '-x509', '-nodes', '-newkey', 'rsa:2048', '-days', '1',
    '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1', '-keyout', key, '-out', cert]);
  assert.ifError(generated.error);
  assert.equal(generated.status, 0, generated.stderr?.toString());

  const file = join(work, 'team.manual-dispatch-fixture.sqlite');
  const received = new Map();
  const advertised = new Map();
  const failures = [];
  const server = createServer({key: readFileSync(key), cert: readFileSync(cert)}, async (request, response) => {
    try {
      assert.equal(request.method, 'POST');
      assert.equal(request.url, '/v1/chat/completions');
      let payload = '';
      for await (const chunk of request) payload += chunk;
      const body = JSON.parse(payload);
      const mode = body.messages.map(textContent).join('\n').match(/G162_MODE_(\w+)/)?.[1];
      assert(mode, 'mode marker missing from provider request');
      if (!advertised.has(mode)) advertised.set(mode,
        (body.tools ?? []).map(entry => entry.function?.name).filter(Boolean));
      const completed = body.messages.filter(message => message.role === 'assistant' &&
        Array.isArray(message.tool_calls) && message.tool_calls.length).length;
      if (completed > 0) {
        const callId = `${mode}-${completed - 1}`;
        const result = body.messages.find(message => message.tool_call_id === callId);
        if (result && !received.has(`${mode}:${completed - 1}`)) {
          received.set(`${mode}:${completed - 1}`, textContent(result));
        }
      }
      if (mode === 'revoked' && completed === 0) {
        const revoke = new DatabaseSync(file);
        try {
          revoke.exec('PRAGMA busy_timeout=3000');
          revoke.prepare("UPDATE ledger_roster SET active=0 WHERE team_id='fixture' AND agent='A'").run();
        } finally { revoke.close(); }
      }
      const step = scripts[mode][completed];
      assert(step, `unexpected continuation for ${mode}`);
      const call = {id: `${mode}-${completed}`, type: 'function',
        function: {name: step.name, arguments: JSON.stringify(step.args)}};
      const frame = (delta, reason) => `data: ${JSON.stringify({choices: [
        {index: 0, delta, finish_reason: reason},
      ]})}\n\n`;
      response.writeHead(200, {'Content-Type': 'text/event-stream'});
      response.end(frame({tool_calls: [{index: 0, ...call}]}, null) + frame({}, 'tool_calls') + 'data: [DONE]\n\n');
    } catch (error) {
      failures.push(error.stack);
      response.destroy();
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');

  const seed = new Store(file);
  try {
    for (const marker of ['rust-r4-candidate', 'rust-manual-dispatch', 'r5-runtime-writer']) {
      seed.put(`fixture:${marker}`, true);
    }
    seed.put('fixture:rust-r4-recovery-team', 'fixture');
    seed.put('control:run-generation', 7);
    seed.put('active-profile', 'local');
    new Ledger(seed, {teamId: 'fixture', participants: ['A']});
    new SqliteDispatch(seed);
    new Trace(seed).initialize();
  } finally { seed.close(); }

  const config = join(work, 'provider.json');
  const writeConfig = tools => writeFileSync(config, JSON.stringify({active: 'local', profiles: {local: {
    ...settingsFor(workspace), model: 'g162-local', provider_id: 'loopback', network: true,
    timeout_ms: 5000, max_turns: 8, max_output: 256, tools,
    base_url: `https://127.0.0.1:${server.address().port}/v1`, credential_ref: 'env:G162_PROVIDER_KEY',
  }}}));
  writeConfig(['read']);

  const child = spawn(binary('team-runtime-host'),
    [file, binary('sqlite-manual-dispatch'), '--pi-node', process.execPath,
      '--workspace-root', workspace, '--workspace-root-identity', rootIdentity], {cwd: root,
      env: {...process.env, [providerConfigEnv]: config, NODE_EXTRA_CA_CERTS: cert,
        G162_PROVIDER_KEY: 'synthetic-only'}, stdio: ['pipe', 'pipe', 'pipe']});
  let stderr = '';
  child.stderr.on('data', chunk => { stderr += chunk; });
  const closed = once(child, 'close');
  const frames = [];
  createInterface({input: child.stdout}).on('line', line => {
    try { frames.push(JSON.parse(line)); } catch { frames.push({event: 'unparsed', line}); }
  });
  context.after(async () => {
    child.stdin.end();
    const guard = setTimeout(() => child.kill(), 3000);
    server.closeAllConnections();
    try { await Promise.all([closed, new Promise(done => server.close(done))]); }
    finally {
      clearTimeout(guard);
      writeFileSync(join(root, 'tmp/flash-g162-evidence/pi-workspace-frames.json'),
        JSON.stringify({stderr, frames, advertised: [...advertised], received: [...received]}, null, 2));
      rmSync(work, {recursive: true, force: true});
    }
  });
  const waitFrame = async (predicate, timeout = 20_000) => {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
      const found = frames.find(predicate);
      if (found) return found;
      if (child.exitCode !== null) break;
      await sleep(20);
    }
    throw new Error(`frame timeout; stderr=${stderr}; frames=${JSON.stringify(frames.slice(-6))}`);
  };
  await waitFrame(frame => frame.event === 'ready');

  const clean = () => {
    const db = new DatabaseSync(file);
    try {
      db.exec('PRAGMA busy_timeout=3000');
      db.prepare("UPDATE team_dispatch SET status='finished' WHERE agent='A' " +
        "AND status IN ('pending','claimed','needs_check')").run();
    } finally { db.close(); }
  };
  const run = async mode => {
    const requestId = `run-${mode}`;
    child.stdin.write(`${JSON.stringify({request_id: requestId, op: 'manual_run',
      body: {agent: 'A', prompt: `G162_MODE_${mode}`}})}\n`);
    const control = await waitFrame(frame => frame.event === 'control_result' && frame.request_id === requestId);
    if (!control.ok) throw new Error(`${mode} control rejected: ${control.error}; stderr=${stderr}`);
    if (control.result.status === 'busy') { clean(); return {busy: true}; }
    const id = control.result.dispatch;
    const done = await waitFrame(frame => ['finished', 'needs_check', 'interrupted'].includes(frame.event) &&
      (frame.id === undefined || frame.id === id));
    if (done.event !== 'finished') clean();
    return {id, event: done.event};
  };

  assert.equal((await run('positive')).event, 'finished', stderr);
  assert(advertised.get('positive')?.includes('read'));
  assert(!advertised.get('positive')?.some(name => ['write', 'edit', 'exec', 'bash'].includes(name)));
  assert.match(received.get('positive:0') ?? '', /G162_POSITIVE_BYTES/);

  const permission = new DatabaseSync(file);
  try {
    permission.exec('PRAGMA busy_timeout=3000');
    permission.prepare("INSERT INTO records(key,value) VALUES('conversation-permission','\"read-only\"') " +
      'ON CONFLICT(key) DO UPDATE SET value=excluded.value').run();
  } finally { permission.close(); }
  assert.equal((await run('readonly')).event, 'finished', stderr);
  assert.match(received.get('readonly:0') ?? '', /G162_POSITIVE_BYTES/);

  renameSync(workspace, moved);
  mkdirSync(workspace);
  writeFileSync(join(workspace, 'fixture.txt'), 'G162_DECOY_REPLACEMENT');
  assert.equal((await run('pinned')).event, 'finished', stderr);
  assert.match(received.get('pinned:0') ?? '', /G162_POSITIVE_BYTES/);
  assert.doesNotMatch(received.get('pinned:0') ?? '', /G162_DECOY_REPLACEMENT/);

  const escape = await run('escape');
  assert(['finished', 'needs_check'].includes(escape.event), stderr);
  assert.match(received.get('escape:0') ?? '', /path/);
  assert.doesNotMatch(received.get('escape:0') ?? '', /G162_OUTSIDE_SECRET/);

  const symlink = await run('symlink');
  assert(['finished', 'needs_check'].includes(symlink.event), stderr);
  assert.match(received.get('symlink:0') ?? '', /tool_permission/);
  assert.doesNotMatch(received.get('symlink:0') ?? '', /G162_OUTSIDE_SECRET/);

  const fifo = await run('fifo');
  assert(['finished', 'needs_check'].includes(fifo.event), stderr);
  assert.match(received.get('fifo:0') ?? '', /tool_permission/);

  const large = await run('large');
  assert(['finished', 'needs_check'].includes(large.event), stderr);
  assert.match(received.get('large:0') ?? '', /output_limit/);

  writeConfig([]);
  const tightened = await run('tighten');
  assert.notEqual(tightened.event, undefined, stderr);
  assert(!advertised.get('tighten')?.includes('read'));
  assert.doesNotMatch(received.get('tighten:0') ?? '', /G162_POSITIVE_BYTES/);

  writeConfig(['read']);
  const revoked = await run('revoked');
  assert.notEqual(revoked.event, undefined, stderr);
  assert.doesNotMatch(received.get('revoked:0') ?? '', /G162_POSITIVE_BYTES/);
  if (received.has('revoked:0')) assert.match(received.get('revoked:0'), /tool_permission/);

  assert.equal(readFileSync(join(moved, 'fixture.txt'), 'utf8'), 'G162_POSITIVE_BYTES');
  assert.equal(readFileSync(join(workspace, 'fixture.txt'), 'utf8'), 'G162_DECOY_REPLACEMENT');
  assert.equal(readFileSync(join(work, 'outside.txt'), 'utf8'), 'G162_OUTSIDE_SECRET');
  assert.deepEqual(failures, [], stderr);
});
