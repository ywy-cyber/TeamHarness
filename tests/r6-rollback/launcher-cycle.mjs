import assert from 'node:assert/strict';
import {spawn, spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {once} from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {createInterface} from 'node:readline';
import {setTimeout as delay} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';
import {pinFixture} from './unified-adapter.mjs';

const script = fileURLToPath(import.meta.url);
const root = fs.realpathSync(path.join(path.dirname(script), '../..'));
const launcher = path.join(os.homedir(), '.codex/skills/project-launcher/launcher.py');
const packer = path.join(root, 'tests/rust-candidate-launcher.mjs');
const nodeEntry = path.join(root, 'src/interfaces/cli/main.mjs');
const name = 'R6Cycle';
const base = '/api/v2/conversations';
const binaryNames = ['r5-sealed-api', 'team-runtime-host', 'sqlite-manual-dispatch'];
const read = file => JSON.parse(fs.readFileSync(file, 'utf8'));
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const bundleDigest = bundle => digest(fs.readFileSync(path.join(bundle.project, 'bundle.json')));
const environment = {HOME: os.homedir(), PATH: process.env.PATH, NODE_NO_WARNINGS: '1'};

function checked(file, args) {
  const result = spawnSync(file, args, {cwd: root, encoding: 'utf8', env: environment, timeout: 120_000});
  assert.ifError(result.error);
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  return result.stdout;
}

function checkPort(port) {
  assert(Number.isInteger(port) && port >= 49152 && port <= 65535);
}

function checkBundle(workspace) {
  const bundle = JSON.parse(checked(process.execPath, [packer, 'preflight', workspace]));
  assert.equal(bundle.workspace, workspace);
  for (const artifact of [bundle.build, bundle.piNode]) {
    assert(path.isAbsolute(artifact) && !path.relative(bundle.project, artifact).startsWith('..'));
  }
  return bundle;
}

export function launcherCycle({workspace, rootDatabase, config, bundleWorkspace, port}) {
  checkPort(port);
  assert.equal(path.dirname(workspace), path.join(root, 'tmp'));
  const facility = path.join(workspace, 'doc_project_startup');
  const manifest = path.join(facility, 'projects.json');
  const log = path.join(facility, 'runtime', name, 'service.log');
  fs.mkdirSync(facility);
  const bundle = checkBundle(bundleWorkspace);
  assert.equal(bundle.port, port);
  const mark = bundleDigest(bundle);
  const receipt = {port, bundle: bundleWorkspace, bundleDigest: mark, piNode: bundle.piNode, phases: []};
  let current;
  let lastLogOffset = 0;
  const launch = action => JSON.parse(checked('/usr/bin/python3',
    [launcher, '--workspace', workspace, action, name, '--no-open']));
  const node = [process.execPath, nodeEntry, 'serve', '--file', config, '--db', rootDatabase, '--port', String(port)];
  const rust = [process.execPath, script, 'bridge', workspace, bundleWorkspace, mark];
  const endpoint = `http://127.0.0.1:${port}`;
  const webDigest = digest(fs.readFileSync(path.join(bundle.project, 'candidate.r5-runtime/web/out/index.html')));
  const groupGone = pid => assert.throws(() => process.kill(-pid, 0), {code: 'ESRCH'});
  const verifyLeases = (identities, held) => checked('/usr/bin/python3', ['-c', `
import fcntl, sys
expected_held = sys.argv[1] == "held"
for path in sys.argv[2:]:
    with open(path, "rb") as lease:
        try:
            fcntl.flock(lease, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            actual_held = True
        else:
            actual_held = False
        if actual_held != expected_held:
            raise SystemExit("Unexpected writer lease state: " + path)
`, held ? 'held' : 'released', ...identities.map(id => path.join(workspace, `.r5-writer-${id}.lock`))]);

  async function request(method, pathname, body, expected = 200) {
    assert(current, 'launcher has no current owner');
    const reply = await fetch(endpoint + pathname, {method, redirect: 'error', signal: AbortSignal.timeout(5000),
      headers: {connection: 'close', ...(body === undefined ? {} : {'content-type': 'application/json'})},
      ...(body === undefined ? {} : {body: JSON.stringify(body)}),
    });
    const data = await reply.json();
    assert.equal(reply.status, expected, JSON.stringify(data));
    return data;
  }

  async function start(mode) {
    assert(!current);
    if (fs.existsSync(manifest)) assert.deepEqual(launch('status').pids, []);
    assert.equal(bundleDigest(checkBundle(bundleWorkspace)), mark);
    if (mode === 'rust') {
      fs.cpSync(path.join(bundle.project, 'candidate.r5-runtime/web'), path.join(path.dirname(rootDatabase), 'web'),
        {recursive: true, errorOnExist: true, force: false});
      fs.copyFileSync(config, path.join(path.dirname(rootDatabase), 'fixture-config.json'), fs.constants.COPYFILE_EXCL);
    }
    fs.writeFileSync(manifest, JSON.stringify({projects: {[name]: {
      path: '.', port, timeout: 20, page: mode === 'node' ? '/' : '/__r6_health',
      entries: [nodeEntry, script],
      command: mode === 'node' ? ['/usr/bin/env', 'HARNESS_LAUNCHER_APPROVED=1', ...node] : rust,
    }}}));
    lastLogOffset = fs.existsSync(log) ? fs.statSync(log).size : 0;
    const started = launch('start');
    current = {mode, pid: started.pid};
    receipt.phases.push(current);
    const status = launch('status');
    assert(status.ready);
    assert.deepEqual(status.pids, [started.pid]);
    assert.equal(launch('start').pid, started.pid, 'repeated start changed owner');
    if (mode === 'rust') {
      const health = await request('GET', '/__r6_health');
      assert.equal(health.pid, started.pid);
      current.rustPid = health.rustPid;
      assert.notEqual(current.rustPid, current.pid);
      assert.equal(health.webDigest, webDigest);
      assert.equal(health.bundleDigest, mark);
      assert.equal(health.piNode, bundle.piNode);
    } else {
      const page = await fetch(endpoint, {headers: {connection: 'close'}, signal: AbortSignal.timeout(5000)});
      assert.equal(page.status, 200);
      assert.equal(digest(Buffer.from(await page.arrayBuffer())), webDigest);
    }
    current.webDigest = webDigest;
  }

  function stop() {
    if (!current) return;
    const phase = current;
    assert.deepEqual(launch('stop').stopped, [phase.pid]);
    assert.deepEqual(launch('status').pids, []);
    groupGone(phase.pid);
    if (phase.rustPid) groupGone(phase.rustPid);
    if (phase.heldLeases) {
      verifyLeases(phase.heldLeases, false);
      phase.releasedLeases = true;
    }
    phase.exited = true;
    current = undefined;
  }

  async function write(input) {
    assert.equal(current?.mode, 'rust');
    const pins = pinFixture(input);
    try {
      const identities = pins.identities();
      verifyLeases(identities, true);
      current.heldLeases = identities;
      const results = [];
      for (const {id, request: draft, dispatchAgents} of input.sessions) {
        const chat = `${base}/${id}/chat`;
        const result = await request('POST', chat, draft);
        assert(result.dispatched);
        assert.deepEqual(result.task.participants, dispatchAgents);
        assert.deepEqual(await request('POST', chat, draft), {...result, stopped: [], dispatched: false, replayed: true});
        assert.equal((await request('POST', chat, {...draft, run: false}, 400)).error, 'idempotency_conflict');
        results.push({id, result});
      }
      const deadline = Date.now() + 7000;
      const waiting = new Map(input.sessions.map(({id}) => [id, new Set()]));
      while (Date.now() < deadline) {
        for (const line of fs.readFileSync(log).subarray(lastLogOffset).toString().split('\n')) {
          if (!line.startsWith('{') || !line.endsWith('}')) continue;
          const event = JSON.parse(line);
          if (event.event === 'pi_waiting') waiting.get(event.session)?.add(event.id);
        }
        if (input.sessions.every(({id, dispatchAgents}) => waiting.get(id).size === dispatchAgents.length)) break;
        await delay(25);
      }
      for (const {id, dispatchAgents} of input.sessions) {
        assert.equal(waiting.get(id).size, dispatchAgents.length);
        const {stopped} = await request('POST', `${base}/${id}/stop`, {});
        assert.deepEqual(stopped.toSorted(), [...waiting.get(id)].map(id => `dispatch:${id}`).toSorted());
        const state = await request('GET', `${base}/${id}/state`);
        assert.deepEqual([state.running, state.queued], [[], []]);
      }
      assert.deepEqual(pins.identities(), identities);
      return {results};
    } finally { pins.close(); }
  }

  return {start, stop, write, request, receipt, build: bundle.build};
}

async function bridge(workspace, bundleWorkspace, expectedDigest) {
  assert.equal(workspace, fs.realpathSync(workspace));
  assert.equal(path.dirname(workspace), path.join(root, 'tmp'));
  assert.match(path.basename(workspace), /^r6-rollback-/);
  const manifest = read(path.join(workspace, 'doc_project_startup/projects.json'));
  const port = manifest.projects[name].port;
  checkPort(port);
  const bundle = checkBundle(bundleWorkspace);
  assert.equal(port, bundle.port);
  assert.equal(bundleDigest(bundle), expectedDigest, 'Launcher selected a different candidate bundle');
  const runtime = path.join(workspace, 'candidate.r5-runtime');
  const database = path.join(runtime, 'root.manual-dispatch-fixture.sqlite');
  assert.equal(database, fs.realpathSync(database));
  assert.equal(fs.lstatSync(database).nlink, 1);
  assert(Object.values(read(path.join(runtime, 'fixture-config.json')).profiles).every(profile => !profile.network));
  const binaries = binaryNames.map(binary => path.join(bundle.build, `teamharness-${binary}`));
  const child = spawn(binaries[0], ['serve-runtime', database, ...binaries.slice(1), '--pi-node', bundle.piNode], {
    cwd: root, env: {...environment, TEAMHARNESS_FIXTURE_EXIT_ON_STDIN_EOF: '1'},
    detached: true, stdio: ['pipe', 'pipe', 'inherit'],
  });
  child.stdin.on('error', () => {});
  const closed = once(child, 'close');
  const lines = createInterface({input: child.stdout});
  let server;
  let timer;
  function group(signal) {
    try { return process.kill(-child.pid, signal); }
    catch (error) { if (error.code !== 'ESRCH') throw error; return false; }
  }
  function stop() {
    if (timer) return;
    server?.close();
    server?.closeAllConnections();
    child.stdin.end();
    timer = setTimeout(() => group('SIGKILL'), 4000);
  }
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
  try {
    const ready = await Promise.race([once(lines, 'line'), closed.then(() => [])]);
    assert(ready.length, 'Rust failed before readiness');
    const {address} = JSON.parse(ready[0]);
    assert.match(address, /^127\.0\.0\.1:[1-9]\d*$/);
    assert.notEqual(address, '127.0.0.1:8765');
    assert(!timer);
    server = http.createServer(async (request, response) => {
      if (request.headers.host !== `127.0.0.1:${port}` || request.headers.origin ||
        !request.url?.startsWith('/') || request.url.startsWith('//') ||
        (request.method !== 'GET' && !(request.method === 'POST' &&
          /^\/api\/v2\/conversations\/(?:default|[a-f0-9-]{36})\/(?:chat|stop)$/.test(request.url)))) {
        response.writeHead(400).end();
        return;
      }
      try {
        const pieces = [];
        let size = 0;
        for await (const part of request) {
          size += part.length;
          assert(size <= 16384);
          pieces.push(part);
        }
        const probe = request.url === '/__r6_health';
        const reply = await fetch(`http://${address}${probe ? '/' : request.url}`, {
          method: request.method, redirect: 'error', signal: AbortSignal.timeout(4000),
          ...(request.method === 'POST' ? {headers: {'content-type': 'application/json'}, body: Buffer.concat(pieces)} : {}),
        });
        const bytes = Buffer.from(await reply.arrayBuffer());
        if (probe) {
          assert.equal(reply.status, 200);
          const webDigest = digest(bytes);
          assert.equal(webDigest, digest(fs.readFileSync(path.join(runtime, 'web/out/index.html'))));
          response.writeHead(200, {'content-type': 'application/json'})
            .end(JSON.stringify({pid: process.pid, rustPid: child.pid, webDigest, bundleDigest: expectedDigest,
              piNode: bundle.piNode}));
        } else {
          response.writeHead(reply.status, {'content-type': reply.headers.get('content-type') || 'application/json'}).end(bytes);
        }
      } catch { response.writeHead(502).end(); }
    });
    server.listen(port, '127.0.0.1');
    await once(server, 'listening');
    assert.deepEqual(await closed, [0, null]);
    assert(timer, 'unexpected Rust exit');
    assert(!group(0), 'Rust descendants still alive');
  } finally {
    stop();
    try { await closed; if (group(0)) group('SIGKILL'); }
    finally { clearTimeout(timer); lines.close(); }
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === script) {
  const [mode, workspace, bundleWorkspace, expectedDigest] = process.argv.slice(2);
  assert.equal(mode, 'bridge');
  await bridge(workspace, bundleWorkspace, expectedDigest);
}
