import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {Store} from '../src/infrastructure/store.mjs';
import {Trace} from '../src/infrastructure/trace.mjs';

const root = fs.realpathSync(fileURLToPath(new URL('../', import.meta.url)));
const tmp = path.join(root, 'tmp');
assert.equal(fs.realpathSync(tmp), tmp);
assert.equal(process.argv.length, 2);
const work = fs.mkdtempSync(path.join(tmp, 'r5-sealed-api-'));
const readJson = file => JSON.parse(fs.readFileSync(file, 'utf8'));
const {setup, steps} = readJson(path.join(root, 'tests/r5-contract/requests.json'));
const {shared} = readJson(path.join(root, 'tests/r5-contract/expected.json'));
const config = structuredClone(setup.config);
config.profiles[config.active].workspace = work;
const configFile = path.join(work, 'config.json');
fs.writeFileSync(configFile, JSON.stringify(config), {mode: 0o600});
const database = path.join(work, 'node.sqlite');
const target = path.join(tmp, 'r5-sealed-target');
const env = {HOME: process.env.HOME, PATH: process.env.PATH, NODE_NO_WARNINGS: '1', TEAMHARNESS_COMMAND_PARSER: 'js'};

function invoke(command, args) {
  const result = spawnSync(command, args, {cwd: root, env, encoding: 'utf8', timeout: 60_000});
  assert.ifError(result.error);
  return result;
}

const build = invoke(process.env.CARGO || 'cargo', ['build', '--offline', '--locked', '--manifest-path',
  'src/prototypes/r5-sealed-api/Cargo.toml', '--target-dir', target]);
assert.equal(build.status, 0, build.stderr);
const binary = path.join(target, 'debug/teamharness-r5-sealed-api');

function response(result) {
  assert([0, 1].includes(result.status), result.stderr);
  const ok = result.status === 0;
  assert.equal(ok ? result.stderr : result.stdout, '');
  return {exit: result.status, stream: ok ? 'stdout' : 'stderr', body: JSON.parse(ok ? result.stdout : result.stderr)};
}
function node(method, endpoint, body = {}) {
  return response(invoke(process.execPath, ['src/interfaces/cli/main.mjs', 'api', '--file', configFile,
    '--db', database, '--method', method, '--path', endpoint, '--body', JSON.stringify(body)]));
}
function rust(seal, endpoint, method = 'GET') {
  return response(invoke(binary, ['api', seal, method, endpoint]));
}

let saved;
const savedDB = () => path.join(`${database}.conversations`, `${saved}.sqlite`);
function seal(tag, sources) {
  const directory = path.join(work, `${tag}.r5-sealed`);
  fs.mkdirSync(directory);
  fs.copyFileSync(configFile, path.join(directory, 'fixture-config.json'));
  for (const [name, native] of sources) {
    const store = new Store(native);
    try { store.put('fixture:r5-sealed', true); } finally { store.close(); }
    for (const suffix of ['-wal', '-shm', '-journal']) assert(!fs.existsSync(native + suffix));
    const copy = path.join(directory, `${name}.sqlite`);
    fs.copyFileSync(native, copy, fs.constants.COPYFILE_EXCL);
    fs.chmodSync(copy, 0o400);
  }
  return directory;
}

function immutableRead(directory, action) {
  const files = () => fs.readdirSync(directory).sort();
  const before = files();
  const hashes = before.map(name => fs.readFileSync(path.join(directory, name)));
  const result = action();
  assert.deepEqual(files(), before);
  assert.deepEqual(before.map(name => fs.readFileSync(path.join(directory, name))), hashes);
  return result;
}

function normalize(value, key) {
  if (Array.isArray(value)) return value.map(item => normalize(item));
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([field, item]) => [field, normalize(item, field)]));
  }
  if (saved && value === saved) return '{saved}';
  if (['created_at', 'updated_at', 'at'].includes(key) && Number.isSafeInteger(value) && value > 0) return '{timestamp}';
  return value;
}

const selected = new Set(['initial-catalog', 'missing-conversation', 'refreshed-catalog', 'refreshed-saved',
  'saved-trace', 'bad-trace-query']);
const completed = [];
for (const step of steps) {
  if (step.cli || step.only || step.reopen) continue;
  const endpoint = saved ? step.path.replace('{saved}', saved) : step.path;
  if (step.method === 'POST') {
    const observed = node(step.method, endpoint, step.body);
    if (step.bind) {
      assert.equal(observed.exit, 0);
      saved = observed.body.id;
    }
    continue;
  }
  if (!selected.has(step.id)) continue;
  const oracle = node('GET', endpoint);
  const files = [['catalog', database]];
  if (saved) files.push([saved, savedDB()]);
  const directory = seal(step.id, files);
  const observed = immutableRead(directory, () => rust(directory, endpoint));
  assert.deepEqual(observed, oracle, step.id);
  const {status: _httpStatus, ...expected} = shared[step.id];
  assert.deepEqual(normalize(observed), expected, step.id);
  completed.push(step.id);
}
assert.deepEqual(new Set(completed), selected);
console.log(`6/6 frozen G56 GET responses match fresh Node CLI and Rust`);

const savedTrace = `/api/v2/conversations/${saved}/trace`;
assert.equal(node('GET', '/api/v2/trace').exit, 0);
for (const [databasePath, actor] of [[database, 'A'], [savedDB(), 'B']]) {
  const store = new Store(databasePath);
  try {
    const trace = new Trace(store);
    trace.initialize();
    for (let index = 0; index < 3; index++) {
      trace.append({agent_id: actor, run_id: 'fixture-run', step_id: 'fixture-run', parent_step_id: null,
        kind: 'run_started', at: 1_800_000_000_000 + index});
    }
  } finally { store.close(); }
}
const populated = seal('populated', [['catalog', database], [saved, savedDB()]]);
const traceRoutes = [`${savedTrace}?after=1&limit=1`, `${savedTrace}?recent=1&limit=2`,
  `${savedTrace}?recent=1&%61fter=0&limit=%31`, `${savedTrace}?after=99`,
  `${savedTrace}?limit=1&limit=2`, `${savedTrace}?recent=0`, '/api/v2/trace?limit=1',
  '/api/v2/conversations/default/trace?limit=1'];
for (const endpoint of traceRoutes) {
  assert.deepEqual(immutableRead(populated, () => rust(populated, endpoint)), node('GET', endpoint), endpoint);
}
const savedEvents = rust(populated, `${savedTrace}?recent=1&limit=2`).body;
assert.deepEqual(savedEvents.events.map(event => [event.seq, event.agent_id, event.parent_step_id]), [[2, 'B', null], [3, 'B', null]]);
assert.equal(savedEvents.next_cursor, 3);
assert.equal(rust(populated, '/api/v2/trace?limit=1').body.events[0].agent_id, 'A');
console.log(`8/8 nonempty trace paging, isolation, aliases and invalid query checks match Node CLI`);

assert.equal(immutableRead(populated, () => rust(populated, '/api/v2/chat', 'POST')).body.error, 'sealed_store');
fs.writeFileSync(path.join(populated, 'catalog.sqlite-wal'), '');
assert.match(immutableRead(populated, () => rust(populated, '/api/v2/conversations')).body.message, /sidecar/);
console.log(`2/2 seal guards, byte stability and no generated sidecars; fixtures ${work}`);
