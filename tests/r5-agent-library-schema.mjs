import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import {createInterface} from 'node:readline';
import {DatabaseSync} from 'node:sqlite';
import {fileURLToPath} from 'node:url';

// P4 自足验收：只驱动 Rust 候选二进制 + 原始 SQLite 夹具，不导入现役 Node 应用，
// 也不拿它当 oracle。用法：
//   node tests/r5-agent-library-schema.mjs ABS_API_BIN ABS_HOST_BIN

const root = fs.realpathSync(fileURLToPath(new URL('../', import.meta.url)));
const binaries = process.argv.slice(2);
assert(binaries.length === 2 && binaries.every(file => path.isAbsolute(file)),
  'Usage: node tests/r5-agent-library-schema.mjs ABS_API_BIN ABS_HOST_BIN');

const endpoint = '/api/v2/agent-library';
const projectedEndpoint = `${endpoint}?schema=canonical`;
const work = fs.mkdtempSync(path.join(root, 'tmp/p4-agent-library-'));
const runtime = path.join(work, 'isolated.r5-runtime');
const database = path.join(runtime, 'root.manual-dispatch-fixture.sqlite');
const profileConfig = {
  provider_id: 'fixture', base_url: 'https://example.invalid/v1', api: 'openai-chat-completions',
  model: 'fixture-model', credential_ref: 'env:P4_TEST_KEY', system_prompt: 'fixture system',
  workspace: work, network: false, tools: [],
};
const config = {active: 'fixture', agent_presets: {A: 'fixture'}, profiles: {fixture: profileConfig}};

const model = {
  provider_id: 'fixture', base_url: 'https://example.invalid/v1', api: 'openai-chat-completions',
  credential_ref: 'env:P4_TEST_KEY', network: false, name: 'fixture-model',
};
const canonical = {
  id: 'new-agent', personal_prompt: '你只改指定的文件，先读再写。', model,
  tools: ['view', 'edit'],
};
const sorted = {
  id: 'sort-agent', version: 10, personal_prompt: '',
  model: {...model, name: 'sort-model'},
};

function seed() {
  const db = new DatabaseSync(database);
  try {
    db.exec(`PRAGMA journal_mode=DELETE;
      CREATE TABLE records (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE team_dispatch (id INTEGER PRIMARY KEY, generation INTEGER, agent TEXT,
        claimant_pid INTEGER, status TEXT, context TEXT, session_id TEXT);
      CREATE TABLE ledger_agent_state (team_id TEXT, agent TEXT, state TEXT, updated_at INTEGER,
        chat_cursor INTEGER, inbox_cursor INTEGER);
      CREATE TABLE ledger_agent_wait (team_id TEXT, agent TEXT, kind TEXT, deadline INTEGER);
      CREATE TABLE ledger_roster (team_id TEXT, agent TEXT, active INTEGER);`);
    const put = db.prepare('INSERT INTO records(key,value) VALUES (?,?)');
    put.run('fixture:r5-runtime-writer', 'true');
    put.run('fixture:rust-r4-recovery-team', JSON.stringify('fixture'));
    // 历史库：旧 {profile,prompt} 记录 + 已经到 v9 的同一 Agent。
    put.run('agent-library:legacy:1',
      JSON.stringify({id: 'legacy', version: 1, profile: 'fixture', prompt: '历史个人提示词'}));
    put.run('agent-library:sort-agent:9',
      JSON.stringify({id: 'sort-agent', version: 9, profile: 'fixture', prompt: 'v9 提示词'}));
    put.run('agent-library-counter:sort-agent', '9');
  } finally {
    db.close();
  }
}

async function request(address, method, {body, pathname = endpoint} = {}) {
  const response = await fetch(`http://${address}${pathname}`, {
    method, signal: AbortSignal.timeout(5000), redirect: 'error',
    ...(body === undefined ? {} : {body: JSON.stringify(body), headers: {'content-type': 'application/json'}}),
  });
  return {status: response.status, body: await response.json()};
}

const versionsOf = (payload, id) => payload.versions.filter(record => record.id === id);

async function run(probe) {
  const child = spawn(binaries[0], ['serve-runtime', database, binaries[1], binaries[1]], {
    cwd: root, detached: true, stdio: ['pipe', 'pipe', 'pipe'],
    env: {HOME: process.env.HOME, PATH: process.env.PATH, TEAMHARNESS_FIXTURE_EXIT_ON_STDIN_EOF: '1'},
  });
  child.stdin.on('error', () => {});
  const closed = once(child, 'close');
  const lines = createInterface({input: child.stdout});
  let diagnostics = '';
  child.stderr.on('data', chunk => { diagnostics += chunk; });
  const terminate = () => { try { process.kill(-child.pid, 'SIGKILL'); } catch {} };
  const watchdog = setTimeout(terminate, 20_000);
  try {
    const ready = await Promise.race([once(lines, 'line'), closed.then(() => null)]);
    assert(ready, diagnostics || 'candidate exited before ready');
    const {address} = JSON.parse(ready[0]);
    assert.match(address, /^127\.0\.0\.1:[1-9]\d*$/);
    await probe(address);
  } finally {
    child.stdin.end();
    const deadline = setTimeout(terminate, 3000);
    try { assert.deepEqual(await closed, [0, null], diagnostics); }
    finally { clearTimeout(deadline); clearTimeout(watchdog); lines.close(); }
  }
}

try {
  fs.mkdirSync(path.join(runtime, 'web/out'), {recursive: true});
  fs.writeFileSync(path.join(runtime, 'fixture-config.json'), JSON.stringify(config));
  fs.writeFileSync(path.join(runtime, 'web/out/index.html'), '<!doctype html><title>P4 fixture</title>');
  seed();
  let firstCanonical;
  let firstSorted;
  await run(async address => {
    // ① 新 schema 写入 -> 读回字段完整。
    const created = await request(address, 'POST', {body: canonical});
    assert.equal(created.status, 200, JSON.stringify(created.body));
    firstCanonical = created.body;
    assert.equal(firstCanonical.version, 1);
    assert.equal(firstCanonical.personal_prompt, canonical.personal_prompt);
    assert.deepEqual(firstCanonical.model, model);
    assert.equal(firstCanonical.profile, 'fixture', 'canonical record keeps a base profile for tool policy');
    assert.deepEqual(firstCanonical.tools, canonical.tools);
    assert(Number.isSafeInteger(firstCanonical.created_at) && firstCanonical.created_at > 0);
    const raw = await request(address, 'GET');
    assert.equal(raw.status, 200);
    assert.deepEqual(versionsOf(raw.body, 'new-agent'), [firstCanonical]);
    console.log('① canonical write/read:', JSON.stringify(firstCanonical));

    // ② 旧 {profile,prompt} 记录读回后投影成新形状；旧写入仍可用。
    const legacyWrite = await request(address, 'POST',
      {body: {id: 'old-write', profile: 'fixture', prompt: '旧写入口'}});
    assert.equal(legacyWrite.status, 200);
    assert.deepEqual(legacyWrite.body, {id: 'old-write', version: 1, profile: 'fixture', prompt: '旧写入口'});
    assert.deepEqual(versionsOf((await request(address, 'GET')).body, 'old-write'), [legacyWrite.body]);
    const projected = await request(address, 'GET', {pathname: projectedEndpoint});
    assert.equal(projected.status, 200);
    const [legacy] = versionsOf(projected.body, 'legacy');
    assert.equal(legacy.personal_prompt, '历史个人提示词');
    assert.equal(legacy.profile, 'fixture');
    assert.deepEqual(legacy.model, {provider_id: 'fixture', base_url: 'https://example.invalid/v1',
      api: 'openai-chat-completions', credential_ref: 'env:P4_TEST_KEY', network: false,
      name: 'fixture-model'});
    assert.equal(legacy.created_at, null);
    assert.equal(legacy.prompt, undefined, 'projection drops the raw legacy prompt');
    console.log('② legacy project:', JSON.stringify(legacy));

    // ③ v9 -> v10 按数值版本排序（旧 ORDER BY key 会得到 10,9）。
    const appended = await request(address, 'POST', {body: sorted});
    assert.equal(appended.status, 200, JSON.stringify(appended.body));
    firstSorted = appended.body;
    assert.equal(firstSorted.version, 10);
    assert.equal(firstSorted.personal_prompt, '');
    const ordered = versionsOf((await request(address, 'GET')).body, 'sort-agent')
      .map(record => record.version);
    assert.deepEqual(ordered, [9, 10], 'numeric version order');
    const projectedOrder = versionsOf((await request(address, 'GET', {pathname: projectedEndpoint})).body,
      'sort-agent').map(record => record.version);
    assert.deepEqual(projectedOrder, [9, 10], 'numeric version order on projected read');
    console.log('③ version order (raw/projected):', JSON.stringify(ordered), JSON.stringify(projectedOrder));

    // ④ 同版本重放幂等；同版本不同内容显式冲突。
    const replay = await request(address, 'POST', {body: sorted});
    assert.deepEqual(replay, {status: 200, body: firstSorted}, 'same version + same content replays');
    const conflict = await request(address, 'POST',
      {body: {...sorted, personal_prompt: '同版本不同内容'}});
    assert.equal(conflict.status, 400);
    assert.equal(conflict.body.error, 'agent_library');
    assert.match(conflict.body.message, /拒绝覆盖/);
    const counters = versionsOf((await request(address, 'GET')).body, 'sort-agent').map(record => record.version);
    assert.deepEqual(counters, [9, 10], 'conflict/replay must not append');
    console.log('④ replay/conflict:', replay.body.version, '|', conflict.body.error, conflict.body.message);

    // ⑤ 未知字段按名字显式拒绝。
    const unknown = await request(address, 'POST', {body: {...canonical, id: 'unknown-agent', extra: true}});
    assert.equal(unknown.status, 400);
    assert.equal(unknown.body.error, 'agent_library');
    assert.match(unknown.body.message, /未知字段: extra/);
    const nested = await request(address, 'POST',
      {body: {...canonical, id: 'unknown-model', model: {...model, token: 'plain'}}});
    assert.equal(nested.status, 400);
    assert.match(nested.body.message, /model 未知字段: token/);
    console.log('⑤ unknown fields:', unknown.body.message, '|', nested.body.message);

    // ⑥ credential_ref 明文被拒、env: 引用通过（① 已写入 env 记录）。
    const plaintext = await request(address, 'POST',
      {body: {...canonical, id: 'plaintext-agent', model: {...model, credential_ref: 'sk-live-plaintext'}}});
    assert.equal(plaintext.status, 400);
    assert.equal(plaintext.body.error, 'credential');
    assert.match(plaintext.body.message, /env:/);
    assert.deepEqual(versionsOf((await request(address, 'GET')).body, 'plaintext-agent'), []);
    const envAccepted = await request(address, 'POST', {body: {...canonical, id: 'env-agent'}});
    assert.equal(envAccepted.status, 200);
    console.log('⑥ credential:', plaintext.body.error, plaintext.body.message,
      '| env: ->', envAccepted.status, envAccepted.body.model.credential_ref);

    console.log('P4 agent-library schema: canonical write/read, legacy projection, numeric order, replay/conflict, unknown-field and credential rejection passed');
  });
  // 关闭后按原始 SQLite 文件复核落盘形状（仍不经过 Node 应用）。
  const db = new DatabaseSync(database, {readOnly: true});
  try {
    const read = key => JSON.parse(db.prepare('SELECT value FROM records WHERE key=?').get(key).value);
    assert.deepEqual(read('agent-library:new-agent:1'), firstCanonical);
    assert.deepEqual(read('agent-library:sort-agent:10'), firstSorted);
    assert.equal(read('agent-library-counter:sort-agent'), 10);
    assert.equal(db.prepare("SELECT count(*) AS count FROM records WHERE key LIKE 'agent-library:plaintext-agent:%'").get().count, 0);
  } finally {
    db.close();
  }
} finally {
  fs.rmSync(work, {recursive: true, force: true});
}
