import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {mkdtemp, rm, writeFile} from 'node:fs/promises';
import path from 'node:path';
import {createInterface} from 'node:readline';
import {setTimeout as sleep} from 'node:timers/promises';
import {Ledger} from '../../src/infrastructure/ledger.mjs';
import {SqliteDispatch} from '../../src/infrastructure/sqlite-dispatch.mjs';
import {Store} from '../../src/infrastructure/store.mjs';

const build = process.env.R4_HOST_BUILD;
assert(path.isAbsolute(build ?? ''), 'Set R4_HOST_BUILD to the absolute debug directory of the isolated offline R4 and G49 build');
const directory = await mkdtemp(path.resolve('tmp/g72-host-'));
const file = path.join(directory, 'gate.manual-dispatch-fixture.sqlite');
let host, exited;
try {
  const store = new Store(file);
  try {
    store.put('fixture:rust-r4-recovery-team', 'fixture');
    store.put('fixture:rust-r4-candidate', true);
    store.put('fixture:rust-manual-dispatch', true);
    store.put('control:run-generation', 7);
    new Ledger(store, {teamId: 'fixture', participants: ['A']});
    new SqliteDispatch(store);
  } finally { store.close(); }

  const adapter = path.join(directory, 'fixture-node');
  await writeFile(adapter, `#!${process.execPath}\nimport(${JSON.stringify(new URL('./worker.mjs', import.meta.url).href)});\n`,
    {mode: 0o700});
  host = spawn(path.join(build, 'teamharness-team-runtime-host'),
    [file, path.join(build, 'teamharness-sqlite-manual-dispatch'), '--pi-node', adapter]);
  exited = once(host, 'close');
  const events = [];
  createInterface({input: host.stdout}).on('line', line => events.push(JSON.parse(line)));
  let stderr = '';
  host.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  const send = text => host.stdin.write(`${text}\n`);
  async function event(name, id) {
    const deadline = performance.now() + 5000;
    while (performance.now() < deadline) {
      const found = events.find(candidate => candidate.event === name && (id === undefined || candidate.id === id));
      if (found) return found;
      if (host.exitCode !== null) break;
      await sleep(10);
    }
    assert.fail(`Missing ${name}: ${JSON.stringify(events)} ${stderr}`);
  }

  await event('ready');
  send('dispatch allow tool');
  const allowed = await event('started');
  const allowedOutcome = await event('gate_outcome', allowed.id);
  assert.equal(allowedOutcome.status, 'ended');
  assert.equal(allowedOutcome.sends, 1);
  await event('finished', allowed.id);

  send('dispatch cancel tool');
  const inflight = await event('gate_in_flight');
  send('stop');
  const stopped = await event('stopped');
  assert.deepEqual(stopped.piConfirmed, [inflight.id]);
  assert.equal(stopped.generation, inflight.generation + 1);
  const cancelled = await event('gate_outcome', inflight.id);
  assert.equal(cancelled.cancelled, true);
  assert.equal(cancelled.lateDenied, true);
  assert.equal(cancelled.sends, 1);
  send('quit');
  assert.deepEqual(await exited, [0, null], stderr);
  const persisted = new Store(file);
  try {
    const rows = persisted.database.prepare('SELECT status FROM team_dispatch ORDER BY id').all();
    assert.deepEqual(rows.map(row => row.status), ['finished', 'discarded']);
  } finally { persisted.close(); }
  console.log('2/2 real Rust host + Pi tool gate scenarios');
} finally {
  if (host && host.exitCode === null && host.signalCode === null) host.kill();
  await exited?.catch(() => {});
  await rm(directory, {recursive: true});
}
