import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {mkdirSync, mkdtempSync, readFileSync, rmSync} from 'node:fs';
import {request} from 'node:http';
import {isAbsolute, join} from 'node:path';
import {createInterface} from 'node:readline';
import {fileURLToPath} from 'node:url';
import {ConversationApplication} from '../src/application/conversations.mjs';
import {server} from '../src/interfaces/http/server.mjs';
import {Store} from '../src/infrastructure/store.mjs';

const binaries = process.argv.slice(2);
assert(binaries.length === 3 && binaries.every(isAbsolute), 'Pass absolute Rust HTTP, host and dispatch binary paths');
const temp = mkdtempSync(fileURLToPath(new URL('../tmp/r5-search-', import.meta.url)));
const runtime = join(temp, 'search.r5-runtime');
mkdirSync(runtime);
const root = join(runtime, 'root.manual-dispatch-fixture.sqlite');
const config = JSON.parse(readFileSync(new URL('./r5-contract/requests.json', import.meta.url))).setup.config;
const profiles = structuredClone(config.profiles);
for (const profile of Object.values(profiles)) profile.workspace = temp;
const open = database => {
  const store = new Store(database);
  const app = new ConversationApplication(store, profiles[config.active], {
    databasePath: database, profiles, presets: config.agent_presets, defaultProfile: config.active,
  });
  return {store, app, close() { app.closeConversations(); store.close(); }};
};
let fixture = open(root);
let node;
let rust;
let closed;
try {
  const {app, store} = fixture;
  const saved = await app.dispatch('POST', '/api/v2/conversations', {title: 'Search fixture', agents: ['B']});
  for (const [id, database] of [['default', root], [saved.id, join(`${root}.conversations`, `${saved.id}.sqlite`)]]) {
    const prefix = `/api/v2/conversations/${id}`;
    const suffix = id === 'default' ? 'default source' : 'saved source';
    for (const text of [`shared searchable phrase "${suffix}"`, `第二条 ${suffix} 100%`, `${suffix} 下划线_a`]) {
      await app.dispatch('POST', `${prefix}/chat`, {text, run: false});
    }
    const fixtureStore = id === 'default' ? store : new Store(database);
    try {
      fixtureStore.put('fixture:r5-runtime-writer', true);
      fixtureStore.put('fixture:rust-r4-recovery-team', 'fixture');
      if (id !== 'default') fixtureStore.put('fixture:r5-runtime-conversation', id);
      fixtureStore.put('session:test-old', {id: 'test-old', actor: 'B', created_at: 1, messages: []});
      fixtureStore.put('session:test-new', {id: 'test-new', actor: 'B', created_at: 2, teamRun: true, messages: [
        {role: 'user', content: [{type: 'text', text: suffix}]},
        {role: 'assistant', content: [{type: 'text', text: 'internal assistant final'}]},
        {role: 'user', teamInternal: true, content: [{type: 'text', text: 'internal reminder'}]},
      ]});
    } finally { if (id !== 'default') fixtureStore.close(); }
  }
  fixture.close();
  fixture = undefined;
  rust = spawn(binaries[0], ['serve-runtime', root, ...binaries.slice(1)], {detached: true,
    env: {...process.env, TEAMHARNESS_FIXTURE_EXIT_ON_STDIN_EOF: '1'}, stdio: ['pipe', 'pipe', 'pipe']});
  closed = once(rust, 'close');
  rust.stdin.on('error', () => {});
  let diagnostics = '';
  rust.stderr.setEncoding('utf8').on('data', data => { diagnostics += data; });
  const output = createInterface({input: rust.stdout});
  const [ready] = await Promise.race([once(output, 'line', {signal: AbortSignal.timeout(5000)}),
    closed.then(() => assert.fail(diagnostics))]);
  const rustUrl = `http://${JSON.parse(ready).address}`;
  fixture = open(root);
  node = server(fixture.app, fileURLToPath(new URL('../src/interfaces', import.meta.url)), 0);
  node.listen(0, '127.0.0.1');
  await once(node, 'listening', {signal: AbortSignal.timeout(5000)});
  const nodeUrl = `http://127.0.0.1:${node.address().port}`;
  async function post(base, path, body) {
    const headers = {'Content-Type': 'application/json'};
    if (base === nodeUrl) {
      headers.Host = '127.0.0.1:0';
      return new Promise((resolve, reject) => {
        const call = request(new URL(path, base), {method: 'POST', headers, signal: AbortSignal.timeout(5000)}, async response => {
          try {
            const chunks = [];
            for await (const chunk of response) chunks.push(chunk);
            resolve({status: response.statusCode, body: JSON.parse(Buffer.concat(chunks))});
          } catch (error) { reject(error); }
        });
        call.on('error', reject);
        call.end(JSON.stringify(body));
      });
    }
    const response = await fetch(`${base}${path}`, {
      method: 'POST', headers, body: JSON.stringify(body), signal: AbortSignal.timeout(5000),
    });
    return {status: response.status, body: await response.json()};
  }
  const probes = [
    {query: 'shared searchable', include_session: [], limit: 30},
    {query: '"searchable phrase"', limit: 30},
    {query: '\ufeff  100%  '},
    {query: '%'},
    {query: '_'},
    {query: '第二'},
    {query: '', kinds: ['chat'], limit: 1},
    {query: '', agent: 'user', cursor: 3, limit: 30},
    {query: 'searchable', include_session: ['B'], limit: 30},
    {query: 'searchable', include_session: ['missing']},
    {query: '', limit: 101},
    {query: '', kinds: []},
  ];
  for (const id of ['default', saved.id]) {
    const endpoint = `/api/v2/conversations/${id}/view`;
    for (const body of probes) {
      const expected = await post(nodeUrl, endpoint, body);
      const actual = await post(rustUrl, endpoint, body);
      assert.equal(actual.status, expected.status, JSON.stringify({id, body, actual, expected}));
      if (expected.body.hits) {
        for (const [index, hit] of expected.body.hits.entries()) {
          assert(Math.abs(actual.body.hits[index].score - hit.score) < 1e-12);
          actual.body.hits[index].score = hit.score;
        }
      }
      assert.deepEqual(actual, expected, JSON.stringify({id, body}));
    }
  }
  for (const [id, onlyHere, elsewhere] of [['default', 'default', 'saved'], [saved.id, 'saved', 'default']]) {
    const endpoint = `/api/v2/conversations/${id}/view`;
    assert((await post(rustUrl, endpoint, {query: onlyHere})).body.hits.length > 0);
    assert.deepEqual((await post(rustUrl, endpoint, {query: elsewhere})).body.hits, []);
  }
  console.log(`PASS ${probes.length * 2 + 4} loopback Node/Rust search checks`);
} finally {
  if (rust) {
    rust.stdin.end();
    const watchdog = setTimeout(() => {
      try { process.kill(-rust.pid, 'SIGKILL'); } catch (error) {
        if (error.code !== 'ESRCH') throw error;
      }
    }, 5000);
    try { await closed; } finally { clearTimeout(watchdog); }
  }
  if (node?.listening) await new Promise((resolve, reject) => node.close(error => error ? reject(error) : resolve()));
  fixture?.close();
  rmSync(temp, {recursive: true, force: true});
}
