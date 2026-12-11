import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {fileURLToPath} from 'node:url';
import {Store} from '../src/infrastructure/store.mjs';
import {Trace} from '../src/infrastructure/trace.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const directory = fs.mkdtempSync(path.join(root, 'tmp/rust-sqlite-store-'));
const buildDir = path.join(root, 'tmp/rust-sqlite-store-target');
const copies = path.join(directory, 'sealed % #? 中文');
fs.mkdirSync(copies);

function seed(name, withTrace) {
  const source = path.join(directory, `${name}-source.sqlite`);
  const store = new Store(source);
  try {
    store.put('fixture:overwritten', {value: 'old'});
    store.transaction(() => {
      store.put('fixture:overwritten', {value: 'new 😀', absent: undefined, explicit: null});
      store.put('fixture:array', [false, 0, '', null, 'line\nnext\u0000']);
      store.put('fixture:中文', {nested: {beta: true, alpha: -7.5}});
      store.put('fixture:𠀀', null);
      store.put('fixture:empty', '');
      store.put('fixture:é', 'composed key');
      store.put('fixture:e\u0301', 'decomposed key');
      store.put('fixture:separators', 'before\u2028middle\u2029after');
    });
    assert.equal(store.get('fixture:missing'), undefined);
    assert.equal(store.get('fixture:𠀀'), null);
    assert.deepEqual(store.get('fixture:overwritten'), {value: 'new 😀', explicit: null});
    assert.equal(store.list('fixture:').length, 8);
    if (withTrace) {
      const trace = new Trace(store);
      trace.initialize();
      trace.append({agent_id: '组员', run_id: 'offline', step_id: 'a', kind: 'agent_start', at: 10});
      trace.append({agent_id: '组员', run_id: 'offline', step_id: 'b', parent_step_id: 'a', kind: 'agent_end', at: 20});
      assert.equal(trace.read().next_cursor, 2);
    }
    assert.equal(store.database.prepare('PRAGMA journal_mode=DELETE').get().journal_mode, 'delete');
  } finally {
    store.close();
  }
  const copy = path.join(copies, `${name}.sqlite`);
  fs.copyFileSync(source, copy, fs.constants.COPYFILE_EXCL);
  fs.chmodSync(copy, 0o400);
  return copy;
}

function snapshotNode(copy) {
  const oracle = new DatabaseSync(copy, {readOnly: true});
  try {
    const read = sql => oracle.prepare(sql).all().map(row => Object.values(row));
    const schema = read('SELECT type, name, tbl_name, CAST(rootpage AS TEXT), sql FROM sqlite_schema ORDER BY type COLLATE BINARY, name COLLATE BINARY');
    const recordColumns = read('SELECT CAST(cid AS TEXT), name, type, CAST([notnull] AS TEXT), dflt_value, CAST(pk AS TEXT) FROM pragma_table_info(\'records\') ORDER BY cid');
    const records = read('SELECT key, value FROM records ORDER BY key COLLATE BINARY');
    const trace = schema.some(([type, name]) => type === 'table' && name === 'runtime_trace') ?
      read('SELECT CAST(seq AS TEXT), event FROM runtime_trace ORDER BY seq') : null;
    return {sqliteVersion: read('SELECT sqlite_version()')[0][0], schema, recordColumns, records, trace};
  } finally {
    oracle.close();
  }
}

function run(file, args) {
  const result = spawnSync(file, args, {cwd: root, encoding: 'utf8', timeout: 120_000});
  if (result.error) throw result.error;
  return result;
}

const built = run(process.env.CARGO || 'cargo', ['build', '--offline', '--locked', '--manifest-path',
  'src/prototypes/sqlite-store-snapshot/Cargo.toml', '--target-dir', buildDir]);
assert.equal(built.status, 0, built.stderr);
const binary = path.join(buildDir, 'debug/teamharness-sqlite-store-snapshot');
const fingerprint = () => Object.fromEntries(fs.readdirSync(copies).sort().map(name => {
  const file = path.join(copies, name);
  return [name, {hash: createHash('sha256').update(fs.readFileSync(file)).digest('hex'),
    mode: fs.statSync(file).mode, inode: fs.statSync(file).ino}];
}));
const fixtures = [seed('store-only', false), seed('store-trace', true)];
const guarded = path.join(copies, 'sidecar-guard.sqlite');
fs.copyFileSync(fixtures[0], guarded, fs.constants.COPYFILE_EXCL);
fs.writeFileSync(`${guarded}-wal`, 'synthetic sidecar marker', {flag: 'wx'});
const initial = fingerprint();

for (const copy of fixtures) {
  const {sqliteVersion: nodeVersion, ...expected} = snapshotNode(copy);
  const result = run(binary, [copy]);
  assert.equal(result.status, 0, result.stderr);
  const {sqliteVersion: rustVersion, ...actual} = JSON.parse(result.stdout);
  assert.deepEqual(actual, expected);
  assert.equal(actual.records.length, expected.trace ? 9 : 8);
  assert.equal(actual.trace?.length ?? 0, expected.trace ? 2 : 0);
  const name = path.basename(copy, '.sqlite');
  fs.writeFileSync(path.join(directory, `${name}-oracle.json`), JSON.stringify({nodeVersion, ...expected}, null, 2));
  console.log(`${name}: schema=${actual.schema.length}, records=${actual.records.length}, trace=${actual.trace?.length ?? 0}; Node ${nodeVersion} / Rust ${rustVersion}`);
}

for (const [file, message] of [[guarded, /sidecar/], [path.join(copies, 'missing.sqlite'), /No such file/]]) {
  const refused = run(binary, [file]);
  assert.equal(refused.status, 1, refused.stdout || refused.stderr);
  assert.match(refused.stderr, message);
  assert.equal(refused.stdout, '');
}
assert.deepEqual(fingerprint(), initial, 'copies and sidecars must not be changed or created by readers');
console.log(`4/4 SQLite snapshot scenarios; artifacts ${directory}`);
