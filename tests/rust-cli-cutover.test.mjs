import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {fileURLToPath} from 'node:url';
import test from 'node:test';

const root = fs.realpathSync(fileURLToPath(new URL('../', import.meta.url)));
const cli = path.join(root, 'src/interfaces/cli/main.mjs');
const config = path.join(root, 'configs/teamharness.example.json');
const candidate = process.env.RUST_CUTOVER_HTTP;
assert(candidate && path.isAbsolute(candidate), 'Set RUST_CUTOVER_HTTP to the frozen candidate HTTP binary');
const fixture = fs.mkdtempSync(path.join(root, 'tmp/rust-cli-cutover-'));
const database = path.join(fixture, 'baseline.sqlite');
const options = ['--file', config, '--db', database];
const env = {PATH: process.env.PATH, HOME: fixture, NODE_NO_WARNINGS: '1'};

function run(binary, args, expected = 0) {
  const result = spawnSync(binary, args, {cwd: fixture, env, encoding: 'utf8', timeout: 5000});
  assert.ifError(result.error);
  assert.equal(result.status, expected, result.stderr || result.stdout);
  return JSON.parse(expected === 0 ? result.stdout : result.stderr);
}

const node = (args, expected) => run(process.execPath, [cli, ...args], expected);
const api = (method, endpoint) => ['api', '--method', method, '--path', endpoint, ...options];

test('config is database-independent but a nominally read-only Node api GET opens/initializes a local database', () => {
  assert.equal(fs.existsSync(database), false);
  node(['config', ...options]);
  assert.equal(fs.existsSync(database), false);
  assert.deepEqual(node(api('GET', '/api/sessions')), []);
  assert.equal(fs.statSync(database).isFile(), true);
});

test('legacy Node POST /api/sessions persists without a launcher or transport and is visible in a fresh CLI process', () => {
  const session = node(api('POST', '/api/sessions'));
  assert.equal(typeof session.id, 'string');
  assert.equal(node(api('GET', `/api/sessions/${session.id}`)).id, session.id);
  const store = new DatabaseSync(database, {readOnly: true});
  try {
    const row = store.prepare('SELECT value FROM records WHERE key=?').get(`session:${session.id}`);
    assert.equal(JSON.parse(row.value).id, session.id);
  } finally { store.close(); }
});

test('frozen Rust binary does not implement official Node live api or agent argv and leaves the fixture unchanged', () => {
  const capture = () => fs.readdirSync(fixture).sort().map(name => {
    const file = path.join(fixture, name);
    return [name, fs.statSync(file, {bigint: true}).ino, fs.readFileSync(file)];
  });
  const before = capture();
  for (const args of [api('GET', '/api/sessions'), api('POST', '/api/sessions'),
    ['agent', '--prompt', 'synthetic cutover probe', ...options]]) {
    assert.match(run(candidate, args, 1).message, /usage:/);
  }
  assert.deepEqual(capture(), before);
});

test.after(() => fs.rmSync(fixture, {recursive: true}));
