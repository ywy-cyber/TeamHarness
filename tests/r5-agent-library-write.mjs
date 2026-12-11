import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import {createInterface} from 'node:readline';
import {fileURLToPath} from 'node:url';
import {ConversationApplication} from '../src/application/conversations.mjs';
import {Store} from '../src/infrastructure/store.mjs';
import {handle} from '../src/interfaces/http/server.mjs';

const root = fs.realpathSync(fileURLToPath(new URL('../', import.meta.url)));
const binaries = process.argv.slice(2);
assert(binaries.length === 3 && binaries.every(file => path.isAbsolute(file)),
  'Usage: node tests/r5-agent-library-write.mjs ABS_HTTP ABS_HOST ABS_SQLITE');
const tmp = path.join(root, 'tmp');
assert.equal(fs.realpathSync(tmp), tmp);
const config = JSON.parse(fs.readFileSync(new URL('./r5-contract/requests.json', import.meta.url))).setup.config;
assert(Object.values(config.profiles).every(profile => profile.network === false));
const endpoint = '/api/v2/agent-library';
const initial = {id: 'web-fixture', profile: config.active, prompt: 'First G75 fixture version'};
const directory = fs.mkdtempSync(path.join(tmp, 'r5-agent-library-'));
const runtime = path.join(directory, 'library.r5-runtime');
const database = path.join(runtime, 'root.manual-dispatch-fixture.sqlite');
const [, host, sqlite] = binaries;

function open() {
  const store = new Store(database);
  const profiles = Object.fromEntries(Object.entries(config.profiles)
    .map(([name, profile]) => [name, {...profile, workspace: directory}]));
  const app = new ConversationApplication(store, profiles[config.active], {
    databasePath: database, presets: config.agent_presets, profiles, defaultProfile: config.active,
  });
  return {
    store,
    app,
    request: (method, body) => handle(app, {method, path: endpoint, body}),
    close() { app.closeConversations(); store.close(); },
  };
}

async function runCandidate(probe) {
  const child = spawn(binaries[0], ['serve-runtime', database, host, sqlite], {
    cwd: root, detached: true, stdio: ['pipe', 'pipe', 'pipe'],
    env: {HOME: process.env.HOME, PATH: process.env.PATH, TEAMHARNESS_FIXTURE_EXIT_ON_STDIN_EOF: '1'},
  });
  child.stdin.on('error', () => {});
  const closed = once(child, 'close');
  const lines = createInterface({input: child.stdout});
  let diagnostics = '';
  child.stderr.on('data', chunk => { diagnostics += chunk; });
  const terminate = () => { try { process.kill(-child.pid, 'SIGKILL'); } catch {} };
  const watchdog = setTimeout(terminate, 15_000);
  try {
    const ready = await Promise.race([once(lines, 'line'), closed.then(() => null)]);
    assert(ready, diagnostics || 'candidate exited before ready');
    const {address} = JSON.parse(ready[0]);
    assert.match(address, /^127\.0\.0\.1:[1-9]\d*$/);
    assert(!address.endsWith(':8765'));
    await probe(async (method, body) => {
      const response = await fetch(`http://${address}${endpoint}`, {
        method, signal: AbortSignal.timeout(5000), redirect: 'error',
        ...(body === undefined ? {} : {
          body: JSON.stringify(body), headers: {'content-type': 'application/json'},
        }),
      });
      return {status: response.status, body: await response.json()};
    });
  } finally {
    child.stdin.end();
    const deadline = setTimeout(terminate, 3000);
    try { assert.deepEqual(await closed, [0, null], diagnostics); }
    finally { clearTimeout(deadline); clearTimeout(watchdog); lines.close(); }
  }
}

try {
  fs.mkdirSync(path.join(runtime, 'web'), {recursive: true});
  fs.writeFileSync(path.join(runtime, 'fixture-config.json'), JSON.stringify(config));
  fs.symlinkSync(path.join(root, 'src/interfaces/web/out'), path.join(runtime, 'web/out'));
  const seed = open();
  const drafts = [
    {...initial, prompt: 'Synthetic concurrent alpha 😀'},
    {...initial, prompt: 'Synthetic concurrent beta'},
    {...initial, prompt: `${'😀'.repeat(4999)} !`},
    {...initial, prompt: 'Synthetic Bearer fixture-secret and sk-fixture-secret'},
  ];
  const invalid = [
    {...initial, profile: 'missing-profile'},
    {...initial, profile: null},
    {...initial, id: '-invalid'},
    {...initial, prompt: '\ufeff\u00a0 '},
    {...initial, prompt: '😀'.repeat(5001)},
    {...initial, extra: true},
  ];
  const expected = [];
  let invalidReplies;
  try {
    const first = await seed.request('POST', initial);
    assert.deepEqual(first, {status: 200, body: {...initial, version: 1}});
    seed.store.put('fixture:r5-runtime-writer', true);
    seed.store.put('fixture:rust-r4-recovery-team', 'fixture');
    await seed.app.dispatch('POST', '/api/v2/chat', {text: 'Synthetic default history', run: false});
    seed.store.database.exec(`CREATE TRIGGER fixture_reject_counter BEFORE INSERT ON records
      WHEN NEW.key='agent-library-counter:fault-agent' BEGIN SELECT RAISE(ABORT,'fixture counter failure'); END`);
  } finally { seed.close(); }

  const oracle = open();
  try {
    oracle.store.database.exec('SAVEPOINT oracle');
    try {
      for (const draft of drafts) expected.push((await oracle.request('POST', draft)).body);
      invalidReplies = await Promise.all(invalid.map(draft => oracle.request('POST', draft)));
      assert(invalidReplies.every(reply => reply.status === 400 && reply.body.error === 'agent_library'));
    } finally { oracle.store.database.exec('ROLLBACK TO oracle; RELEASE oracle'); }
  } finally { oracle.close(); }

  let receipts;
  await runCandidate(async request => {
    for (let index = 0; index < invalid.length; index++) {
      assert.deepEqual(await request('POST', invalid[index]), invalidReplies[index]);
    }
    const failed = await request('POST', {...initial, id: 'fault-agent'});
    assert(failed.status >= 400, 'counter failure must not report a committed version');
    const before = await request('GET');
    assert.deepEqual(before.body.versions, [{...initial, version: 1}]);
    const responses = await Promise.all(drafts.map(draft => request('POST', draft)));
    for (const response of responses) assert.equal(response.status, 200, JSON.stringify(response.body));
    receipts = responses.map(response => response.body).sort((left, right) => left.version - right.version);
    assert.deepEqual(receipts.map(record => record.version), [2, 3, 4, 5]);
    assert.deepEqual(receipts.map(({version, ...record}) => record).sort(byPrompt),
      expected.map(({version, ...record}) => record).sort(byPrompt));
    assert.deepEqual((await request('GET')).body.versions, [{...initial, version: 1}, ...receipts]);
  });
  const reopened = open();
  try {
    assert.equal(reopened.store.get('agent-library:fault-agent:1'), undefined);
    assert.equal(reopened.store.get('agent-library-counter:fault-agent'), undefined);
    assert.equal(reopened.store.get(`agent-library-counter:${initial.id}`), 5);
    assert.deepEqual((await reopened.request('GET')).body, {
      versions: [{...initial, version: 1}, ...receipts], profiles: Object.keys(config.profiles),
    });
    assert.deepEqual(await reopened.request('POST', initial), {status: 200, body: {...initial, version: 6}});
  } finally { reopened.close(); }
  console.log('G75 Agent library: Node/Rust validation, concurrent versions, rollback, redaction and Node continuation passed');
} finally { fs.rmSync(directory, {recursive: true, force: true}); }

function byPrompt(left, right) { return left.prompt.localeCompare(right.prompt); }
