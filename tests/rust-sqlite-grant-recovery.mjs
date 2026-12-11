import assert from 'node:assert/strict';
import {spawn, spawnSync} from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {Ledger} from '../src/infrastructure/ledger.mjs';
import {Store} from '../src/infrastructure/store.mjs';

assert.equal(process.platform, 'darwin', 'commit gate requires macOS dyld interposition');
assert.equal(process.argv.length, 2, 'this test takes no database path');
const root = fileURLToPath(new URL('../', import.meta.url));
const tmp = fs.realpathSync(path.join(root, 'tmp'));
assert.equal(tmp, path.join(fs.realpathSync(root), 'tmp'), 'fixture workspace must not be redirected');
const directory = fs.mkdtempSync(path.join(tmp, 'rust-sqlite-grant-recovery-'));
const target = path.join(tmp, 'rust-sqlite-grant-target');
const probe = path.join(directory, 'commit-gate.dylib');
const binary = path.join(target, 'debug/teamharness-sqlite-grant-transaction');
const teamId = 'synthetic-recovery';
const ttlMs = 12345;
const start = 1_800_000_001_000;
const env = {...process.env};
delete env.DYLD_INSERT_LIBRARIES;
delete env.TEAMHARNESS_TEST_COMMIT_GATE;

function run(file, args, input) {
  const result = spawnSync(file, args, {cwd: root, env, input, encoding: 'utf8', timeout: 120_000});
  if (result.error) throw result.error;
  assert.equal(result.status, 0, result.stderr);
  return result.stdout;
}

run(process.env.CARGO || 'cargo', ['build', '--offline', '--locked', '--manifest-path',
  'src/prototypes/sqlite-grant-transaction/Cargo.toml', '--target-dir', target]);
run('cc', ['-Wall', '-Wextra', '-Werror', '-dynamiclib', 'tests/fixtures/sqlite-commit-gate.c', '-lsqlite3', '-o', probe]);

function withStore(file, action) {
  const store = new Store(file);
  try {
    return action(store, new Ledger(store, {teamId, participants: ['A']}));
  } finally {
    store.close();
  }
}

function issueNode(file, at, message, expectedId) {
  const clock = Date.now;
  Date.now = () => at;
  try {
    assert.equal(withStore(file, (_store, ledger) => ledger.issueGrant({kind: 'new_task', message, ttlMs})).id, expectedId);
  } finally {
    Date.now = clock;
  }
}

function snapshot(file) {
  return withStore(file, (store, ledger) => {
    const rows = sql => store.database.prepare(sql).all().map(row => ({...row}));
    assert.deepEqual(rows('PRAGMA integrity_check'), [{integrity_check: 'ok'}]);
    assert.deepEqual(rows('PRAGMA journal_mode'), [{journal_mode: 'wal'}]);
    const grants = rows('SELECT * FROM ledger_grant ORDER BY id');
    return {
      grants,
      nodeGrants: grants.map(({id}) => ({...ledger.getGrant(id)})),
      counter: rows('SELECT * FROM ledger_counter ORDER BY name'),
      records: rows('SELECT * FROM records ORDER BY key'),
      tasks: rows('SELECT * FROM ledger_task ORDER BY id'),
      stream: rows('SELECT * FROM stream ORDER BY seq'),
    };
  });
}

const seed = path.join(directory, 'source.sqlite');
withStore(seed, store => {
  store.put('fixture:rust-grant', true);
  store.put('unrelated:keep', {synthetic: true});
});
issueNode(seed, start, 'Node seed', 'G-0001');
assert.equal(fs.existsSync(`${seed}-wal`), false, 'copy only after closed Node seed checkpoints');
function copy(name) {
  const file = path.join(directory, `${name}.grant-fixture.sqlite`);
  fs.copyFileSync(seed, file, fs.constants.COPYFILE_EXCL);
  return file;
}
const rustInput = (at, normalizedMessage) => JSON.stringify({teamId, at, normalizedMessage, ttlMs});
const attemptMessage = 'Rust 崩溃边界 🚦';
const markers = {before: 'COMMIT_GATE before changes=2', after: 'COMMIT_GATE after result=SQLITE_DONE changes=2'};

async function crash(file, phase) {
  const child = spawn(binary, [file], {cwd: root, env: {...env, DYLD_INSERT_LIBRARIES: probe,
    TEAMHARNESS_TEST_COMMIT_GATE: phase}});
  let stderr = '';
  let stdout = '';
  let killedAtGate = false;
  const watchdog = setTimeout(() => child.kill('SIGKILL'), 10_000);
  try {
    const exited = new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('close', (code, signal) => resolve({code, signal}));
    });
    child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
    child.stderr.setEncoding('utf8').on('data', chunk => {
      stderr += chunk;
      if (!killedAtGate && stderr.split('\n').includes(markers[phase])) killedAtGate = child.kill('SIGKILL');
    });
    child.stdin.on('error', () => {});
    child.stdin.end(rustInput(start + 1, attemptMessage));
    assert.deepEqual(await exited, {code: null, signal: 'SIGKILL'}, stderr);
    assert.equal(killedAtGate, true, `watchdog or missing gate: ${stderr}`);
    assert.equal(stdout, '', 'killed before Rust reported success');
    return stderr.trim();
  } finally {
    clearTimeout(watchdog);
  }
}

for (const phase of ['before', 'after']) {
  const candidate = copy(`${phase}-rust`);
  const oracle = copy(`${phase}-oracle`);
  const gate = await crash(candidate, phase);
  if (phase === 'after') issueNode(oracle, start + 1, attemptMessage, 'G-0002');
  const recovered = snapshot(candidate);
  assert.deepEqual(recovered, snapshot(oracle));
  console.log(`${gate}; SIGKILL, Node reopen matches oracle without partial commit`);

  const rollbackId = phase === 'before' ? 'G-0002' : 'G-0003';
  const continuedId = phase === 'before' ? 'G-0003' : 'G-0004';
  for (const file of [candidate, oracle]) issueNode(file, start + 2, 'Node 回切新记录', rollbackId);
  assert.deepEqual(snapshot(candidate), snapshot(oracle));
  const continuedMessage = 'Rust 续写';
  assert.deepEqual(JSON.parse(run(binary, [candidate], rustInput(start + 3, continuedMessage))), {id: continuedId});
  issueNode(oracle, start + 3, continuedMessage, continuedId);
  const final = snapshot(candidate);
  const expected = snapshot(oracle);
  assert.deepEqual(final, expected);
  assert.equal(final.nodeGrants.find(grant => grant.id === rollbackId)?.message, 'Node 回切新记录');
  fs.writeFileSync(path.join(directory, `${phase}.json`), JSON.stringify({gate, recovered, final, expected}, null, 2));
  console.log(`${phase}: Node ${rollbackId} → Rust ${continuedId}; Node record retained, pure Node oracle matches`);
}
console.log(`4/4 recovery and return scenarios; artifacts ${directory}`);
