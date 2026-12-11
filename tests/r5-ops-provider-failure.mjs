import assert from 'node:assert/strict';
import {spawn, spawnSync} from 'node:child_process';
import {once} from 'node:events';
import {mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync} from 'node:fs';
import {createServer} from 'node:https';
import {createServer as listener} from 'node:net';
import {join} from 'node:path';
import {createInterface} from 'node:readline';
import {getCACertificates, setDefaultCACertificates} from 'node:tls';
import {ConversationApplication} from '../src/application/conversations.mjs';
import {server as nodeServer} from '../src/interfaces/http/server.mjs';
import {Store} from '../src/infrastructure/store.mjs';

const [debug] = process.argv.slice(2);
assert(debug?.startsWith('/'));
const root = realpathSync(new URL('../', import.meta.url));
const work = mkdtempSync(join(root, 'tmp/g152-provider-'));
const cert = join(work, 'server.pem');
const key = join(work, 'server.key');
const credential = 'G152_SYNTHETIC_ONLY';
const ca = getCACertificates('default');
const priorCredential = process.env.G152_FIXTURE_KEY;
const hits = [];
let gateway, application, nodeDb, http, service, exited;

async function port() {
  const socket = listener();
  socket.listen(0, '127.0.0.1');
  await once(socket, 'listening');
  const number = socket.address().port;
  await new Promise(resolve => socket.close(resolve));
  assert.notEqual(number, 8765);
  return number;
}

function projection(filename) {
  const store = new Store(filename);
  try {
    const dispatches = store.database.prepare('SELECT agent,status,session_id FROM team_dispatch ORDER BY id').all();
    return {dispatches: dispatches.map(({agent, status, session_id}) => {
      const session = session_id && store.get(`session:${session_id}`);
      return {agent, status, sessionStatus: session?.status ?? null};
    }), speech: store.database.prepare("SELECT count(*) AS count FROM ledger_message WHERE kind='speech'").get().count};
  } finally { store.close(); }
}

try {
  const tls = spawnSync('openssl', ['req', '-x509', '-nodes', '-newkey', 'rsa:2048', '-days', '1',
    '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1', '-keyout', key, '-out', cert],
  {encoding: 'utf8', timeout: 10000});
  assert.equal(tls.status, 0, tls.stderr);
  setDefaultCACertificates([...ca, readFileSync(cert, 'utf8')]);
  process.env.G152_FIXTURE_KEY = credential;
  gateway = createServer({key: readFileSync(key), cert: readFileSync(cert)}, async (request, response) => {
    if (request.headers.authorization === `Bearer ${credential}`) hits.push(request.url);
    for await (const chunk of request) void chunk;
    response.writeHead(401, {'Content-Type': 'application/json'});
    response.end(JSON.stringify({error: {message: `synthetic rejection ${credential}`}}));
  });
  gateway.listen(0, '127.0.0.1');
  await once(gateway, 'listening');
  const source = JSON.parse(readFileSync(join(root, 'configs/teamharness.example.json')));
  source.agent_presets = {A: 'proposed'};
  Object.assign(source.profiles.proposed, {network: true, workspace: work, retries: 0, timeout_ms: 3500,
    base_url: `https://127.0.0.1:${gateway.address().port}/node`, credential_ref: 'env:G152_FIXTURE_KEY'});
  const nodeFile = join(work, 'node.sqlite');
  const rustFile = join(work, 'rust.sqlite');
  const config = join(work, 'operator.json');
  const web = join(work, 'web');
  mkdirSync(web);
  writeFileSync(join(web, 'index.html'), '<title>isolated</title>');
  const open = (store, filename) => new ConversationApplication(store, source.profiles.proposed, {databasePath: filename,
    profiles: source.profiles, presets: source.agent_presets, defaultProfile: source.active, participants: ['A']});
  nodeDb = new Store(nodeFile);
  application = open(nodeDb, nodeFile);
  const seed = new Store(rustFile);
  open(seed, rustFile).closeConversations();
  seed.close();
  source.profiles.proposed.base_url = source.profiles.proposed.base_url.replace(/\/node$/, '/rust');
  writeFileSync(config, JSON.stringify(source));
  const nodePort = await port();
  const rustPort = await port();
  http = nodeServer(application, work, nodePort);
  http.listen(nodePort, '127.0.0.1');
  await once(http, 'listening');
  const binary = name => join(debug, `teamharness-${name}`);
  const launch = async () => {
    service = spawn(binary('r5-sealed-api'), ['serve-operations', '--approve-write-root', rustFile, config, web,
      String(rustPort), binary('team-runtime-host'), binary('sqlite-manual-dispatch'), '--pi-node', realpathSync(process.execPath)],
    {env: {HOME: process.env.HOME, PATH: process.env.PATH, NODE_EXTRA_CA_CERTS: cert,
      TEAMHARNESS_FIXTURE_EXIT_ON_STDIN_EOF: '1', G152_FIXTURE_KEY: credential}, stdio: ['pipe', 'pipe', 'inherit']});
    exited = once(service, 'close');
    const ready = await Promise.race([once(createInterface({input: service.stdout}), 'line', {signal: AbortSignal.timeout(5000)}), exited.then(() => null)]);
    if (!ready) return false;
    assert.equal(JSON.parse(ready[0]).address, `127.0.0.1:${rustPort}`);
    return true;
  };
  const close = async () => {
    service.stdin.end();
    const timer = setTimeout(() => service?.kill(), 3000);
    try { assert.equal((await exited)[0], 0); } finally { clearTimeout(timer); service = undefined; }
  };
  const request = async (number, endpoint, body) => {
    const reply = await fetch(`http://127.0.0.1:${number}/api/v2/${endpoint}`, {signal: AbortSignal.timeout(7500),
      ...(body && {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(body)})});
    const raw = await reply.text();
    assert(!raw.includes(credential));
    return {status: reply.status, body: JSON.parse(raw)};
  };
  assert(await launch());
  assert.deepEqual(hits, []);
  const input = {agent: 'A', prompt: 'G152 authorization failure fixture'};
  const node = await request(nodePort, 'run', input);
  const rust = await request(rustPort, 'run', input);
  const states = await Promise.all([nodePort, rustPort].map(number => request(number, 'state')));
  const persisted = [nodeFile, rustFile].map(projection);
  console.log(JSON.stringify({node, rust, hits, persisted, running: states.map(({body}) => body.running)}));
  assert.deepEqual(hits, ['/node/chat/completions', '/rust/chat/completions']);
  assert.equal(node.status, 200);
  assert.equal(node.body.status, 'error');
  assert.match(node.body.error, /^http_401:/);
  assert.deepEqual(rust, {status: 400, body: {error: 'runtime_outcome_unknown', message: '无法确认手动运行结果'}});
  assert.deepEqual(persisted, [
    {dispatches: [{agent: 'A', status: 'finished', sessionStatus: 'error'}], speech: 0},
    {dispatches: [{agent: 'A', status: 'needs_check', sessionStatus: 'idle'}], speech: 0},
  ]);
  for (const {body} of states) assert.deepEqual(body.running, []);
  for (const snapshot of persisted) {
    assert.equal(snapshot.speech, 0);
    assert(snapshot.dispatches.every(row => !['pending', 'claimed'].includes(row.status)));
  }
  await close();
  assert.equal(await launch(), false, 'frozen candidate currently refuses to reopen this outcome');
  assert.notEqual((await exited)[0], 0);
  service = undefined;
  assert.deepEqual(hits, ['/node/chat/completions', '/rust/chat/completions']);
  assert.deepEqual(projection(rustFile), persisted[1]);
} finally {
  if (service) { service.kill(); await exited; }
  http?.closeAllConnections();
  http?.close();
  application?.closeConversations();
  nodeDb?.close();
  gateway?.closeAllConnections();
  gateway?.close();
  setDefaultCACertificates(ca);
  if (priorCredential === undefined) delete process.env.G152_FIXTURE_KEY;
  else process.env.G152_FIXTURE_KEY = priorCredential;
  rmSync(work, {recursive: true, force: true});
}
