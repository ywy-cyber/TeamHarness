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
import {initializeDatabase} from '../src/interfaces/cli/init-db.mjs';
import {Ledger} from '../src/infrastructure/ledger.mjs';
import {Store} from '../src/infrastructure/store.mjs';
import {applyTranscriptDelta} from '../src/interfaces/web/lib/transcript-delta.ts';

const root = realpathSync(fileURLToPath(new URL('../', import.meta.url)));
const build = join(root, process.env.G163_BUILD ?? 'tmp/flash-g163-target');
const cargo = process.env.CARGO ?? join(process.env.HOME, '.cargo/bin/cargo');
const packagedBinaries = process.env.HARNESS_ACCEPTANCE_BIN_DIR;
for (const crate of packagedBinaries ? [] : ['r5-sealed-api', 'team-runtime-host', 'sqlite-manual-dispatch']) {
  const result = spawnSync(cargo, ['build', '--offline', '--locked', '--target-dir', build,
    '--manifest-path', join(root, `src/prototypes/${crate}/Cargo.toml`)], {cwd: root, encoding: 'utf8',
    timeout: 180_000});
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
}
const binary = name => join(packagedBinaries ?? join(build, 'debug'), `teamharness-${name}`);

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

function seed(file) {
  initializeDatabase(file);
  const store = new Store(file);
  try {
    store.put('agent-library:A:1', {id: 'A', version: 1, profile: 'local', prompt: '',
      tools: ['read', 'bash']});
    new Ledger(store, {teamId: 'default'}).addAgent('A');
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

async function* transcriptSnapshots(body) {
  const reader = body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = '';
  let snapshot = null;
  try {
    for (;;) {
      const {done, value} = await reader.read();
      if (done) return;
      buffer += value;
      for (let end; (end = buffer.indexOf('\n\n')) >= 0;) {
        const frame = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        const data = frame.match(/^data: (.*)$/m)?.[1];
        if (data === undefined) continue;
        const patch = frame.startsWith('event: patch\n');
        snapshot = patch ? applyTranscriptDelta(snapshot, data) : data;
        yield JSON.parse(snapshot);
      }
    }
  } finally {
    await reader.cancel();
  }
}

test('serve-operations pins the approved workspace root and exposes real read', {timeout: 180_000}, async () => {
  const work = mkdtempSync(join(root, 'tmp/flash-g163-'));
  const workspace = join(work, 'workspace');
  const moved = join(work, 'workspace-moved');
  mkdirSync(workspace);
  writeFileSync(join(workspace, 'fixture.txt'), 'G163_POSITIVE_BYTES');
  writeFileSync(join(workspace, 'second.txt'), 'G163_SECOND_BYTES');
  const receiptStart = '{"text":"';
  const unicodePadding = 'x'.repeat(32767 - receiptStart.length);
  const unicodePrefix = receiptStart + unicodePadding;
  writeFileSync(join(workspace, 'unicode.txt'), `${unicodePadding}😀suffix`);
  writeFileSync(join(work, 'outside.txt'), 'G163_OUTSIDE_SECRET');
  symlinkSync(join(work, 'outside.txt'), join(workspace, 'link.txt'));
  writeFileSync(join(workspace, 'large.txt'), 'x'.repeat(256 * 1024 + 1));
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
  const queuedRequest = Promise.withResolvers();
  const releaseQueued = Promise.withResolvers();
  let asyncResult;
  let compactRequests = 0;
  let gatewayInterrupted = false;
  let port;
  let summaries = 0;
  const scripted = {positive: 'fixture.txt', unicode: 'unicode.txt', readonly: 'fixture.txt', pinned: 'fixture.txt',
    escape: '../outside.txt', symlink: 'link.txt', fifo: 'fifo', large: 'large.txt', revoked: 'fixture.txt',
    compact: 'fixture.txt'};
  const gateway = createHttpsServer({key: readFileSync(key), cert: readFileSync(cert)}, async (request, response) => {
    try {
      assert.equal(request.url, '/v1/chat/completions');
      assert.equal(request.method, 'POST');
      let raw = '';
      for await (const chunk of request) raw += chunk;
      const body = JSON.parse(raw);
      assert.equal(body.stream, true);
      const modes = [...JSON.stringify(body.messages).matchAll(/G163_MODE_(\w+)/g)].map(match => match[1]);
      const latest = body.messages.findLastIndex(message => message.role === 'user' && textContent(message).includes('G163_MODE_'));
      const current = body.messages.slice(Math.max(0, latest));
      const resumedDetached = current.some(message => message.role === 'tool' &&
        message.tool_call_id?.startsWith('th-result-') &&
        textContent(message).includes('G163_DETACHED_TIMER'));
      const mode = !body.tools ? 'compact' : resumedDetached ? 'asyncdetached' : modes.at(-1);
      assert(mode, 'mode marker missing from provider request');
      if (mode === 'positive' && !gatewayInterrupted) {
        gatewayInterrupted = true;
        response.writeHead(503, {'Content-Type': 'application/json'});
        response.end(JSON.stringify({error: {code: 'upstream_reset', message: 'gateway disconnected: synthetic-g163-key'}}));
        return;
      }
      assert(!raw.includes('upstream_reset'));
      const frame = (delta, reason) => `data: ${JSON.stringify({choices: [{index: 0, delta, finish_reason: reason}]})}\n\n`;
      if (mode === 'compact') {
        if (!body.tools) {
          if (raw.includes('G163_LONG_HISTORY')) summaries++;
          assert(!raw.includes('G163_MODE_compact'));
          response.writeHead(200, {'Content-Type': 'text/event-stream'});
          response.end(frame({content: 'G163_MODE_compact preserved evidence'}, null) +
            frame({}, 'stop') + 'data: [DONE]\n\n');
          return;
        }
        if (++compactRequests === 1) {
          response.writeHead(400, {'Content-Type': 'application/json'});
          response.end(JSON.stringify({error: {code: 'context_length_exceeded',
            message: "Requested token count exceeds the model's maximum context length"}}));
          return;
        }
        assert(JSON.stringify(body.messages).includes('preserved evidence'));
        assert(!JSON.stringify(body.messages).includes('G163_LONG_HISTORY'));
      }
      if (!advertised.has(mode)) advertised.set(mode,
        (body.tools ?? []).map(entry => entry.function?.name).filter(Boolean));
      const completed = current.filter(message => message.role === 'assistant' &&
        Array.isArray(message.tool_calls) && message.tool_calls.length).length;
      if (mode === 'positive' && completed === 0) {
        await query(port, '/conversations/default/chat', 'POST', {text: '好'});
      }
      if (mode === 'positive' && completed === 1) {
        assert(current.findLastIndex(message => message.role === 'user' && textContent(message).endsWith('好')) >
          current.findLastIndex(message => message.role === 'tool'));
      }
      if (completed > 0 && !received.has(`${mode}:0`)) {
        const result = body.messages.find(message => message.tool_call_id === `${mode}-0`);
        if (result) received.set(`${mode}:0`, textContent(result));
      }
      let step = mode === 'tighten' || completed > 0 ? {name: 'stop_working',
        args: {reason: 'synthetic'}} : {name: 'read', args: {path: scripted[mode]}};
      if (mode === 'invalidargs' && completed === 0) step = {name: 'read', args: {}};
      if (mode === 'nonzero' && completed === 0) {
        step = {name: 'bash', args: {command:
          `node -e 'setTimeout(()=>process.stdout.write("G163_STDOUT"),1000)'; printf G163_STDERR >&2; printf " sk-fixtureSecretForRedaction" >&2; exit 7`}};
      }
      if (mode === 'asyncstatus') {
        const result = current.find(message => message.tool_call_id?.startsWith('th-result-'));
        if (result) asyncResult = textContent(result);
        if (!result && completed === 0) {
          step = {name: 'bash', args: {async: true, command: `node -e 'setTimeout(()=>process.stdout.write("G163_MODE_asyncstatus"),2000)'`}};
        } else if (!result) {
          queuedRequest.resolve();
          await releaseQueued.promise;
        }
      }
      if (mode === 'asyncdetached') {
        if (resumedDetached) {
          assert.equal(body.messages.filter(message => message.role === 'user' &&
            textContent(message).includes('G163_MODE_asyncdetached original user instruction')).length, 1,
          'dedicated async wake must include exactly one copy of the originating chat instruction');
        } else if (completed === 0) {
          step = {name: 'bash', args: {async: true, command: `node -e 'setTimeout(()=>process.stdout.write("G163_DETACHED_TIMER"),2000)'`}};
        }
      }
      if (mode === 'revoked' && completed === 0) {
        const revoke = new DatabaseSync(join(work, 'online.sqlite'));
        try {
          revoke.exec('PRAGMA busy_timeout=3000');
          revoke.prepare("UPDATE ledger_roster SET active=0 WHERE team_id='default' AND agent='A'").run();
        } finally { revoke.close(); }
      }
      response.writeHead(200, {'Content-Type': 'text/event-stream'});
      const calls = [{index: 0, id: `${mode}-${completed}`, type: 'function',
        function: {name: step.name, arguments: JSON.stringify(step.args)}}];
      if (mode === 'positive' && completed === 0) calls.push(
        {index: 1, id: 'positive-invalid', type: 'function', function: {name: 'read', arguments: '{}'}},
        {index: 2, id: 'positive-second', type: 'function',
          function: {name: 'read', arguments: JSON.stringify({path: 'second.txt'})}});
      response.end(frame({tool_calls: calls}, null) +
        frame({}, 'tool_calls') + 'data: [DONE]\n\n');
    } catch (error) { failures.push(error.stack); response.destroy(); }
  });
  gateway.listen(0, '127.0.0.1');
  await once(gateway, 'listening');
  const gatewayPort = gateway.address().port;

  const base = JSON.parse(readFileSync(join(root, 'configs/teamharness.example.json')));
  const online = {active: 'local', agent_presets: {A: 'local'}, providers: {fixture: {provider_id: 'fixture', network: true,
    api: 'openai-chat-completions', base_url: `https://127.0.0.1:${gatewayPort}/v1`,
    credential_ref: 'env:G163_PROVIDER_KEY',
  }}, profiles: {local: {...base.profiles[base.active], provider: 'fixture', workspace, model: 'g163-read',
    timeout_ms: 5000, context_window: undefined, max_context_chars: undefined, max_output: 256,
    compaction: {keepRecentTokens: 1}}}};
  const web = join(work, 'web');
  mkdirSync(web);
  writeFileSync(join(web, 'index.html'), '<title>g163 workspace read</title>');

  const onlineFile = join(work, 'online.sqlite');
  seed(onlineFile);
  const onlineConfig = join(work, 'online.json');
  writeFileSync(onlineConfig, JSON.stringify(online));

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
    port = await freePort();
    service = await startService([binary('r5-sealed-api'), 'serve-operations', '--approve-write-root',
      onlineFile, onlineConfig, web, String(port), binary('team-runtime-host'),
      binary('sqlite-manual-dispatch'), '--pi-node', realpathSync(process.execPath)], env);
    assert.equal(service.address, `127.0.0.1:${port}`);
    const savedSession = await query(port, '/conversations', 'POST', {title:'Rename test',agents:['A'],permission_mode:'read-only'});
    const rename = (previous, id) => query(port, '/agent-library', 'PATCH', {previous, id});
    assert.equal((await rename('A', 'Renamed')).id, 'Renamed');
    assert.equal((await query(port, `/conversations/${savedSession.id}/state`)).agents[0].agent, 'Renamed');
    assert.equal((await query(port, '/conversations/default/state')).agents[0].agent, 'Renamed');
    await rename('Renamed', 'A');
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
    const run = async (mode, expected, suffix = '') => {
      clean();
      const receipt = await query(port, '/conversations/default/chat', 'POST', {text: `G163_MODE_${mode}${suffix}`});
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

    const member = '/conversations/default/agents/A/settings';
    await query(port, member, 'PATCH', {tools: ['read']});
    const transcriptRoute = '/conversations/default/agents/A/transcript';
    const stream = await fetch(`http://127.0.0.1:${port}/api/v2${transcriptRoute}?stream=delta`, {
      headers: {Accept: 'text/event-stream'},
      signal: AbortSignal.timeout(10_000),
    });
    assert.equal(stream.status, 200);
    assert.match(stream.headers.get('content-type'), /^text\/event-stream/);
    const snapshots = transcriptSnapshots(stream.body);
    try {
      const {value: initial} = await snapshots.next();
      assert.deepEqual(initial.runs, []);
      await run('positive', 'tool', `\n${'G163_LONG_HISTORY '.repeat(100)}`);
      let liveReadEntries;
      for await (const transcript of snapshots) {
        const entries = transcript.runs.at(-1)?.entries.filter(entry => entry.name === 'read') ?? [];
        if (entries.filter(entry => entry.kind === 'tool_result').length === 3) {
          liveReadEntries = entries;
          break;
        }
      }
      assert.deepEqual(liveReadEntries?.filter(entry => entry.kind === 'tool').map(entry => entry.call_ref), [1, 2, 3]);
      assert.deepEqual(liveReadEntries?.filter(entry => entry.kind === 'tool_result')
        .map(entry => [entry.call_ref, entry.status]).sort(), [[1, 'ok'], [2, 'error'], [3, 'ok']]);
    } finally {
      await snapshots.return();
    }
    assert(advertised.get('positive').includes('read'));
    assert(!advertised.get('positive').some(name => ['write', 'edit', 'exec', 'bash'].includes(name)));
    assert.match(received.get('positive:0'), /G163_POSITIVE_BYTES/);

    const positiveTranscript = await query(port, transcriptRoute);
    const delivered = positiveTranscript.runs.at(-1).entries.filter(entry => entry.kind === 'delivery');
    assert.deepEqual(delivered.map(entry => entry.message_id), positiveTranscript.conversation.filter(entry => entry.kind === 'user').map(entry => entry.id));
    assert.equal(positiveTranscript.runs.at(-1).entries.at(-1).message_id, positiveTranscript.conversation.at(-1).id);
    assert.equal(delivered.length, 2);
    const timeline = positiveTranscript.runs.at(-1).entries;
    assert(timeline.indexOf(delivered[1]) > timeline.findLastIndex(entry => entry.kind === 'tool_result' && entry.name === 'read'));
    assert(timeline.indexOf(delivered[1]) < timeline.findIndex(entry => entry.kind === 'tool' && entry.name === 'stop_working'));
    const diagnostics = positiveTranscript.runs.at(-1).entries.filter(entry => entry.kind === 'provider_error');
    assert.equal(diagnostics.length, 1);
    assert.match(diagnostics[0].text, /http_503.*1 秒后重试 1\/5\nService Unavailable\n/);
    assert.match(diagnostics[0].text, /"code":"upstream_reset","message":"gateway disconnected: \[REDACTED\]"/);
    assert(!JSON.stringify(positiveTranscript).includes('synthetic-g163-key'));
    const readEntries = positiveTranscript.runs.at(-1).entries.filter(entry => entry.name === 'read');
    const calls = readEntries.filter(entry => entry.kind === 'tool');
    const receipts = readEntries.filter(entry => entry.kind === 'tool_result');
    assert.deepEqual(calls.map(entry => entry.call_ref), [1, 2, 3]);
    assert.deepEqual(receipts.map(entry => entry.call_ref).sort(), [1, 2, 3]);
    const readReceipt = receipts.find(entry => entry.call_ref === 1);
    assert.equal(readReceipt.status, 'ok');
    assert.equal(readReceipt.text, received.get('positive:0'));
    assert.equal(receipts.find(entry => entry.call_ref === 2).code, 'invalid_tool_arguments');
    assert.match(receipts.find(entry => entry.call_ref === 3).text, /G163_SECOND_BYTES/);
    const positiveMonitor = await query(port, `${transcriptRoute}?view=monitor`);
    assert(positiveMonitor.entries.some(entry => entry.kind === 'tool_result' && entry.name === 'read'));
    assert(positiveMonitor.entries.every(entry => !Object.hasOwn(entry, 'text') && !Object.hasOwn(entry, 'call_ref')));

    await run('compact', 'tool');
    const compactAgent = (await state()).agents.find(agent => agent.agent === 'A');
    assert.deepEqual(compactAgent.context_budget, {window: 1048576, max_output: 256});
    assert.equal(compactAgent.compaction.enabled, true);
    assert.equal(compactAgent.compaction.checkpoints, 1);
    assert.equal(typeof compactAgent.compaction.last_auto_at, 'number');
    assert.deepEqual([summaries, compactRequests], [1, 3]);
    assert.match(received.get('compact:0'), /G163_POSITIVE_BYTES/);

    await run('unicode', 'tool');
    assert(received.get('unicode:0').startsWith(`${unicodePrefix}😀suffix`));
    const unicodeRun = (await query(port, transcriptRoute)).runs.at(-1);
    const unicodeReceipt = unicodeRun.entries.find(entry => entry.kind === 'tool_result' && entry.name === 'read');
    assert.equal(unicodeReceipt?.text, unicodePrefix);
    assert(unicodeRun.entries.some(entry => entry.kind === 'tool_result' && entry.name === 'stop_working'));

    await query(port, member, 'PATCH', {tools: null});
    await query(port, '/conversations/default/permission', 'PATCH', {mode: 'workspace-write'});
    const shellRun = run('nonzero', 'tool');
    let activeTool;
    for (let attempt = 0; attempt < 80 && !activeTool; attempt++) {
      await sleep(40);
      activeTool = (await state()).agents.find(agent => agent.agent === 'A')?.active_tool;
    }
    await shellRun;
    assert.equal(activeTool, 'bash');
    assert.equal((await state()).agents.find(agent => agent.agent === 'A').active_tool, null);
    const failedShell = (await query(port, transcriptRoute)).runs.at(-1);
    const shellResult = failedShell.entries.find(entry => entry.kind === 'tool_result' && entry.name === 'bash');
    assert.equal(shellResult.status, 'error');
    assert.equal(shellResult.text, received.get('nonzero:0'));
    assert.match(shellResult.text, /"exit":7/);
    assert.match(shellResult.text, /G163_STDOUT/);
    assert.match(shellResult.text, /G163_STDERR \[REDACTED\]/);
    assert.doesNotMatch(shellResult.text, /sk-fixtureSecretForRedaction/);
    const shellMonitor = await query(port, `${transcriptRoute}?view=monitor`);
    assert.equal(shellMonitor.entries.find(entry => entry.kind === 'tool_result' && entry.name === 'bash').code, 'exec_failed');
    assert(shellMonitor.entries.every(entry => !Object.hasOwn(entry, 'text')));

    await query(port, '/conversations/default/chat', 'POST', {text: 'G163_MODE_asyncstatus'});
    await Promise.race([queuedRequest.promise, sleep(4000, null, {ref: false})
      .then(() => assert.fail(`async acceptance missing: ${failures.join('; ')}`))]);
    let pendingTranscript;
    for (let attempt = 0; attempt < 40; attempt++) {
      pendingTranscript = await query(port, `${transcriptRoute}?view=monitor`);
      if (pendingTranscript.entries.some(entry => entry.kind === 'tool_result' && entry.name === 'bash')) break;
      await sleep(20);
    }
    assert.deepEqual(pendingTranscript.entries.filter(entry => entry.kind === 'tool_result' && entry.name === 'bash')
      .map(entry => entry.status), ['queued']);
    assert.match(received.get('asyncstatus:0'), /"status":"queued"/);
    releaseQueued.resolve();
    const asyncDeadline = Date.now() + 8000;
    while (Date.now() < asyncDeadline) {
      const current = await state();
      if (asyncResult && !current.running.length && !current.queued.length) break;
      await sleep(25);
    }
    assert.match(asyncResult ?? '', /G163_MODE_asyncstatus/);
    const settledTranscript = await query(port, transcriptRoute);
    assert.deepEqual(settledTranscript.runs.flatMap(run => run.entries)
      .filter(entry => entry.kind === 'tool_result' && entry.name === 'bash' && entry.job_id).map(entry => entry.status),
    ['queued', 'ok']);
    const waitReceipts = settledTranscript.runs.flatMap(run => run.entries)
      .filter(entry => entry.kind === 'tool_result' && entry.name === 'bash' && entry.job_id);
    assert.equal(waitReceipts[0].text, received.get('asyncstatus:0'));
    assert.equal(waitReceipts[1].text, asyncResult);
    assert.match(waitReceipts[0].job_id, /^\d+-\d+$/);
    assert.equal(waitReceipts[1].job_id, waitReceipts[0].job_id);
    const waitCall = settledTranscript.runs.flatMap(run => run.entries)
      .find(entry => entry.kind === 'tool' && entry.name === 'bash' && entry.text.includes('G163_MODE_asyncstatus'));
    assert.equal(waitReceipts[0].call_ref, waitCall.call_ref);
    assert.equal(waitReceipts[1].call_ref, undefined);
    const trace = await query(port, '/conversations/default/trace?after=0&limit=200');
    const waitTrace = trace.events.filter(entry => entry.tool_name === 'bash').slice(-2);
    assert.deepEqual(waitTrace.map(entry => entry.kind), ['tool_started', 'tool_finished']);
    assert.equal(waitTrace[0].step_id, waitTrace[1].step_id);
    assert.equal(waitTrace[0].run_id, waitTrace[1].run_id);

    await query(port, '/conversations/default/chat', 'POST', {text: 'G163_MODE_asyncdetached original user instruction'});
    const detachedDeadline = Date.now() + 8000;
    let detachedRuns = [];
    while (Date.now() < detachedDeadline && !failures.length) {
      detachedRuns = (await query(port, transcriptRoute)).runs.filter(run =>
        run.entries.some(entry => entry.job_id && entry.text.includes('G163_DETACHED_TIMER')));
      if (detachedRuns.length === 1 && received.has('asyncdetached:0') &&
        detachedRuns[0].entries.some(entry => entry.name === 'stop_working' && entry.status === 'ok') &&
        !(await state()).running.length) break;
      await sleep(25);
    }
    assert.deepEqual(failures, []);
    assert.equal(detachedRuns.length, 1);
    assert(detachedRuns[0].entries.some(entry => entry.name === 'stop_working' && entry.status === 'ok'));

    await query(port, '/conversations/default/permission', 'PATCH', {mode: 'read-only'});
    await run('readonly', 'tool');
    assert.match(received.get('readonly:0'), /G163_POSITIVE_BYTES/);

    await query(port, member, 'PATCH', {tools: []});
    await run('tighten', 'none');
    assert(!advertised.get('tighten').includes('read'));
    await query(port, member, 'PATCH', {tools: null});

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
      const transcript = await query(port, transcriptRoute);
      const result = transcript.runs.at(-1).entries.find(entry => entry.kind === 'tool_result' && entry.name === 'read');
      assert.equal(result.text, received.get(`${mode}:0`));
      const monitor = await query(port, `${transcriptRoute}?view=monitor`);
      assert.equal(monitor.entries.find(entry => entry.kind === 'tool_result' && entry.name === 'read').code, code);
      assert(monitor.entries.every(entry => !Object.hasOwn(entry, 'text')));
    }

    await run('invalidargs', 'tool');
    const invalidTranscript = await query(port, transcriptRoute);
    const invalidRead = invalidTranscript.runs.at(-1).entries.find(entry =>
      entry.kind === 'tool_result' && entry.name === 'read');
    assert.equal(invalidRead.status, 'error');
    assert.equal(invalidRead.text, received.get('invalidargs:0'));
    assert.match(invalidRead.text, /path/);
    const latest = await query(port, `${transcriptRoute}?view=monitor`);
    assert.equal(latest.entries.find(entry => entry.kind === 'tool_result' && entry.name === 'read').code,
      'invalid_tool_arguments');
    assert(latest.entries.every(entry => !Object.hasOwn(entry, 'text')));
    assert((await query(port, '/conversations/default/trace?after=0&limit=200')).events.some(entry =>
      entry.kind === 'tool_failed' && entry.tool_name === 'read' && entry.code === 'invalid_tool_arguments'));
    const legacy = new DatabaseSync(onlineFile);
    try {
      legacy.exec('PRAGMA busy_timeout=3000');
      legacy.prepare('INSERT INTO records(key,value) VALUES (?,?)').run(
        `agent-transcript:A:${latest.run}:4096`, JSON.stringify({dispatch: latest.run, sequence: 4096, entries: [
          {kind: 'tool_result', name: 'legacy_read', status: 'error', text: 'not_found'},
          {kind: 'tool_result', name: 'private_read', status: 'error', code: 'private_diagnostic', text: 'not_found'},
        ]}));
    } finally { legacy.close(); }
    const legacyMonitor = await query(port, `${transcriptRoute}?view=monitor`);
    assert.equal(legacyMonitor.entries.find(entry => entry.name === 'legacy_read').code, 'not_found');
    assert(!Object.hasOwn(legacyMonitor.entries.find(entry => entry.name === 'private_read'), 'code'));

    await run('revoked', 'none');
    await sleep(750);
    assert.doesNotMatch(received.get('revoked:0') ?? '', /G163_POSITIVE_BYTES/);
    assert(advertised.get('revoked').includes('read'));

    assert.equal(readFileSync(join(moved, 'fixture.txt'), 'utf8'), 'G163_POSITIVE_BYTES');
    assert.equal(readFileSync(join(workspace, 'fixture.txt'), 'utf8'), 'G163_DECOY_REPLACEMENT');
    assert.equal(readFileSync(join(work, 'outside.txt'), 'utf8'), 'G163_OUTSIDE_SECRET');
    assert.deepEqual(failures, [], service.stderr());
  } finally {
    releaseQueued.resolve();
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
