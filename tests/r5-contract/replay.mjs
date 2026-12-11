import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {settingsFor} from '../accept.mjs';
import {ConversationApplication} from '../../src/application/conversations.mjs';
import {Store} from '../../src/infrastructure/store.mjs';
import {server} from '../../src/interfaces/http/server.mjs';

const root = fs.realpathSync(fileURLToPath(new URL('../../', import.meta.url)));
const tmp = path.join(root, 'tmp');
const readJson = location => JSON.parse(fs.readFileSync(location, 'utf8'));
const {version, setup, steps} = readJson(new URL('./requests.json', import.meta.url));
const traceSchema = readJson(path.join(root, 'contracts/trace.schema.json'));
const entry = 'src/interfaces/cli/main.mjs';
const recording = process.argv[2] === '--print';
assert.equal(process.argv.length, recording ? 3 : 2);
assert.equal(version, 1);
assert.equal(fs.realpathSync(tmp), tmp);
assert.equal(new Set(steps.map(step => step.id)).size, steps.length);
const directory = fs.mkdtempSync(path.join(tmp, 'r5-contract-'));

const apiHeaders = {'content-type': 'application/json; charset=utf-8',
  'cache-control': 'no-store', 'x-content-type-options': 'nosniff'};
const settings = settingsFor(directory);
const config = structuredClone(setup.config);
const {active, profiles, agent_presets: presets} = config;
assert.equal(profiles[active].workspace, '{workspace}');
profiles[active].workspace = directory;
const configFile = path.join(directory, 'config.json');
const staticRoot = path.join(directory, 'web/out');

function select(body, pointers) {
  if (!pointers) return body;
  return Object.fromEntries(pointers.map(pointer => {
    const value = pointer.slice(1).split('/').reduce((object, key) => {
      const field = key.replaceAll('~1', '/').replaceAll('~0', '~');
      assert(Object.hasOwn(object, field), `Missing JSON pointer ${pointer}`);
      return object[field];
    }, body);
    return [pointer, value];
  }));
}

function normalize(value, bindings, key) {
  if (Array.isArray(value)) return value.map(item => normalize(item, bindings));
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([field, item]) => [field, normalize(item, bindings, field)]));
  }
  if (key === 'workspace' && value === directory) return '{workspace}';
  if (['created_at', 'updated_at', 'at'].includes(key) && value !== null) {
    assert(Number.isSafeInteger(value) && value >= 0, `Expected timestamp: ${key}`);
    return value === 0 ? 0 : '{timestamp}';
  }
  for (const [name, id] of bindings) if (value === id) return `{${name}}`;
  return value;
}

function cli(databasePath, step, endpoint) {
  const args = step.cli || ['api', '--method', step.method, '--path', endpoint,
    '--body', JSON.stringify(step.body ?? {})];
  const child = spawnSync(process.execPath, [entry, ...args, '--file', configFile, '--db', databasePath], {
    cwd: root, encoding: 'utf8', timeout: 10000,
    env: {HOME: process.env.HOME, PATH: process.env.PATH, NODE_NO_WARNINGS: '1'},
  });
  assert.ifError(child.error);
  assert([0, 1].includes(child.status), `CLI exited ${child.status}: ${child.stderr}`);
  assert.equal(child.status === 0 ? child.stderr : child.stdout, '');
  return {exit: child.status, stream: child.status === 0 ? 'stdout' : 'stderr',
    body: JSON.parse(child.status === 0 ? child.stdout : child.stderr)};
}

async function http(listener, step, endpoint) {
  let result;
  const request = {method: step.method, url: endpoint, headers: {host: setup.host},
    async *[Symbol.asyncIterator]() {
      if (step.raw !== undefined) yield Buffer.from(step.raw);
      else if (step.body !== undefined) yield Buffer.from(JSON.stringify(step.body));
    }};
  await listener(request, {
    writeHead(status, headers) {
      result = {status, headers: Object.fromEntries(Object.entries(headers).map(
        ([name, value]) => [name.toLowerCase(), value]))};
    },
    end(payload) {
      result.body = result.headers['content-type'].startsWith('application/json') ?
        JSON.parse(payload) : payload.toString();
    },
  });
  return result;
}

async function replay(channel) {
  const databasePath = path.join(directory, `${channel}.sqlite`);
  const bindings = new Map();
  let store;
  let app;
  let listener;
  function open() {
    store = new Store(databasePath);
    app = new ConversationApplication(store, settings, {databasePath, profiles, presets, defaultProfile: active});
    listener = server(app, directory).listeners('request')[0];
  }
  function close() {
    app.closeConversations();
    store.close();
  }
  if (channel === 'http') open();
  const observed = {};
  try {
    for (const step of steps) {
      if (step.reopen) {
        if (channel === 'http') {
          close();
          open();
        }
        continue;
      }
      if ((step.only && step.only !== channel) || (step.cli && channel !== 'cli')) continue;
      const endpoint = step.path?.replace(/\{(\w+)\}/g, (_, name) => {
        assert(bindings.has(name), `Unbound fixture value ${name}`);
        return bindings.get(name);
      });
      const result = channel === 'cli' ? cli(databasePath, step, endpoint) : await http(listener, step, endpoint);
      if (step.bind) {
        assert.match(result.body.id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
        bindings.set(step.bind, result.body.id);
      }
      if (step.trace) {
        assert.deepEqual(Object.keys(result.body).sort(), [...traceSchema.required].sort());
        assert.ok(Array.isArray(result.body.events));
        assert(Number.isSafeInteger(result.body.next_cursor) && result.body.next_cursor >= 0);
      }
      observed[step.id] = {...result, body: select(normalize(result.body, bindings), step.select)};
    }
  } finally {
    if (channel === 'http') close();
  }
  return observed;
}

try {
  assert.deepEqual(profiles[active], settings);
  assert.equal(settings.network, false);
  fs.writeFileSync(configFile, JSON.stringify(config));
  fs.mkdirSync(staticRoot, {recursive: true});
  fs.writeFileSync(path.join(staticRoot, 'index.html'), setup.staticIndex);
  const cliResults = await replay('cli');
  const httpResults = await replay('http');
  const shared = {};
  for (const step of steps.filter(step => step.method && !step.only)) {
    const cliResult = cliResults[step.id];
    const httpResult = httpResults[step.id];
    assert.deepEqual(cliResult.body, httpResult.body, step.id);
    assert.deepEqual(httpResult.headers, apiHeaders, step.id);
    shared[step.id] = {exit: cliResult.exit, stream: cliResult.stream,
      status: httpResult.status, body: httpResult.body};
    delete cliResults[step.id];
    delete httpResults[step.id];
  }
  const result = {version, apiHeaders, shared, cli: cliResults, http: httpResults};
  if (recording) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    assert.deepEqual(result, readJson(new URL('./expected.json', import.meta.url)));
    console.log(`R5 PASS ${Object.keys(shared).length} shared CLI/HTTP, ` +
      `${Object.keys(cliResults).length} CLI-only, ${Object.keys(httpResults).length} HTTP-only`);
  }
} finally {
  fs.rmSync(directory, {recursive: true, force: true});
}
