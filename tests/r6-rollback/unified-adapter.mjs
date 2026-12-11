import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import {createInterface} from 'node:readline';
import {setTimeout as delay} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';

const root = fs.realpathSync(fileURLToPath(new URL('../../', import.meta.url)));
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;

export function pinFixture({workspace, rootDatabase, sessions}) {
  assert.equal(workspace, fs.realpathSync(workspace));
  assert.equal(path.dirname(workspace), path.join(root, 'tmp'));
  assert.match(path.basename(workspace), /^r6-rollback-/);
  assert.equal(rootDatabase, path.join(workspace, 'candidate.r5-runtime/root.manual-dispatch-fixture.sqlite'));
  assert.equal(sessions.length, 3);
  assert.equal(sessions[0].id, 'default');
  const files = [];
  try {
    for (const {id, database, realFile} of sessions) {
      assert(id === 'default' || uuid.test(id));
      assert.equal(database, id === 'default' ? rootDatabase : path.join(`${rootDatabase}.conversations`, `${id}.sqlite`));
      assert.equal(realFile, database);
      assert.equal(fs.realpathSync(database), database);
      const fd = fs.openSync(database, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
      files.push({database, fd});
    }
    function identities() {
      return files.map(({database, fd}) => {
        const descriptor = fs.fstatSync(fd, {bigint: true});
        const entry = fs.lstatSync(database, {bigint: true});
        assert(entry.isFile() && entry.nlink === 1n);
        assert.equal(fs.realpathSync(database), database);
        assert.equal(entry.dev, descriptor.dev);
        assert.equal(entry.ino, descriptor.ino);
        return `${entry.dev}-${entry.ino}`;
      });
    }
    assert.equal(new Set(identities()).size, sessions.length);
    return {identities, close: () => files.forEach(({fd}) => fs.closeSync(fd))};
  } catch (error) {
    files.forEach(({fd}) => fs.closeSync(fd));
    throw error;
  }
}

function candidate({build, database}) {
  const binaries = ['r5-sealed-api', 'team-runtime-host', 'sqlite-manual-dispatch']
    .map(name => path.join(build, `teamharness-${name}`));
  const child = spawn(binaries[0], ['serve-runtime', database, ...binaries.slice(1), '--pi-node', process.execPath], {
    cwd: root, detached: true, stdio: ['pipe', 'pipe', 'pipe'],
    env: {HOME: process.env.HOME, PATH: process.env.PATH, TEAMHARNESS_FIXTURE_EXIT_ON_STDIN_EOF: '1'},
  });
  child.stdin.on('error', () => {});
  const closed = once(child, 'close');
  const output = createInterface({input: child.stdout});
  const diagnostic = createInterface({input: child.stderr});
  let stderr = '';
  const waiting = new Map();
  diagnostic.on('line', line => {
    stderr += `${line}\n`;
    try {
      const event = JSON.parse(line);
      if (event.event !== 'pi_waiting') return;
      const ids = waiting.get(event.session) ?? new Set();
      ids.add(event.id);
      waiting.set(event.session, ids);
    } catch {}
  });
  function signalGroup(signal) {
    try { return process.kill(-child.pid, signal); }
    catch (error) { if (error.code !== 'ESRCH') throw error; return false; }
  }
  const deadline = setTimeout(() => signalGroup('SIGKILL'), 30_000);
  const ready = Promise.race([once(output, 'line').then(([line]) => JSON.parse(line)),
    closed.then(([code]) => { throw new Error(`Candidate exited ${code} before readiness: ${stderr}`); })]);
  ready.catch(() => {});
  return {ready, waiting, async close() {
    child.stdin.end();
    const shutdown = setTimeout(() => signalGroup('SIGKILL'), 4000);
    try {
      const status = await closed;
      if (signalGroup(0)) {
        signalGroup('SIGKILL');
        throw new Error('Candidate exited with live descendants');
      }
      return {status, stderr};
    } finally {
      clearTimeout(deadline);
      clearTimeout(shutdown);
      output.close();
      diagnostic.close();
    }
  }};
}

export async function writeThroughCandidate(input, build) {
  assert.equal(input.version, 1);
  assert(path.isAbsolute(build));
  const {workspace, rootDatabase, sessions} = input;
  const pins = pinFixture(input);
  const writer = candidate({build, database: rootDatabase});
  let started = false;
  try {
    const {address} = await writer.ready;
    started = true;
    assert.match(address, /^127\.0\.0\.1:[1-9]\d*$/);
    assert.notEqual(address, '127.0.0.1:8765');
    for (const identity of pins.identities()) {
      assert(fs.lstatSync(path.join(workspace, `.r5-writer-${identity}.lock`)).isFile(), identity);
    }
    const duplicate = candidate({build, database: rootDatabase});
    try {
      await assert.rejects(duplicate.ready, /physical database lock/);
    } finally {
      const {status, stderr} = await duplicate.close();
      assert.deepEqual(status, [1, null], stderr);
    }

    async function post(session, route, body, status = 200) {
      pins.identities();
      const response = await fetch(`http://${address}/api/v2/conversations/${session.id}/${route}`, {
        method: 'POST', body: JSON.stringify(body), headers: {'content-type': 'application/json'},
        redirect: 'error', signal: AbortSignal.timeout(5000),
      });
      const reply = await response.json();
      assert.equal(response.status, status, `${session.label}/${route}: ${JSON.stringify(reply)}`);
      return reply;
    }

    const results = [];
    for (const session of sessions) {
      const {id, request, dispatchAgents} = session;
      const result = await post(session, 'chat', request);
      assert.equal(result.kind, 'new_task');
      assert.equal(result.dispatched, true);
      assert.deepEqual(result.task.participants, dispatchAgents);
      assert.deepEqual(await post(session, 'chat', request),
        {...result, stopped: [], dispatched: false, replayed: true});
      assert.equal((await post(session, 'chat', {...request, run: false}, 400)).error, 'idempotency_conflict');
      results.push({id, result});
    }
    const deadline = Date.now() + 7000;
    while (Date.now() < deadline && sessions.some(({id, dispatchAgents}) =>
      writer.waiting.get(id)?.size !== dispatchAgents.length)) await delay(15);
    for (const session of sessions) {
      const waiting = writer.waiting.get(session.id);
      assert.equal(waiting?.size, session.dispatchAgents.length, session.label);
      const receipt = await post(session, 'stop', {});
      assert.deepEqual(receipt.stopped.slice().sort(), [...waiting].map(id => `dispatch:${id}`).sort(), session.label);
    }
    return {version: 1, results};
  } finally {
    try {
      const {status, stderr} = await writer.close();
      if (started) assert.deepEqual(status, [0, null], stderr);
      pins.identities();
    } finally { pins.close(); }
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const input = JSON.parse(fs.readFileSync(0, 'utf8'));
  console.log(JSON.stringify(await writeThroughCandidate(input, process.argv[2] ?? process.env.R6_UNIFIED_BUILD)));
}
