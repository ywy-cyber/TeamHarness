import assert from 'node:assert/strict';
import {spawn, spawnSync} from 'node:child_process';
import {once} from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import {createInterface} from 'node:readline';
import {fileURLToPath} from 'node:url';
import {Ledger} from '../src/infrastructure/ledger.mjs';
import {SqliteDispatch} from '../src/infrastructure/sqlite-dispatch.mjs';
import {Store} from '../src/infrastructure/store.mjs';
import {Trace} from '../src/infrastructure/trace.mjs';

assert.equal(process.argv.length, 2);
const root = fs.realpathSync(fileURLToPath(new URL('../', import.meta.url)));
const tmp = path.join(root, 'tmp');
assert.equal(fs.realpathSync(tmp), tmp);
const work = fs.mkdtempSync(path.join(tmp, 'r5-runtime-composition-'));
const target = path.join(tmp, 'r5-runtime-composition-target');
for (const crate of ['r5-sealed-api', 'team-runtime-host', 'sqlite-manual-dispatch']) {
  const build = spawnSync(process.env.CARGO || 'cargo', ['build', '--offline', '--locked', '--manifest-path',
    `src/prototypes/${crate}/Cargo.toml`, '--target-dir', target], {cwd: root, encoding: 'utf8', timeout: 60_000});
  assert.ifError(build.error);
  assert.equal(build.status, 0, build.stderr);
}
const binary = crate => path.join(target, 'debug', `teamharness-${crate}`);
const front = binary('r5-sealed-api');
const hostArgs = [binary('team-runtime-host'), binary('sqlite-manual-dispatch')];
const runtime = path.join(work, 'writer.r5-runtime');
fs.mkdirSync(runtime);
const writer = path.join(runtime, 'team.manual-dispatch-fixture.sqlite');

const seed = new Store(writer);
try {
  for (const marker of ['rust-r4-candidate', 'rust-manual-dispatch', 'r5-runtime-writer']) seed.put(`fixture:${marker}`, true);
  seed.put('fixture:rust-r4-recovery-team', 'fixture');
  seed.put('control:run-generation', 7);
  const ledger = new Ledger(seed, {teamId: 'fixture', participants: ['A', 'B']});
  ledger.userBroadcast({text: '共享 API 合成历史', targets: ['A', 'B']});
  new SqliteDispatch(seed).enqueue(7, 'A', {prompt: 'synthetic worker'});
  const trace = new Trace(seed);
  trace.initialize();
  trace.append({kind: 'run_started', agent_id: 'A', at: Date.now(), parent_step_id: null});
} finally { seed.close(); }

const disguised = path.join(runtime, 'sealed-copy.manual-dispatch-fixture.sqlite');
fs.copyFileSync(writer, disguised);
const seal = new Store(disguised);
try { seal.put('fixture:r5-sealed', true); } finally { seal.close(); }
function rejected(file, pattern) {
  const before = fs.readFileSync(file);
  const result = spawnSync(front, ['serve-runtime', file, ...hostArgs], {encoding: 'utf8', timeout: 3000});
  assert.ifError(result.error);
  assert.equal(result.status, 1, result.stdout || result.stderr);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, pattern);
  assert.deepEqual(fs.readFileSync(file), before);
  assert(!fs.existsSync(file.replace(/\.sqlite$/, '.host.lock')));
}
rejected(disguised, /sealed fixture cannot be used/);
const hardlink = path.join(runtime, 'hardlink.manual-dispatch-fixture.sqlite');
fs.linkSync(disguised, hardlink);
rejected(hardlink, /isolated writable runtime fixture/);
const unmarked = path.join(runtime, 'unmarked.manual-dispatch-fixture.sqlite');
fs.copyFileSync(writer, unmarked);
const notGranted = new Store(unmarked);
try { notGranted.put('fixture:r5-runtime-writer', false); } finally { notGranted.close(); }
rejected(unmarked, /writer capability marker/);
console.log('3/3 write capability guards: renamed sealed database, hard link, and absent grant');

const args = ['serve-runtime', writer, ...hostArgs, '--pi-node', process.execPath];
const candidate = spawn(front, args, {detached: true, stdio: ['ignore', 'pipe', 'pipe']});
const frames = createInterface({input: candidate.stdout});
const closed = once(candidate, 'close');
let stderr = '';
candidate.stderr.on('data', data => { stderr += data; });
function stopGroup() {
  try { process.kill(-candidate.pid, 'SIGTERM'); } catch (error) { if (error.code !== 'ESRCH') throw error; }
}
const deadline = setTimeout(stopGroup, 15_000);
try {
  const ready = await Promise.race([once(frames, 'line'), closed.then(() => null)]);
  assert(ready, stderr);
  const {address} = JSON.parse(ready[0]);
  assert.match(address, /^127\.0\.0\.1:[1-9][0-9]*$/);
  async function request(endpoint, method = 'GET', body, status = 200) {
    const response = await fetch(`http://${address}${endpoint}`, {method, signal: AbortSignal.timeout(8000),
      ...(body === undefined ? {} : {body: JSON.stringify(body), headers: {'content-type': 'application/json'}})});
    assert.equal(response.status, status);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    return response.json();
  }
  const before = await request('/api/v2/state');
  assert.deepEqual(before.participants, ['A', 'B']);
  assert.equal(before.messages[0].body, '共享 API 合成历史');
  assert.deepEqual(await request('/api/v2/conversations/default/state'), before);
  assert.equal((await request('/api/v2/trace')).events[0].agent_id, 'A');
  const duplicate = spawnSync(front, args, {encoding: 'utf8', timeout: 3000});
  assert.ifError(duplicate.error);
  assert.equal(duplicate.status, 1);
  assert.equal(duplicate.stdout, '');

  const stopped = await request('/api/v2/runtime/stop', 'POST');
  assert.equal(stopped.event, 'stopped');
  assert.equal(stopped.generation, 8);
  assert.deepEqual(stopped.cancelled, [1]);
  const defaultChat = '/api/v2/conversations/default/chat';
  assert.equal((await request(defaultChat, 'POST', {text: ' \ufeff /help'}, 400)).error, 'command');
  assert.equal((await request('/api/v2/chat', 'POST', {text: '    '}, 400)).error, 'chat');
  assert.deepEqual((await request('/api/v2/state')).messages, before.messages);

  const sent = await request('/api/v2/chat', 'POST', {text: '实际 Pi 普通聊天'});
  assert.deepEqual(sent.message.targets, ['A', 'B']);
  assert.equal(sent.run_status, 'ready');
  assert.equal(sent.deferred, false);
  const waiting = () => stderr.split('\n').filter(line => {
    try {
      const event = JSON.parse(line);
      return event.event === 'pi_waiting' && event.generation === 8;
    } catch { return false; }
  });
  const piDeadline = Date.now() + 8000;
  while (waiting().length < 2 && Date.now() < piDeadline) {
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  const piIds = waiting().map(line => JSON.parse(line).id).sort((left, right) => left - right);
  assert.equal(new Set(piIds).size, 2, stderr);
  const active = await request('/api/v2/state');
  assert.deepEqual(active.running, ['A', 'B']);
  assert.deepEqual(active.messages.at(-1), sent.message);

  const alias = await request(defaultChat, 'POST', {text: '默认别名共享历史 Bearer fixture-token sk-fiction'});
  assert.equal(alias.message.seq, sent.message.seq + 1);
  assert.equal(alias.message.body, '默认别名共享历史 Bearer [REDACTED] [REDACTED]');
  const afterAlias = await request('/api/v2/conversations/default/state');
  assert.deepEqual(afterAlias.messages.slice(-2), [sent.message, alias.message]);
  assert.deepEqual(afterAlias.running, ['A', 'B']);
  assert.deepEqual(afterAlias.queued.map(row => row[0]), ['A', 'B']);
  const cancelled = await request('/api/v2/runtime/stop', 'POST');
  assert.equal(cancelled.generation, 9);
  assert.deepEqual(cancelled.piConfirmed, piIds);
  const after = await request('/api/v2/state');
  assert.deepEqual(after.running, []);
  assert.deepEqual(after.queued, []);
  assert.deepEqual(after.messages.slice(-2), [sent.message, alias.message]);
} finally {
  clearTimeout(deadline);
  stopGroup();
  await closed;
  frames.close();
}
const reopened = new Store(writer);
try {
  assert.equal(reopened.get('control:run-generation'), 9);
  assert.deepEqual(reopened.database.prepare('SELECT DISTINCT status FROM team_dispatch').all().map(row => row.status), ['discarded']);
  assert.equal(reopened.database.prepare('SELECT count(*) AS count FROM ledger_message').get().count, 3);
  assert.equal(reopened.database.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
} finally { reopened.close(); }
console.log(`1/1 single writer lock; 1/1 HTTP chat → two real Pi injected transports → GET state → confirmed cancellation`);
console.log(`1/1 default alias and slash boundary; Node reopened epoch 9 and three messages; ${work}`);
