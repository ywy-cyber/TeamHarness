// P8 回归：`/api/v2/state` 的 messages 不得丢掉 direct/reply（前端「点对点」面板的数据源），
// 且私信正文不得泄漏进共享检索 / 非收件人视野。
//
// 前提（刻意不动的既有规则，改动本文件之外的东西会触发本回归失败）：
// - Node `ledger.appendMessage` 对 direct/reply 只把 `message_id/source/targets` 写进 stream，
//   `index_text` 不含正文 → 共享 FTS 检索读不到私信正文；
// - Node `ledger.inbox(agent)` 只返回 `targets` 命中该 agent 的 direct/reply；
// - Rust 侧对应规则在 `team-runtime-host/src/direct_tools.rs` / `chat_tools.rs`，本回归不碰。
// 本文件断言的是：Rust 的 Web 读投影与 Node 同口径返回全量消息（含 direct/reply/handoff），
// 同时上述两条可见性规则仍然成立。
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {Ledger} from '../src/infrastructure/ledger.mjs';
import {Store} from '../src/infrastructure/store.mjs';

const root = fs.realpathSync(fileURLToPath(new URL('../', import.meta.url)));
const tmp = path.join(root, 'tmp');
assert.equal(fs.realpathSync(tmp), tmp);
assert.equal(process.argv.length, 2);
const work = fs.mkdtempSync(path.join(tmp, 'r5-state-visibility-'));
const target = process.env.CARGO_TARGET_DIR || path.join(tmp, 'r5-state-target');
const readJson = file => JSON.parse(fs.readFileSync(file, 'utf8'));
const {setup} = readJson(path.join(root, 'tests/r5-contract/requests.json'));
const env = {HOME: process.env.HOME, PATH: process.env.PATH, NODE_NO_WARNINGS: '1',
  TEAMHARNESS_COMMAND_PARSER: 'js'};

function invoke(command, args) {
  const result = spawnSync(command, args, {cwd: root, env, encoding: 'utf8', timeout: 60_000});
  assert.ifError(result.error);
  return result;
}

const config = structuredClone(setup.config);
config.profiles[config.active].workspace = work;
const configFile = path.join(work, 'config.json');
fs.writeFileSync(configFile, JSON.stringify(config), {mode: 0o600});
const database = path.join(work, 'node.sqlite');

const PRIVATE_A = 'PRIVATE-ONLY-FOR-A-7f3a';
const PRIVATE_B = 'PRIVATE-ONLY-FOR-B-9c1d';
const PRIVATE_C = 'PRIVATE-ONLY-FOR-C-5e2f';

// 1. 造一份含全部相关类型的单库夹具（Node 自有 API 写，保证是 Node 口径的合法数据）。
let directForA;
let replyForB;
{
  const store = new Store(database);
  const ledger = new Ledger(store, {participants: ['A', 'B', 'C']});
  try {
    ledger.appendMessage({kind: 'user', source: 'user', targets: ['A'], text: '共享问候'});
    directForA = ledger.appendMessage({kind: 'direct', source: 'B', targets: ['A'], text: PRIVATE_A});
    replyForB = ledger.appendMessage({kind: 'reply', source: 'A', targets: ['B'],
      text: PRIVATE_B, replyTo: directForA.id});
    ledger.appendMessage({kind: 'direct', source: 'A', targets: ['C'], text: PRIVATE_C});
    ledger.appendMessage({kind: 'handoff', source: 'A', targets: ['user'], text: '交还控制权'});
    ledger.appendMessage({kind: 'speech', source: 'A', targets: ['user'], text: '公开答复'});
    store.put('fixture:r5-sealed', true);
  } finally {
    store.close();
  }
}

// 2. Node 侧 /api/v2/state 作为 oracle（与 Rust 读同一份库）。
function nodeState() {
  const result = invoke(process.execPath, ['src/interfaces/cli/main.mjs', 'api', '--file', configFile,
    '--db', database, '--method', 'GET', '--path', '/api/v2/state', '--body', '{}']);
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}
const oracle = nodeState();

// 3. 封为只读夹具：Node 关闭后无侧文件，fixture 标记存在，库只读。
for (const suffix of ['-wal', '-shm', '-journal']) assert(!fs.existsSync(database + suffix), suffix);
const seal = path.join(work, 'state.r5-sealed');
fs.mkdirSync(seal);
fs.copyFileSync(configFile, path.join(seal, 'fixture-config.json'));
fs.copyFileSync(database, path.join(seal, 'catalog.sqlite'), fs.constants.COPYFILE_EXCL);
fs.chmodSync(path.join(seal, 'catalog.sqlite'), 0o400);

// 4. 构建并跑 Rust 候选的同一个路由。
const build = invoke(process.env.CARGO || 'cargo', ['build', '--offline', '--locked',
  '--manifest-path', 'src/prototypes/r5-sealed-api/Cargo.toml', '--target-dir', target]);
assert.equal(build.status, 0, build.stderr);
const binary = path.join(target, 'debug/teamharness-r5-sealed-api');
const observed = invoke(binary, ['api', seal, 'GET', '/api/v2/state']);
assert.equal(observed.status, 0, observed.stderr);
const rust = JSON.parse(observed.stdout);

// 5a. 与 Node 逐字段一致：条数、类型集合、每条消息的字段与取值（含 targets/points 数组）。
assert.deepEqual(rust.messages, oracle.messages, 'state.messages must match Node one-for-one');
const kinds = new Set(rust.messages.map(message => message.kind));
for (const kind of ['direct', 'reply', 'handoff', 'user', 'speech']) {
  assert(kinds.has(kind), `state.messages 丢了 ${kind}`);
}
assert.equal(rust.messages.length, 6);
const byId = new Map(rust.messages.map(message => [message.id, message]));
assert.deepEqual(byId.get(directForA.id).targets, ['A'], 'direct 收件人边界必须原样保留');
assert.deepEqual(byId.get(replyForB.id).targets, ['B'], 'reply 收件人边界必须原样保留');
assert.equal(byId.get(directForA.id).body, PRIVATE_A);
assert.equal(byId.get(replyForB.id).body, PRIVATE_B);
assert.equal(byId.get(replyForB.id).reply_to, directForA.id);
const fields = ['body', 'created_at', 'event_id', 'external_id', 'id', 'kind', 'points', 'reply_to',
  'seq', 'source', 'targets', 'task_id', 'team_id'];
for (const message of rust.messages) assert.deepEqual(Object.keys(message).sort(), fields);

// 5b. 私信正文不得进入共享检索：`ledger_search`（Rust `POST /view` 的数据源）与
//     `stream.index_text/payload` 都不能出现只对某个收件人可见的正文。
{
  const store = new Store(database);
  try {
    const indexed = store.database.prepare('SELECT index_text FROM ledger_search').all()
      .map(row => row.index_text).join('\n');
    const streams = store.database.prepare('SELECT summary, index_text, payload FROM stream').all();
    const streamText = streams.map(row => `${row.summary}\n${row.index_text}\n${row.payload}`).join('\n');
    for (const secret of [PRIVATE_A, PRIVATE_B, PRIVATE_C]) {
      assert(!indexed.includes(secret), `私信正文进入了共享 FTS 检索: ${secret}`);
      assert(!streamText.includes(secret), `私信正文进入了共享 stream: ${secret}`);
    }
    const directStream = store.database.prepare("SELECT 1 FROM stream WHERE kind='direct_exchange'").all();
    assert.equal(directStream.length, 3, 'direct/reply 应各自写入 direct_exchange 流');
    // 收件人边界：非收件人的 inbox 看不到该条私信；收件人能看到。
    const ledger = new Ledger(store, {participants: ['A', 'B', 'C']});
    const inboxA = ledger.inbox('A').map(message => message.id);
    const inboxB = ledger.inbox('B').map(message => message.id);
    const inboxC = ledger.inbox('C').map(message => message.id);
    assert(inboxA.includes(directForA.id), 'A 应收到 B 的私信');
    assert(!inboxC.includes(directForA.id), 'C 不应收到 B 发给 A 的私信');
    assert(inboxB.includes(replyForB.id), 'B 应收到 A 的回复');
    assert(!inboxA.includes(replyForB.id), 'A 不应收到 A 发给 B 的回复');
    assert(inboxC.length === 1 && inboxA.length === 1 && inboxB.length === 1, '每个 Agent 只看到发给自己的那条');
  } finally {
    store.close();
  }
}

console.log(`1/1 /api/v2/state keeps direct/reply/handoff (${rust.messages.length} messages) ` +
  `and private bodies stay out of shared search; fixtures ${work}`);
