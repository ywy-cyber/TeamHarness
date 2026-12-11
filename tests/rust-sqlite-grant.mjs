import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {Store} from '../src/infrastructure/store.mjs';
import {Ledger} from '../src/infrastructure/ledger.mjs';
import {redact} from '../src/infrastructure/config.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const directory = fs.mkdtempSync(path.join(root, 'tmp/rust-sqlite-grant-'));
const target = path.join(root, 'tmp/rust-sqlite-grant-target');
const teamId = 'synthetic-team';
const message = '\ufeff  用户确认合成事项 😀\n引号：\' "  ';
const input = {teamId, normalizedMessage: redact(message).trim(), at: 1_800_000_000_010, ttlMs: 12345};

function run(file, args, input) {
  const result = spawnSync(file, args, {cwd: root, encoding: 'utf8', input, timeout: 120_000});
  if (result.error) throw result.error;
  return result;
}

const build = run(process.env.CARGO || 'cargo', ['build', '--offline', '--locked', '--manifest-path',
  'src/prototypes/sqlite-grant-transaction/Cargo.toml', '--target-dir', target]);
assert.equal(build.status, 0, build.stderr);
const binary = path.join(target, 'debug/teamharness-sqlite-grant-transaction');
const callRust = (file, ...flags) => run(binary, [file, ...flags], JSON.stringify(input));

function withStore(file, action) {
  const store = new Store(file);
  try {
    return action(new Ledger(store, {teamId, participants: ['A']}), store);
  } finally {
    store.close();
  }
}
function issueNode(ledger, at, raw = message) {
  const clock = Date.now;
  Date.now = () => at;
  try {
    return ledger.issueGrant({kind: 'new_task', message: raw, ttlMs: input.ttlMs});
  } finally {
    Date.now = clock;
  }
}
function image(store) {
  const rows = sql => store.database.prepare(sql).all().map(row => ({...row}));
  return {
    counters: rows('SELECT * FROM ledger_counter ORDER BY name'),
    grants: rows('SELECT * FROM ledger_grant ORDER BY id'),
    records: rows('SELECT * FROM records ORDER BY key'),
    stream: rows('SELECT * FROM stream ORDER BY seq'),
    tasks: rows('SELECT * FROM ledger_task ORDER BY id'),
  };
}
const readImage = file => withStore(file, (_ledger, store) => image(store));

function seed(tag, existing = false, trigger = false) {
  const source = path.join(directory, `${tag}-source.sqlite`);
  withStore(source, (ledger, store) => {
    store.put('fixture:rust-grant', true);
    store.put('unrelated:keep', {synthetic: true});
    if (existing) assert.equal(issueNode(ledger, input.at - 1, 'seed grant').id, 'G-0001');
    if (trigger) store.database.exec(`CREATE TRIGGER injected_grant_failure
      BEFORE INSERT ON ledger_grant BEGIN SELECT RAISE(ABORT,'fixture insert rejected'); END`);
  });
  return name => {
    const file = path.join(directory, `${tag}-${name}.grant-fixture.sqlite`);
    fs.copyFileSync(source, file, fs.constants.COPYFILE_EXCL);
    return file;
  };
}

function rustSuccess(file, expectedId) {
  const result = callRust(file);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), {id: expectedId});
}
function rustFailure(file, expected, ...flags) {
  const result = callRust(file, ...flags);
  assert.equal(result.status, 1, result.stdout || result.stderr);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, expected);
}

for (const existing of [false, true]) {
  const copy = seed(existing ? 'seeded' : 'empty', existing);
  const oracle = copy('node');
  const candidate = copy('rust');
  const expected = withStore(oracle, ledger => issueNode(ledger, input.at));
  rustSuccess(candidate, expected.id);
  withStore(candidate, (ledger, store) => {
    assert.deepEqual({...ledger.getGrant(expected.id)}, {...expected});
    assert.deepEqual(image(store), readImage(oracle));
  });
  fs.writeFileSync(path.join(directory, `${existing ? 'seeded' : 'empty'}-oracle.json`),
    JSON.stringify(readImage(oracle), null, 2));
  console.log(`Node reopen + raw image equal (${existing ? 'existing' : 'missing'} counter): ${expected.id}`);
}

const rollback = seed('rollback', true)('rust');
const beforeRollback = readImage(rollback);
rustFailure(rollback, /injected failure before COMMIT/, '--fail-before-commit');
assert.deepEqual(readImage(rollback), beforeRollback);
rustSuccess(rollback, 'G-0002');
assert.equal(readImage(rollback).grants.length, 2);
console.log('fault after both writes: zero residue, retry reused next id');

const trigger = seed('trigger', false, true)('rust');
const beforeTrigger = readImage(trigger);
rustFailure(trigger, /fixture insert rejected/);
assert.deepEqual(readImage(trigger), beforeTrigger);
console.log('real SQLite insert abort: counter and grant unchanged');

const contested = seed('contested')('rust');
withStore(contested, (ledger, store) => {
  store.database.exec('BEGIN IMMEDIATE');
  try {
    rustFailure(contested, /SQLite status 5:.*locked/);
    assert.deepEqual(image(store).counters, []);
    assert.deepEqual(image(store).grants, []);
    assert.equal(issueNode(ledger, input.at - 1, 'Node owns first write').id, 'G-0001');
    store.database.exec('COMMIT');
  } finally {
    if (store.database.isTransaction) store.database.exec('ROLLBACK');
  }
});
rustSuccess(contested, 'G-0002');
withStore(contested, (ledger, store) => {
  assert.equal(ledger.getGrant('G-0001').message, 'Node owns first write');
  assert.equal(ledger.getGrant('G-0002').message, input.normalizedMessage);
  assert.deepEqual(image(store).counters, [{name: 'G', value: 2}]);
});
console.log('two connections: Rust SQLITE_BUSY under Node write lock, after release allocated next id');

const unmarked = seed('unmarked')('rust');
withStore(unmarked, (_ledger, store) => store.put('fixture:rust-grant', false));
const beforeUnmarked = readImage(unmarked);
rustFailure(unmarked, /missing synthetic fixture marker/);
assert.deepEqual(readImage(unmarked), beforeUnmarked);
console.log(`6/6 transaction scenarios; artifacts ${directory}`);
