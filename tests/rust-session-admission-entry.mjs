import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {ConversationApplication} from '../src/application/conversations.mjs';
import {Store} from '../src/infrastructure/store.mjs';
import {server} from '../src/interfaces/http/server.mjs';
import {withSessionAdmission} from '../src/prototypes/session-admission-entry/index.mjs';
import {settingsFor} from './accept.mjs';

const root = fs.realpathSync(fileURLToPath(new URL('../', import.meta.url)));
const tmp = path.join(root, 'tmp');
assert.equal(fs.realpathSync(tmp), tmp);
const directory = fs.mkdtempSync(path.join(tmp, 'session-admission-entry-'));
const databasePath = path.join(directory, 'fixture.sqlite');
const store = new Store(databasePath);
const app = new ConversationApplication(store, settingsFor(directory), {databasePath,
  transport: () => assert.fail('model execution is forbidden')});
const legacy = '/api/v2/chat';
const canonical = '/api/v2/conversations/default/chat';
const host = '127.0.0.1:8765';
const service = app.teamService;
const execute = service.command.bind(service);
let pendingBarrier;
service.command = async (text, options) => {
  const barrier = pendingBarrier;
  if (barrier?.text === text) {
    barrier.entered.resolve();
    await barrier.release.promise;
  }
  return execute(text, options);
};

const admissionSeen = new Map();
const candidate = withSessionAdmission(app, {maxPerSession: 2});
const listener = server({
  dispatch(method, url, body) {
    const result = candidate.dispatch(method, url, body);
    admissionSeen.get(body.text)?.resolve();
    return result;
  },
}, root).listeners('request')[0];

async function receive(method, url, body = {}) {
  let status;
  let result;
  await listener({method, url, headers: {host},
    async *[Symbol.asyncIterator]() { yield Buffer.from(JSON.stringify(body)); },
  }, {
    writeHead(code) { status = code; },
    end(payload) { result = JSON.parse(payload); },
  });
  return {status, body: result};
}
const post = (url, text, fields = {}) => receive('POST', url, {text, run: false, ...fields});
const stream = ledger => ledger.recentStream();
function hold(text) {
  pendingBarrier = {text, entered: Promise.withResolvers(), release: Promise.withResolvers()};
  return pendingBarrier;
}
function expectAdmission(text) {
  const signal = Promise.withResolvers();
  admissionSeen.set(text, signal);
  return signal.promise;
}

const watchdog = setTimeout(() => { throw new Error('admission test timed out'); }, 10_000);
try {
  const created = await receive('POST', '/api/v2/conversations', {title: '隔离会话', agents: ['A']});
  assert.equal(created.status, 200);
  const saved = created.body;
  const other = `/api/v2/conversations/${saved.id}/chat`;
  const before = stream(app.ledger);
  const add = hold('/add_agent @D');
  const adding = post(legacy, add.text);
  await add.entered.promise;
  const queued = expectAdmission('Use new member');
  const chatting = post(`${canonical}?trace=1`, 'Use new member', {targets: ['D']});
  await queued;
  assert.deepEqual(stream(app.ledger), before);
  assert(!service.roster().includes('D'));
  const independent = await post(other, 'Independent chat');
  assert.equal(independent.status, 200);
  assert.deepEqual(stream(app.openConversation(saved).ledger).map(row => row.ref_id), [independent.body.message.id]);
  assert.deepEqual(stream(app.ledger), before);
  const full = await post(legacy, 'Queue overflow');
  assert.equal(full.status, 400);
  assert.equal(full.body.error, 'chat_capacity');
  add.release.resolve();
  const [added, chat] = await Promise.all([adding, chatting]);
  assert.equal(added.status, 200);
  assert.equal(chat.status, 200);
  assert.deepEqual(chat.body.message.targets, ['A', 'B', 'C', 'D']);
  const refs = stream(app.ledger).map(row => row.ref_id);
  assert(refs.includes(added.body.message.id));
  assert(refs.indexOf(added.body.message.id) < refs.indexOf(chat.body.message.id));
  console.log('1–2: default aliases share ordering and capacity; saved UUID commits during barrier');

  const remove = hold('/remove_agent @D');
  const removing = post(canonical, remove.text);
  await remove.entered.promise;
  const staleQueued = expectAdmission('Use removed member');
  const staleChat = post(legacy, 'Use removed member', {targets: ['D']});
  await staleQueued;
  assert(service.roster().includes('D'));
  remove.release.resolve();
  assert.equal((await removing).status, 200);
  const rejected = await staleChat;
  assert.equal(rejected.status, 400);
  assert.equal(rejected.body.error, 'targets');
  assert(!service.roster().includes('D'));
  assert.equal((await post(legacy, 'Healthy after rejected follower')).status, 200);
  console.log('3: reverse alias order applies roster removal before follower validation');

  const bad = hold('/stop invalid');
  const failing = post(legacy, bad.text);
  await bad.entered.promise;
  const recoveryQueued = expectAdmission('After failed command');
  const recovering = post(canonical, 'After failed command');
  await recoveryQueued;
  bad.release.resolve();
  assert.equal((await failing).body.error, 'command');
  assert.equal((await recovering).status, 200);
  const invalid = await post('/api/v2/conversations/%64efault/chat', 'Invalid alias');
  assert.equal(invalid.status, 404);
  assert.equal(invalid.body.error, 'not_found');
  console.log('4: parser rejection releases lane and encoded default remains invalid');
} finally {
  clearTimeout(watchdog);
  pendingBarrier?.release.resolve();
  app.closeConversations();
  store.close();
}

const reopened = new Store(databasePath);
try {
  const messages = reopened.database.prepare('SELECT body FROM ledger_message ORDER BY seq').all().map(row => row.body);
  assert(messages.includes('Use new member'));
  assert(messages.includes('After failed command'));
  for (const missing of ['Queue overflow', 'Use removed member', 'Independent chat', 'Invalid alias']) {
    assert(!messages.includes(missing), missing);
  }
} finally {
  reopened.close();
}
console.log(`4/4 formal HTTP listener scenarios; no socket opened; ${directory}`);
