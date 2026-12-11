import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {chmodSync, copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync} from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {fileURLToPath} from 'node:url';
import {Store} from '../src/infrastructure/store.mjs';
import {taskInput} from './coordination.mjs';

const binary = process.env.RUST_LEGACY_TASKS_BIN;
assert(binary && path.isAbsolute(binary), 'Set RUST_LEGACY_TASKS_BIN to the candidate binary');
const root = realpathSync(fileURLToPath(new URL('../', import.meta.url)));
const fixture = mkdtempSync(path.join(root, 'tmp/g160-'));
const database = path.join(fixture, 'node.sqlite');
const cli = path.join(root, 'src/interfaces/cli/main.mjs');
const config = path.join(root, 'configs/teamharness.example.json');
const env = {PATH: process.env.PATH, HOME: fixture, NODE_NO_WARNINGS: '1'};

function run(command, ...args) {
  const result = spawnSync(command, args, {cwd: fixture, env, encoding: 'utf8', timeout: 5000});
  assert.ifError(result.error);
  assert([0, 1].includes(result.status), result.stderr);
  const ok = result.status === 0;
  return {exit: result.status, body: JSON.parse(ok ? result.stdout : result.stderr),
    stdout: result.stdout, stderr: result.stderr};
}

function node(method, endpoint, body) {
  return run(process.execPath, cli, 'api', '--file', config, '--db', database, '--method', method,
    ...(endpoint === undefined ? [] : ['--path', endpoint]), ...(body === undefined ? [] : ['--body', JSON.stringify(body)]));
}

function seal(name) {
  const store = new Store(database);
  try { store.put('fixture:r5-sealed', true); } finally { store.close(); }
  const directory = path.join(fixture, `${name}.r5-sealed`);
  mkdirSync(directory);
  const copy = path.join(directory, 'catalog.sqlite');
  copyFileSync(database, copy);
  chmodSync(copy, 0o400);
  return {directory, copy};
}

test('empty legacy default is an empty list in both CLIs', () => {
  const oracle = node('GET');
  assert.deepEqual(oracle, {exit: 0, body: [], stdout: '[]\n', stderr: ''});
  const {directory} = seal('empty');
  assert.deepEqual(run(binary, 'api', directory, 'GET', '/api/tasks'), oracle);
});

test('legacy metadata, ordering, detail and deletion match Node, without touching the sealed copy', () => {
  const created = ['甲 😀', '乙 Bearer synthetic-token', '已删'].map((goal, priority) => {
    const items = [{id: '甲', '10': 'numeric', '2': 'first', zeta: 'escaped "quote" \\ \n {]},:', alpha: [true, {}, []]}];
    const result = node('POST', '/api/tasks', taskInput({goal, priority, items}));
    assert.equal(result.exit, 0, JSON.stringify(result));
    return result.body;
  });
  assert.equal(node('DELETE', `/api/tasks/${created[2].id}`).exit, 0);
  const v2 = node('POST', '/api/v2/chat', {text: '/new_task 纯 V2 | 不进旧列表 | 验收 @A', run: false});
  assert.equal(v2.exit, 0, JSON.stringify(v2));
  const listed = node('GET');
  assert.deepEqual(listed.body.map(item => item.id), created.slice(0, 2).map(item => item.id).sort());
  assert(listed.body.some(item => item.goal === '乙 Bearer [REDACTED]'));
  const {directory, copy} = seal('populated');
  const before = readFileSync(copy);
  assert.equal(run(binary, 'api', directory, 'GET', '/api/tasks').stdout, listed.stdout, 'list raw stdout');
  for (const endpoint of [...created.map(task => `/api/tasks/${task.id}`),
    `/api/tasks/${created[0].id}/legacy-extra?unused=1`, "/api/tasks/不存在'的键"]) {
    const actual = run(binary, 'api', directory, 'GET', endpoint);
    const expected = node('GET', endpoint);
    assert.equal(actual.stdout, expected.stdout, `${endpoint} raw stdout`);
    assert.deepEqual(actual, expected, endpoint);
  }
  assert.equal(run(binary, 'api', directory, 'POST', '/api/tasks').exit, 1);
  assert.deepEqual(readdirSync(directory), ['catalog.sqlite']);
  assert.deepEqual(readFileSync(copy), before);
});

test.after(() => rmSync(fixture, {recursive: true}));
