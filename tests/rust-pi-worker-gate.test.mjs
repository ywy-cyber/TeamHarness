import assert from 'node:assert/strict';
import {spawn, spawnSync} from 'node:child_process';
import {once} from 'node:events';
import {mkdtempSync} from 'node:fs';
import path from 'node:path';
import {createInterface} from 'node:readline';
import {setTimeout as sleep} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';
import test from 'node:test';
import {Ledger} from '../src/infrastructure/ledger.mjs';
import {SqliteDispatch} from '../src/infrastructure/sqlite-dispatch.mjs';
import {Store} from '../src/infrastructure/store.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const directory = mkdtempSync(path.join(root, 'tmp/g81-worker-'));
const worker = fileURLToPath(new URL('../src/prototypes/team-runtime-host/pi-worker.mjs', import.meta.url));
const generation = 7;
const policyKey = agent => `fixture:rust-r4-tool-policy:${agent}`;
const cargo = process.env.CARGO || path.join(process.env.HOME, '.cargo/bin/cargo');

function seed(name, prepare) {
  const file = path.join(directory, `${name}.manual-dispatch-fixture.sqlite`);
  const store = new Store(file);
  try {
    store.put('fixture:rust-r4-recovery-team', 'fixture');
    store.put('control:run-generation', generation);
    const participants = ['A', 'B'];
    for (const agent of participants) {
      store.put(`agent-library:${agent}:1`, {id: agent, version: 1, profile: 'fixture', prompt: 'fixture'});
    }
    new Ledger(store, {teamId: 'fixture', participants});
    prepare(store, new SqliteDispatch(store));
  } finally { store.close(); }
  return file;
}

function processFor(t, executable, args) {
  const child = spawn(executable, args, {cwd: root, stdio: ['pipe', 'pipe', 'pipe']});
  const exited = once(child, 'close');
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await exited;
  });
  const frames = [];
  let stderr = '';
  child.stderr.on('data', bytes => { stderr += bytes; });
  createInterface({input: child.stdout}).on('line', line => frames.push(JSON.parse(line)));
  return {child, frames, exited, send: line => child.stdin.write(`${line}\n`), async event(kind, id) {
    const until = performance.now() + 5000;
    while (performance.now() < until) {
      const frame = frames.find(entry => entry.event === kind && (id === undefined || entry.id === id));
      if (frame) return frame;
      if (child.exitCode !== null || child.signalCode !== null) break;
      await sleep(10);
    }
    assert.fail(`Missing ${kind}/${id}: ${JSON.stringify(frames)} ${stderr}`);
  }};
}

test('Rust host uses scoped tools, confirms in-flight cancellation, and quarantines a transport loss', async t => {
  const build = process.env.R4_HOST_BUILD || path.join(directory, 'build', 'debug');
  assert(path.isAbsolute(build));
  if (!process.env.R4_HOST_BUILD) {
    for (const crate of ['sqlite-manual-dispatch', 'team-runtime-host']) {
      const result = spawnSync(cargo, ['build', '--offline', '--locked', '--target-dir', path.dirname(build),
        '--manifest-path', `src/prototypes/${crate}/Cargo.toml`], {cwd: root, encoding: 'utf8', timeout: 60_000});
      assert.ifError(result.error);
      assert.equal(result.status, 0, result.stderr);
    }
  }
  const file = seed('host', (store, dispatch) => {
    store.put(policyKey('A'), {tools: ['fixture_probe', 'fixture_stop'], holdProbe: true});
    store.put(policyKey('B'), {tools: ['fixture_stop']});
    dispatch.enqueue(generation, 'A', {prompt: 'A probe'});
    dispatch.enqueue(generation, 'B', {prompt: 'B stop'});
  });
  const host = processFor(t, path.join(build, 'teamharness-team-runtime-host'),
    [file, path.join(build, 'teamharness-sqlite-manual-dispatch'), '--pi-node', process.execPath]);
  await host.event('ready');
  await host.event('pi_tool_waiting', 1);
  assert.deepEqual((await host.event('pi_context', 1)).tools, ['fixture_probe', 'fixture_stop']);
  assert.deepEqual((await host.event('pi_context', 2)).tools, ['fixture_stop']);
  assert.equal((await host.event('pi_tool', 2)).name, 'fixture_stop');
  await host.event('finished', 2);
  host.send('stop');
  assert.deepEqual((await host.event('stopped')).piConfirmed, [1]);
  assert.equal((await host.event('pi_outcome', 1)).status, 'cancelled');
  assert.equal(host.frames.filter(frame => frame.id === 1 && frame.event === 'pi_context').length, 1);
  host.send('quit');
  assert.deepEqual(await host.exited, [0, null]);
  const store = new Store(file);
  try {
    assert.deepEqual(store.database.prepare('SELECT status FROM team_dispatch ORDER BY id').all()
      .map(row => row.status), ['discarded', 'finished']);
  } finally { store.close(); }

  const lost = seed('host-disconnected', (store, dispatch) => {
    store.put(policyKey('A'), {tools: ['fixture_probe', 'fixture_stop'], holdProbe: true});
    dispatch.enqueue(generation, 'A', {prompt: 'Wait for host transport loss'});
  });
  const reopen = () => processFor(t, path.join(build, 'teamharness-team-runtime-host'),
    [lost, path.join(build, 'teamharness-sqlite-manual-dispatch'), '--pi-node', process.execPath]);
  const disconnected = reopen();
  await disconnected.event('pi_tool_waiting', 1);
  disconnected.child.stdin.end();
  assert.deepEqual(await disconnected.exited, [0, null]);
  const recovered = reopen();
  await recovered.event('ready');
  recovered.send('quit');
  assert.deepEqual(await recovered.exited, [0, null]);
  assert(!recovered.frames.some(frame => frame.event === 'started'));
  const reopened = new Store(lost);
  try {
    assert.equal(reopened.database.prepare('SELECT status FROM team_dispatch').get().status, 'needs_check');
  } finally { reopened.close(); }
});

function direct(t, name, policy) {
  const file = seed(name, (store, dispatch) => {
    store.put(policyKey('A'), policy);
    const id = dispatch.enqueue(generation, 'A', {prompt: 'Fixture run'});
    assert(dispatch.claim(id, generation));
  });
  return {file, run: processFor(t, process.execPath, [worker, '1', String(generation), file])};
}

test('default worker reports EOF distinctly and emits no cursor receipt', async t => {
  const {run} = direct(t, 'disconnect', {tools: ['fixture_probe', 'fixture_stop'], holdProbe: true});
  await run.event('pi_tool_waiting', 1);
  run.child.stdin.end();
  assert.equal((await run.event('pi_outcome', 1)).status, 'disconnected');
  assert.deepEqual(await run.exited, [1, null]);
  assert(!run.frames.some(frame => frame.event === 'pi_cursors'));
  assert.equal(run.frames.filter(frame => frame.event === 'pi_context').length, 1);
});

for (const [label, key, value] of [
  ['fixture allowlist', policyKey('A'), {tools: ['fixture_stop']}],
  ['member settings', 'agent-settings:A', {tools: []}],
  ['dispatch generation', 'control:run-generation', generation + 1],
]) {
  test(`a changed ${label} rejects in-flight results and further transport`, async t => {
    const {file, run} = direct(t, label.replaceAll(' ', '-'), {tools: ['fixture_probe', 'fixture_stop'], holdProbe: true});
    await run.event('pi_tool_waiting', 1);
    const store = new Store(file);
    try { store.put(key, value); }
    finally { store.close(); }
    run.send('finish');
    const outcome = await run.event('pi_outcome', 1);
    assert.equal(outcome.status, 'error');
    assert.equal(outcome.reason, 'tool_permission');
    assert.deepEqual(await run.exited, [1, null]);
    assert(!run.frames.some(frame => frame.event === 'pi_cursors'));
    assert.equal(run.frames.filter(frame => frame.event === 'pi_context').length, 1);
    assert.equal((await run.event('pi_tool', 1)).ok, false);
  });
}

test('workspace tool grants are rejected before the provider request', async t => {
  const {run} = direct(t, 'non-fixture-tool', {tools: ['fixture_stop', 'exec', 'write']});
  assert.equal((await run.event('pi_outcome', 1)).reason, 'tool_permission');
  assert.deepEqual(await run.exited, [1, null]);
  assert(!run.frames.some(frame => frame.event === 'pi_context' || frame.event === 'pi_cursors'));
});
