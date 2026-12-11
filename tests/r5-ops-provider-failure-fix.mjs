import assert from 'node:assert/strict';
import {spawn, execFileSync} from 'node:child_process';
import {once} from 'node:events';
import {mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync} from 'node:fs';
import {createServer} from 'node:https';
import {createServer as reserve} from 'node:net';
import {join} from 'node:path';
import {createInterface} from 'node:readline';
import {getCACertificates, setDefaultCACertificates} from 'node:tls';
import {ConversationApplication} from '../src/application/conversations.mjs';
import {handle} from '../src/interfaces/http/server.mjs';
import {Store} from '../src/infrastructure/store.mjs';

const [debug] = process.argv.slice(2);
assert(debug?.startsWith('/'));
const root = realpathSync(new URL('../', import.meta.url));
const work = mkdtempSync(join(root, 'tmp/g154-provider-'));
const cert = join(work, 'cert.pem');
const key = join(work, 'key.pem');
const token = 'G154_SYNTHETIC_ONLY';
const counts = new Map();
const ca = getCACertificates('default');
let gateway, child, exited, oracle, oracleStore;
try {
  execFileSync('openssl', ['req', '-x509', '-nodes', '-newkey', 'rsa:2048', '-days', '1', '-subj', '/CN=127.0.0.1',
    '-addext', 'subjectAltName=IP:127.0.0.1', '-keyout', key, '-out', cert], {timeout: 10000, stdio: 'ignore'});
  setDefaultCACertificates([...ca, readFileSync(cert, 'utf8')]);
  process.env.G154_SYNTHETIC_KEY = token;
  gateway = createServer({key: readFileSync(key), cert: readFileSync(cert)}, async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const mode = `${request.url}:${Buffer.concat(chunks).includes('G154_BREAK') ? 'break' : '401'}`;
    counts.set(mode, (counts.get(mode) ?? 0) + 1);
    if (request.headers.authorization !== `Bearer ${token}`) return response.writeHead(403).end();
    if (mode.endsWith(':break')) return response.writeHead(200, {'Content-Type': 'text/event-stream'}).end('data: {"choices":[]}\n\n');
    response.writeHead(401, {'Content-Type': 'application/json'}).end(JSON.stringify({error: {message: token}}));
  });
  gateway.listen(0, '127.0.0.1');
  await once(gateway, 'listening');
  const config = JSON.parse(readFileSync(join(root, 'configs/teamharness.example.json')));
  config.agent_presets = {A: 'proposed'};
  Object.assign(config.profiles.proposed, {network: true, workspace: work, retries: 0, timeout_ms: 3500,
    credential_ref: 'env:G154_SYNTHETIC_KEY', base_url: `https://127.0.0.1:${gateway.address().port}/node`});
  const application = (store, file) => new ConversationApplication(store, config.profiles.proposed,
    {profiles: config.profiles, presets: config.agent_presets, databasePath: file, participants: ['A']});
  const nodeFile = join(work, 'node.sqlite');
  const rustFile = join(work, 'rust.sqlite');
  oracleStore = new Store(nodeFile);
  oracle = application(oracleStore, nodeFile);
  const seed = new Store(rustFile);
  application(seed, rustFile).closeConversations();
  seed.close();
  config.profiles.proposed.base_url = config.profiles.proposed.base_url.replace(/\/node$/, '/rust');
  const configFile = join(work, 'config.json');
  writeFileSync(configFile, JSON.stringify(config));
  const web = join(work, 'web');
  mkdirSync(web);
  writeFileSync(join(web, 'index.html'), '<title>isolated</title>');
  const socket = reserve().listen(0, '127.0.0.1');
  await once(socket, 'listening');
  const {port} = socket.address();
  assert.notEqual(port, 8765);
  await new Promise(resolve => socket.close(resolve));
  const binary = name => join(debug, `teamharness-${name}`);
  async function launch() {
    child = spawn(binary('r5-sealed-api'), ['serve-operations', '--approve-write-root', rustFile, configFile, web, String(port),
      binary('team-runtime-host'), binary('sqlite-manual-dispatch'), '--pi-node', realpathSync(process.execPath)],
    {env: {HOME: process.env.HOME, PATH: process.env.PATH, NODE_EXTRA_CA_CERTS: cert, G154_SYNTHETIC_KEY: token,
      TEAMHARNESS_FIXTURE_EXIT_ON_STDIN_EOF: '1'}, stdio: ['pipe', 'pipe', 'inherit']});
    exited = once(child, 'close');
    const lines = createInterface({input: child.stdout});
    const first = await Promise.race([once(lines, 'line', {signal: AbortSignal.timeout(5000)}), exited.then(() => null)]);
    assert.equal(first && JSON.parse(first[0]).address, `127.0.0.1:${port}`);
  }
  async function stop() {
    child.stdin.end();
    const timer = setTimeout(() => child?.kill(), 3000);
    try { assert.equal((await exited)[0], 0); } finally { clearTimeout(timer); child = undefined; }
  }
  const request = async (endpoint, body) => {
    const response = await fetch(`http://127.0.0.1:${port}/api/v2/${endpoint}`, {signal: AbortSignal.timeout(7500),
      ...(body && {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(body)})});
    const raw = await response.text();
    assert(!raw.includes(token));
    return {status: response.status, body: JSON.parse(raw)};
  };
  const project = file => {
    const store = new Store(file);
    try {
      const rows = store.database.prepare('SELECT status,session_id FROM team_dispatch ORDER BY id').all();
      assert.equal(store.database.prepare("SELECT count(*) AS count FROM ledger_message WHERE kind='speech'").get().count, 0);
      return rows.map(row => [row.status, store.get(`session:${row.session_id}`).status]);
    } finally { store.close(); }
  };
  await launch();
  const body = {agent: 'A', prompt: 'synthetic 401'};
  const node = await handle(oracle, {method: 'POST', path: '/api/v2/run', body});
  const rust = await request('run', body);
  const normalize = reply => ({...reply, body: {...reply.body, session: reply.body.session && '<uuid>'}});
  assert.match(node.body.session, /^[\da-f-]{36}$/);
  assert.match(rust.body.session ?? '', /^[\da-f-]{36}$/, JSON.stringify({rust, counts: [...counts], persisted: project(rustFile)}));
  assert.deepEqual(normalize(rust), normalize(node));
  assert.equal(rust.body.status, 'error');
  assert.deepEqual([...counts], [['/node/chat/completions:401', 1], ['/rust/chat/completions:401', 1]]);
  assert.deepEqual(project(nodeFile), [['finished', 'error']]);
  await stop();
  assert.deepEqual(project(rustFile), [['finished', 'error']]);
  await launch();
  assert.deepEqual((await request('state')).body.running, []);
  assert.equal(counts.get('/rust/chat/completions:401'), 1);
  assert.deepEqual(await request('run', {agent: 'A', prompt: 'G154_BREAK'}),
    {status: 400, body: {error: 'runtime_outcome_unknown', message: '无法确认手动运行结果'}});
  assert.deepEqual((await request('state')).body.running, []);
  await stop();
  assert.deepEqual(project(rustFile), [['finished', 'error'], ['needs_check', 'idle']]);
  assert.deepEqual([...counts], [['/node/chat/completions:401', 1], ['/rust/chat/completions:401', 1], ['/rust/chat/completions:break', 1]]);
  console.log('PASS: 401 exact Node receipt, durable error and safe reopen; incomplete SSE remains needs_check');
} finally {
  if (child) { child.kill(); await exited; }
  oracle?.closeConversations();
  oracleStore?.close();
  gateway?.closeAllConnections();
  gateway?.close();
  setDefaultCACertificates(ca);
  rmSync(work, {recursive: true, force: true});
}
