import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import {createInterface} from 'node:readline';
import {fileURLToPath} from 'node:url';
import {ConversationApplication} from '../src/application/conversations.mjs';
import {Store} from '../src/infrastructure/store.mjs';
import {server} from '../src/interfaces/http/server.mjs';
import {withSessionAdmission} from '../src/prototypes/session-admission-entry/index.mjs';
import {verifyRoleFlow} from './r5-web-role-flow.mjs';

const root = fs.realpathSync(fileURLToPath(new URL('../', import.meta.url)));
const tmp = path.join(root, 'tmp');
assert.equal(fs.realpathSync(tmp), tmp);
const interfaces = path.join(root, 'src/interfaces');
const web = path.join(interfaces, 'web/out');
const fixture = JSON.parse(fs.readFileSync(new URL('./r5-contract/requests.json', import.meta.url)));
const coldStart = process.argv.includes('--cold-start');
const createFlow = process.argv.includes('--create-flow');
const binaries = process.argv.slice(2).filter(argument => !['--cold-start', '--create-flow'].includes(argument));
assert([0, 3].includes(binaries.length), 'Usage: node tests/r5-web-contract.mjs [RUST_HTTP RUST_HOST RUST_SQLITE]');
assert(!createFlow || (binaries.length === 3 && !coldStart), '--create-flow requires the Rust binaries and runs separately from --cold-start');
assert(binaries.every(file => path.isAbsolute(file)), 'Use absolute binary paths');

const index = fs.readFileSync(path.join(web, 'index.html'), 'utf8');
const assetPaths = [...new Set(Array.from(index.matchAll(/<(?:script|link)\b[^>]*\b(?:src|href)="(\/[^"/][^"]*)"/g),
  match => match[1]))];
assert(assetPaths.some(asset => asset.endsWith('.js')));
assert(assetPaths.some(asset => asset.endsWith('.css')));
const mime = {'.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css',
  '.ico': 'image/x-icon', '.svg': 'image/svg+xml', '.woff2': 'font/woff2'};
const base = '/api/v2';
const library = `${base}/agent-library`;
const defaultSession = `${base}/conversations/default`;
const edition = {id: 'web-fixture', version: 1, profile: 'fixture', prompt: 'Synthetic personal prompt'};
const {version: editionNumber, ...draft} = edition;
const role = agent_ref => ({agent_ref, workspace_prompt: null, workspace_prompt_available: false});
const permission = mode => ({mode, available_modes: ['read-only']});

function open(database, directory) {
  const config = structuredClone(fixture.setup.config);
  const {active, profiles, agent_presets: presets} = config;
  const settings = profiles[active];
  settings.workspace = directory;
  assert.equal(settings.network, false);
  const store = new Store(database);
  const app = new ConversationApplication(store, settings, {databasePath: database, presets, profiles, defaultProfile: active});
  return {store, app, close() { app.closeConversations(); store.close(); }};
}

async function seed(database, directory, rust) {
  const instance = open(database, directory);
  try {
    const saved = await instance.app.dispatch('POST', `${base}/conversations`, {title: 'R5 Web saved', agents: ['B']});
    assert.deepEqual(await instance.app.dispatch('POST', library, draft), edition);
    for (const [id, text] of [['default', 'R5 default history'], [saved.id, 'R5 saved history']]) {
      await instance.app.dispatch('POST', `${base}/conversations/${id}/chat`, {text, run: false});
      if (!rust) continue;
      const store = id === 'default' ? instance.store : new Store(path.join(`${database}.conversations`, `${id}.sqlite`));
      try {
        store.put('fixture:r5-runtime-writer', true);
        store.put('fixture:rust-r4-recovery-team', 'fixture');
        if (id !== 'default') store.put('fixture:r5-runtime-conversation', id);
      } finally {
        if (id !== 'default') store.close();
      }
    }
    if (coldStart) {
      const session = `${base}/conversations/${saved.id}`;
      await instance.app.dispatch('PATCH', `${session}/permission`, {mode: 'read-only'});
      await instance.app.dispatch('PATCH', `${session}/agents/B/role`, {agent_ref: {id: edition.id, version: edition.version}});
    }
    return saved;
  } finally { instance.close(); }
}

async function nodeRequest(listener, method, endpoint, body) {
  let result;
  await listener({
    method, url: endpoint, headers: {host: fixture.setup.host},
    async *[Symbol.asyncIterator]() {
      if (body !== undefined) yield Buffer.from(JSON.stringify(body));
    },
  }, {
    writeHead(status, headers) { result = {status, headers: new Headers(headers)}; },
    end(bytes) { result.bytes = Buffer.from(bytes); },
  });
  return result;
}

async function rustServer(database, {pi = false, failInit = false} = {}) {
  const [binary, host, sqlite] = binaries;
  const child = spawn(binary, ['serve-runtime', database, host, sqlite, ...(pi ? ['--pi-node', process.execPath] : [])], {
    cwd: root, detached: true, stdio: ['pipe', 'pipe', 'pipe'],
    env: {HOME: process.env.HOME, PATH: process.env.PATH, TEAMHARNESS_FIXTURE_EXIT_ON_STDIN_EOF: '1',
      ...(failInit ? {TEAMHARNESS_FIXTURE_CREATE_FAIL_INIT_ONCE: '1'} : {})},
  });
  const lines = createInterface({input: child.stdout});
  const closed = once(child, 'close');
  child.stdin.on('error', () => {});
  let diagnostics = '';
  child.stderr.on('data', bytes => { diagnostics += bytes.toString(); });
  function killGroup() {
    try { process.kill(-child.pid, 'SIGKILL'); } catch (error) { if (error.code !== 'ESRCH') throw error; }
  }
  const watchdog = setTimeout(killGroup, 15_000);
  async function close() {
    child.stdin.end();
    const shutdown = setTimeout(killGroup, 3000);
    try { assert.deepEqual(await closed, [0, null], diagnostics); }
    finally { clearTimeout(watchdog); clearTimeout(shutdown); lines.close(); }
  }
  try {
    const ready = await Promise.race([once(lines, 'line'), closed.then(() => null)]);
    assert(ready, diagnostics || 'Rust HTTP exited before listening');
    const {address} = JSON.parse(ready[0]);
    assert.match(address, /^127\.0\.0\.1:[1-9]\d*$/);
    assert.notEqual(address, fixture.setup.host);
    clearTimeout(watchdog);
    return {
      address,
      async waitForPi(sessions) {
        const ready = () => sessions.every(id => diagnostics.includes(`"session":"${id}"`));
        const deadline = Date.now() + 5000;
        while (!ready() && Date.now() < deadline) {
          await new Promise(resolve => setTimeout(resolve, 25));
        }
        assert(ready(), diagnostics || 'Pi did not reach its injected continuation');
      },
      async request(method, endpoint, body) {
        const response = await fetch(`http://${address}${endpoint}`, {
          method, redirect: 'manual', signal: AbortSignal.timeout(3000),
          ...(body === undefined ? {} : {body: JSON.stringify(body), headers: {'content-type': 'application/json'}}),
        });
        return {status: response.status, headers: response.headers, bytes: Buffer.from(await response.arrayBuffer())};
      },
      close,
    };
  } catch (error) {
    await close().catch(() => {});
    throw error;
  }
}

function state(value, participants, text) {
  assert.deepEqual(value.participants, participants);
  assert.deepEqual(value.messages.map(message => message.body), [text]);
  assert.equal(typeof value.can_run, 'boolean');
  for (const key of ['tasks', 'events', 'stream', 'agents']) assert(Array.isArray(value[key]), key);
  assert.deepEqual(value.agents.map(agent => agent.agent), participants);
  assert.deepEqual(value.running, []);
  assert.deepEqual(value.queued, []);
}

async function check(channel, request, saved) {
  let total = 0;
  let failed = 0;
  async function probe(id, method, endpoint, validate, {body, status = 200, type = 'application/json'} = {}) {
    total += 1;
    try {
      const response = await request(method, endpoint, body);
      assert.equal(response.status, status, `HTTP ${response.status}, expected ${status}`);
      assert.equal(response.headers.get('content-type')?.split(';')[0], type);
      assert.equal(response.headers.get('cache-control'), 'no-store');
      assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
      validate(type === 'application/json' ? JSON.parse(response.bytes) : response.bytes, response.headers);
      console.log(`${channel} OK ${id}`);
    } catch (error) {
      failed += 1;
      console.error(`${channel} GAP ${id} ${method} ${endpoint}\n${error.message}`);
    }
  }
  for (const endpoint of ['/', `/?session=${saved.id}`, ...assetPaths]) {
    const pathname = endpoint.split('?')[0];
    const file = pathname === '/' ? 'index.html' : decodeURIComponent(pathname.slice(1));
    const expected = fs.readFileSync(path.join(web, file));
    const type = mime[path.extname(file)];
    assert(type, `Unknown build asset type: ${file}`);
    const label = endpoint.startsWith('/?session=') ? 'saved session URL' : pathname;
    await probe(`static ${label}`, 'GET', endpoint, (bytes, headers) => {
      assert(bytes.equals(expected), 'Static response differs from the exported artifact');
      if (pathname === '/') {
        assert.match(headers.get('content-security-policy') ?? '', /(?:^|;\s*)script-src 'self'/);
        assert.equal(headers.get('referrer-policy'), 'no-referrer');
      }
    }, {type});
  }

  const session = `${base}/conversations/${saved.id}`;
  const member = `${session}/agents/B/role`;
  const bound = role({id: edition.id, version: editionNumber});
  const exact = expected => actual => assert.deepEqual(actual, expected);
  const errorCode = expected => actual => {
    assert.equal(actual.error, expected);
    assert.equal(typeof actual.message, 'string');
  };
  await probe('catalog', 'GET', `${base}/conversations`, actual => {
    assert(actual.sessions.some(row => row.id === 'default'));
    assert(actual.sessions.some(row => row.id === saved.id && row.title === saved.title));
    assert.deepEqual(actual.presets.map(preset => preset.id), ['A', 'B', 'C']);
    assert(actual.presets.every(row => row.profile === edition.profile && typeof row.model === 'string'
      && Array.isArray(row.tools) && row.network === false));
  });
  await probe('default state', 'GET', `${defaultSession}/state`,
    actual => state(actual, ['A', 'B', 'C'], 'R5 default history'));
  await probe('saved refresh state', 'GET', `${session}/state`,
    actual => state(actual, ['B'], 'R5 saved history'));
  await probe('saved recent trace', 'GET', `${session}/trace?recent=1&limit=200`, actual => {
    assert(Array.isArray(actual.events));
    assert(Number.isSafeInteger(actual.next_cursor));
  });
  if (coldStart) {
    await probe('saved metadata', 'GET', session, exact(saved));
    await probe('default metadata', 'GET', defaultSession,
      exact({id: 'default', title: '默认会话', created_at: null}));
    await probe('saved permission', 'GET', `${session}/permission`, exact(permission('read-only')));
    await probe('default permission isolated', 'GET', `${defaultSession}/permission`, exact(permission('legacy')));
    await probe('global library', 'GET', library, exact({versions: [edition], profiles: ['fixture']}));
    await probe('saved role', 'GET', member, exact(role({id: edition.id, version: edition.version})));
    await probe('default role isolated', 'GET', `${defaultSession}/agents/B/role`, exact(role(null)));
    await probe('non-member role rejected', 'GET', `${session}/agents/A/role`, errorCode('not_found'), {status: 404});
    console.log(`${channel} cold start ${total - failed}/${total} passed (${failed} gaps)`);
    return failed;
  }
  await probe('saved permission', 'GET', `${session}/permission`, exact(permission('legacy')));
  await probe('set saved read-only', 'PATCH', `${session}/permission`, exact(permission('read-only')),
    {body: {mode: 'read-only'}});
  await probe('saved permission readback', 'GET', `${session}/permission`, exact(permission('read-only')));
  await probe('default permission isolated', 'GET', `${defaultSession}/permission`, exact(permission('legacy')));
  await probe('permission cannot expand', 'PATCH', `${session}/permission`, errorCode('permission'),
    {body: {mode: 'full-access'}, status: 400});
  await probe('global library', 'GET', library, exact({versions: [edition], profiles: ['fixture']}));
  const nextDraft = {...draft, prompt: 'Second synthetic personal prompt'};
  const next = {...nextDraft, version: 2};
  await probe('append Agent version', 'POST', library, exact(next), {body: nextDraft});
  await probe('library version readback', 'GET', library, actual => {
    assert.deepEqual(actual.profiles, ['fixture']);
    assert.deepEqual([...actual.versions].sort((left, right) => left.version - right.version), [edition, next]);
  });
  await probe('saved role', 'GET', member, exact(role(null)));
  await probe('bind saved role', 'PATCH', member, exact(bound), {body: {agent_ref: bound.agent_ref}});
  await probe('workspace role unavailable', 'PATCH', member, errorCode('instructions'),
    {body: {workspace_prompt: 'ROLE.md'}, status: 400});
  await probe('saved role readback', 'GET', member, exact(bound));
  await probe('default role isolated', 'GET', `${defaultSession}/agents/B/role`, exact(role(null)));
  await probe('non-member role rejected', 'GET', `${session}/agents/A/role`,
    exact({error: 'not_found', message: '会话中没有该 Agent'}), {status: 404});
  await probe('saved public stop', 'POST', `${session}/stop`, exact({stopped: []}), {body: {}});
  await probe('default public stop', 'POST', `${defaultSession}/stop`, exact({stopped: []}), {body: {}});
  await probe('saved history readback after stop request', 'GET', `${session}/state`,
    actual => assert.deepEqual(actual.messages.map(message => message.body), ['R5 saved history']));
  await probe('saved search', 'POST', `${session}/view`, actual => assert(Array.isArray(actual.hits)),
    {body: {query: 'R5 saved history', include_session: [], limit: 30}});
  await probe('saved offline run rejected', 'POST', `${session}/run`, errorCode('network'),
    {body: {agent: 'B'}, status: 400});
  await probe('invalid chat rejected', 'POST', `${session}/chat`, errorCode('chat'),
    {body: {text: ' ', run: true}, status: 400});
  await probe('create another saved session', 'POST', `${base}/conversations`, actual => {
    assert.match(actual.id, /^[\da-f-]{36}$/);
    assert.notEqual(actual.id, saved.id);
    assert.equal(actual.title, 'R5 Web created');
    assert.deepEqual(actual.agents, ['C']);
  }, {body: {title: 'R5 Web created', agents: ['C']}});
  console.log(`${channel} ${total - failed}/${total} passed (${failed} gaps)`);
  return failed;
}

async function verifyCreate(database, directory, saved) {
  const conversations = `${base}/conversations`;
  const childDirectory = `${database}.conversations`;
  const createBody = {title: 'R5 创建后重启 😀', agents: ['C', 'A']};
  const chatText = '新建会话专用聊天';
  const editRoot = sql => {
    const store = new Store(database);
    try { store.database.exec(sql); } finally { store.close(); }
  };
  editRoot(`CREATE TRIGGER r5_create_failure BEFORE INSERT ON records
    WHEN substr(NEW.key,1,13)='conversation:'
    BEGIN SELECT RAISE(IGNORE); END`);
  const initialDatabase = `${saved.id}.sqlite`;
  const sessionFiles = () => fs.readdirSync(childDirectory)
    .filter(name => ![`${initialDatabase}-shm`, `${initialDatabase}-wal`].includes(name) && !name.endsWith('.host.lock'));
  const initialFiles = sessionFiles();
  const send = async (server, method, endpoint, body, expected = 200) => {
    const reply = await server.request(method, endpoint, body);
    assert.equal(reply.status, expected, reply.bytes.toString());
    return JSON.parse(reply.bytes);
  };
  const failed = await rustServer(database, {pi: true, failInit: true});
  try {
    assert.equal((await send(failed, 'POST', conversations, {title: 'duplicate', agents: ['A', 'A']}, 400)).error, 'agent');
    assert.match((await send(failed, 'POST', conversations, createBody, 400)).message, /UNIQUE constraint failed/);
    assert.match((await send(failed, 'POST', conversations, createBody, 400)).message, /wrote zero rows/);
    assert.deepEqual((await send(failed, 'GET', conversations)).sessions.map(row => row.id), ['default', saved.id]);
    assert.deepEqual(sessionFiles(), initialFiles);
  } finally { await failed.close(); }
  editRoot('DROP TRIGGER r5_create_failure');

  const first = await rustServer(database, {pi: true});
  let created;
  try {
    const {presets} = await send(first, 'GET', conversations);
    assert.deepEqual(presets.map(row => row.id), ['A', 'B', 'C']);
    created = await send(first, 'POST', conversations, createBody);
    assert.deepEqual(created.agents, createBody.agents);
    assert.equal(created.title, createBody.title);
    const endpoint = `${conversations}/${created.id}`;
    assert.deepEqual(await send(first, 'GET', endpoint), created);
    assert.deepEqual((await send(first, 'GET', `${endpoint}/state`)).participants, ['A', 'C']);
    assert.equal((await send(first, 'POST', `${endpoint}/chat`, {text: chatText, run: true})).message.body, chatText);
    const deadline = Date.now() + 5000;
    let state;
    do {
      state = await send(first, 'GET', `${endpoint}/state`);
      if (state.running.length === 2) break;
      await new Promise(resolve => setTimeout(resolve, 25));
    } while (Date.now() < deadline);
    assert.deepEqual([...state.running].sort(), ['A', 'C']);
    assert.deepEqual(state.messages.map(row => row.body), [chatText]);
    assert.deepEqual((await send(first, 'GET', `${defaultSession}/state`)).messages.map(row => row.body), ['R5 default history']);
  } finally { await first.close(); }

  const restarted = await rustServer(database, {pi: true});
  try {
    const catalog = await send(restarted, 'GET', conversations);
    assert.deepEqual(catalog.sessions.map(row => row.id), ['default', created.id, saved.id]);
    const endpoint = `${conversations}/${created.id}`;
    assert.deepEqual(await send(restarted, 'GET', endpoint), created);
    const state = await send(restarted, 'GET', `${endpoint}/state`);
    assert.deepEqual(state.messages.map(row => row.body), [chatText]);
    assert.deepEqual(state.running, []);
    assert.equal((await send(restarted, 'POST', `${endpoint}/chat`, {text: '重启后继续', run: true})).message.body, '重启后继续');
    if (process.env.TEAMHARNESS_G75_BROWSER === '1') await browserFixture(restarted, created);
  } finally { await restarted.close(); }

  const reopened = open(database, directory);
  try {
    assert.deepEqual(await reopened.app.dispatch('GET', `${conversations}/${created.id}`), created);
    const state = await reopened.app.dispatch('GET', `${conversations}/${created.id}/state`);
    assert.deepEqual(state.participants, ['A', 'C']);
    assert.deepEqual(state.messages.map(row => row.body), [chatText, '重启后继续']);
  } finally { reopened.close(); }
  console.log('Rust create flow passed: preset selection, child and catalog rollback, same-body retry, live Pi chat, restart and Node reopen');
  return 0;
}

async function browserFixture(server, session) {
  console.log(`Browser fixture http://${server.address}/?session=${session.id} (press Enter to close)`);
  try { await once(process.stdin, 'data', {signal: AbortSignal.timeout(120_000)}); }
  finally { process.stdin.pause(); }
}

async function run(channel) {
  const directory = fs.mkdtempSync(path.join(tmp, 'r5-web-contract-'));
  try {
    const runtime = path.join(directory, 'web-fixture.r5-runtime');
    fs.mkdirSync(runtime);
    const database = path.join(runtime, 'root.manual-dispatch-fixture.sqlite');
    const saved = await seed(database, directory, channel === 'Rust');
    if (channel === 'Rust') {
      fs.writeFileSync(path.join(runtime, 'fixture-config.json'), JSON.stringify(fixture.setup.config));
      fs.mkdirSync(path.join(runtime, 'web'));
      fs.cpSync(web, path.join(runtime, 'web/out'), {recursive: true});
      if (createFlow) return await verifyCreate(database, directory, saved);
      const process = await rustServer(database);
      let gaps;
      try {
        gaps = await check(channel, process.request, saved);
        if (coldStart && gaps === 0 && globalThis.process.env.TEAMHARNESS_G75_BROWSER === '1') {
          await browserFixture(process, saved);
        }
      }
      finally { await process.close(); }
      if (!coldStart && gaps === 0) {
        await verifyRoleFlow({database, directory, saved, edition, open, rustServer});
      }
      return gaps;
    }
    const instance = open(database, directory);
    try {
      const [listener] = server(withSessionAdmission(instance.app), interfaces).listeners('request');
      return await check(channel, (...args) => nodeRequest(listener, ...args), saved);
    } finally { instance.close(); }
  } finally { fs.rmSync(directory, {recursive: true, force: true}); }
}

let failed = await run('Node');
if (binaries.length) failed += await run('Rust');
process.exitCode = Number(failed !== 0);
