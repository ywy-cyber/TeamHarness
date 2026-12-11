import assert from 'node:assert/strict';
import {spawn, spawnSync} from 'node:child_process';
import {once} from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import {createInterface} from 'node:readline';
import {fileURLToPath} from 'node:url';
import {Store} from '../src/infrastructure/store.mjs';
import {SqliteDispatch} from '../src/infrastructure/sqlite-dispatch.mjs';

const root = fs.realpathSync(fileURLToPath(new URL('../', import.meta.url)));
const tmp = path.join(root, 'tmp');
assert.equal(fs.realpathSync(tmp), tmp);
assert.equal(process.argv.length, 2);
const work = fs.mkdtempSync(path.join(tmp, 'r5-sealed-http-'));
const seal = path.join(work, 'fixture.r5-sealed');
const target = path.join(tmp, 'r5-sealed-target');
const database = path.join(work, 'node.sqlite');
const configFile = path.join(work, 'config.json');
const readJson = file => JSON.parse(fs.readFileSync(file, 'utf8'));
const {setup, steps} = readJson(path.join(root, 'tests/r5-contract/requests.json'));
const expected = readJson(path.join(root, 'tests/r5-contract/expected.json'));
const config = structuredClone(setup.config);
config.profiles[config.active].workspace = work;
fs.writeFileSync(configFile, JSON.stringify(config));
const env = {HOME: process.env.HOME, PATH: process.env.PATH, NODE_NO_WARNINGS: '1', TEAMHARNESS_COMMAND_PARSER: 'js'};

function invoke(file, args) {
  const result = spawnSync(file, args, {cwd: root, env, encoding: 'utf8', timeout: 60_000});
  assert.ifError(result.error);
  assert([0, 1].includes(result.status), result.stderr);
  return result;
}
function node(method, endpoint, body = {}) {
  const result = invoke(process.execPath, ['src/interfaces/cli/main.mjs', 'api', '--file', configFile,
    '--db', database, '--method', method, '--path', endpoint, '--body', JSON.stringify(body)]);
  return JSON.parse(result.status === 0 ? result.stdout : result.stderr);
}
const build = invoke(process.env.CARGO || 'cargo', ['build', '--offline', '--locked', '--manifest-path',
  'src/prototypes/r5-sealed-api/Cargo.toml', '--target-dir', target]);
assert.equal(build.status, 0, build.stderr);
const binary = path.join(target, 'debug/teamharness-r5-sealed-api');
fs.mkdirSync(path.join(seal, 'web/out'), {recursive: true});
fs.copyFileSync(configFile, path.join(seal, 'fixture-config.json'));
fs.writeFileSync(path.join(seal, 'web/out/index.html'), setup.staticIndex);

let saved;
for (const step of steps) {
  if (step.method !== 'POST' || step.only) continue;
  const result = node(step.method, step.path.replace('{saved}', saved), step.body);
  if (step.bind) saved = result.id;
}
assert(saved);
const savedPath = `/api/v2/conversations/${saved}`;
node('GET', `${savedPath}/trace`);
const savedDatabase = path.join(`${database}.conversations`, `${saved}.sqlite`);
for (const [source, name] of [[database, 'catalog'], [savedDatabase, saved]]) {
  const store = new Store(source);
  try { store.put('fixture:r5-sealed', true); } finally { store.close(); }
  for (const suffix of ['-wal', '-shm', '-journal']) assert(!fs.existsSync(source + suffix));
  const file = path.join(seal, `${name}.sqlite`);
  fs.copyFileSync(source, file, fs.constants.COPYFILE_EXCL);
  fs.chmodSync(file, 0o400);
}
const files = () => fs.readdirSync(seal).sort();
const originals = files();
const initialBytes = originals.map(name => fs.statSync(path.join(seal, name)).isFile() ?
  fs.readFileSync(path.join(seal, name)) : null);

function normalize(value, field) {
  if (value === saved) return '{saved}';
  if (Array.isArray(value)) return value.map(child => normalize(child));
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, normalize(child, key)]));
  }
  if (['created_at', 'updated_at', 'at'].includes(field) && Number.isSafeInteger(value) && value > 0) return '{timestamp}';
  return value;
}

async function withServer(action, directory = seal) {
  const child = spawn(binary, ['serve', directory], {cwd: root, env, stdio: ['ignore', 'pipe', 'pipe']});
  const lines = createInterface({input: child.stdout});
  const closed = once(child, 'close');
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  const timeout = setTimeout(() => child.kill('SIGKILL'), 15_000);
  try {
    const ready = await Promise.race([once(lines, 'line'), closed.then(() => null)]);
    assert(ready, stderr);
    const {address} = JSON.parse(ready[0]);
    assert.match(address, /^127\.0\.0\.1:[1-9]\d*$/);
    const request = async (endpoint, options = {}) => {
      const response = await fetch(`http://${address}${endpoint}`, {...options, signal: AbortSignal.timeout(3000)});
      const body = response.headers.get('content-type').includes('json') ? await response.json() : await response.text();
      return {status: response.status, headers: response.headers, body};
    };
    return await action(request);
  } finally {
    clearTimeout(timeout);
    child.kill();
    await closed;
    lines.close();
  }
}

const selected = steps.filter(step => step.method === 'GET' && !step.only && step.id !== 'initial-catalog');
await withServer(async request => {
  for (const step of selected) {
    const endpoint = step.path.replace('{saved}', saved);
    const rust = await request(endpoint);
    const cli = invoke(binary, ['api', seal, 'GET', endpoint]);
    assert.deepEqual(rust.body, JSON.parse(cli.status === 0 ? cli.stdout : cli.stderr), step.id);
    assert.deepEqual(rust.body, node('GET', endpoint), step.id);
    const contract = expected.shared[step.id];
    assert.equal(rust.status, contract.status);
    for (const [name, value] of Object.entries(expected.apiHeaders)) assert.equal(rust.headers.get(name), value);
    const body = normalize(rust.body);
    const projected = step.select ? Object.fromEntries(step.select.map(pointer => [pointer, body[pointer.slice(1)]])) : body;
    assert.deepEqual(projected, contract.body, step.id);
  }
  for (const step of steps.filter(step => step.only === 'http')) {
    const actual = await request(step.path, {method: step.method, body: step.raw});
    const contract = expected.http[step.id];
    assert.equal(actual.status, contract.status);
    assert.deepEqual(actual.body, contract.body);
    for (const [name, value] of Object.entries(contract.headers)) assert.equal(actual.headers.get(name), value);
  }
  const write = await request('/api/v2/chat', {method: 'POST', body: JSON.stringify({text: 'blocked'})});
  assert.equal(write.body.error, 'sealed_store');
  const origin = await request('/api/v2/state', {headers: {origin: 'https://example.invalid'}});
  assert.equal(origin.body.error, 'origin');
});
assert.equal(selected.length, 8);
assert.deepEqual(files(), originals);
for (const [index, name] of originals.entries()) {
  if (initialBytes[index]) assert.deepEqual(fs.readFileSync(path.join(seal, name)), initialBytes[index]);
}
console.log('12/12 frozen GET, JSON and static fixture responses plus read-only/origin guards over loopback');

node('POST', '/api/v2/chat', {text: '/new_task R5 真实任务 @A', run: false});
const source = new Store(database);
try {
  const dispatch = new SqliteDispatch(source);
  const generation = source.get('control:run-generation');
  dispatch.enqueue(generation, 'A', {taskId: 'T-0001'});
  dispatch.enqueue(generation - 1, 'B', {old: true});
} finally { source.close(); }
const rich = path.join(work, 'populated.r5-sealed');
fs.mkdirSync(rich);
fs.copyFileSync(configFile, path.join(rich, 'fixture-config.json'));
for (const suffix of ['-wal', '-shm', '-journal']) assert(!fs.existsSync(database + suffix));
fs.copyFileSync(database, path.join(rich, 'catalog.sqlite'));
fs.chmodSync(path.join(rich, 'catalog.sqlite'), 0o400);
const oracle = node('GET', '/api/v2/state');
const cli = invoke(binary, ['api', rich, 'GET', '/api/v2/state']);
assert.equal(cli.status, 0, cli.stderr);
const populated = JSON.parse(cli.stdout);
assert.deepEqual(populated, oracle);
assert.deepEqual(populated.queued, [['A', {taskId: 'T-0001'}]]);
assert.equal(populated.tasks[0].id, 'T-0001');
await withServer(async request => {
  const live = await request('/api/v2/state');
  assert.equal(live.status, 200);
  assert.deepEqual(live.body, oracle);
}, rich);
console.log(`1/1 populated state from Node task and dispatch; fixtures ${work}`);
