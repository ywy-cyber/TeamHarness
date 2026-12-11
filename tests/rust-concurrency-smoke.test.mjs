// Rust 候选并发多会话 + 长跑冒烟（对应 docs/rust-cutover-evidence.md「尚未验证」第 4 条）
//
// 覆盖：
//   A. 两个会话同时各发一条 chat（每会话 2 个 Agent），假 provider 用 50ms / 300ms 不同延迟制造交错；
//   B. 单会话 10 轮连续 chat，检查 run 终态、agent_state 收尾、wait/pendingTools、runtime_trace；
//   C. 一次 stop 打断并发中的会话，检查旧派发被废弃、另一会话不受影响；
//   D. 另一连接短暂 `BEGIN IMMEDIATE` 持写锁，验证忙锁等待与错误归因（不落 tool_permission）。
//
// 边界：只在 127.0.0.1 随机高位端口起隔离宿主；库、工作区、config 全在 tmp/cc-smoke 下；
// 假 provider 只监听回环并自签证书；不碰 8765 / 59431，不读正式库/凭据，不联网，不 git。
// 二进制默认取 tmp/cutover-package/bin/（按 manifest 校验 sha256），
// 也可用 CC_SMOKE_BUILD=/abs/debug/dir 指定自建 target 的 debug 目录。
//
// 运行：
//   node --test tests/rust-concurrency-smoke.test.mjs
//     期望：Rust `create_session` 新建会话库即为 WAL（与 Node `Store` 基线一致），
//     并发语义 + 瞬时忙锁断言应全部通过；测试自身不再预切 journal_mode。
//   CC_SMOKE_JOURNAL=default CC_SMOKE_EVIDENCE_TAG=default-journal node --test tests/rust-concurrency-smoke.test.mjs
//     历史对照入口：`CC_SMOKE_JOURNAL` 已不再改变行为（这两个取值都不预切 WAL），
//     仍可原样运行并生成 default-journal 证据，预期 PASS。
//   CC_SMOKE_KEEP=1 保留工作目录（默认跑完即删，证据库已单独复制）；
//   CC_SMOKE_WORKER_HOOK=<mjs> 可注入 worker 诊断 hook。
// 证据：tmp/cc-smoke/evidence/summary[-tag].json/md、db[-tag]/*.sqlite（默认跑完即删工作目录）
import assert from 'node:assert/strict';
import {spawn, spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {once} from 'node:events';
import fs from 'node:fs';
import {createServer} from 'node:https';
import {createServer as createNetServer} from 'node:net';
import path from 'node:path';
import {createInterface} from 'node:readline';
import {DatabaseSync} from 'node:sqlite';
import {setTimeout as sleep} from 'node:timers/promises';
import test from 'node:test';
import {fileURLToPath} from 'node:url';
import {ConversationApplication} from '../src/application/conversations.mjs';
import {config} from '../src/infrastructure/config.mjs';
import {Store} from '../src/infrastructure/store.mjs';

const project = fs.realpathSync(fileURLToPath(new URL('../', import.meta.url)));
const smokeRoot = path.join(project, 'tmp/cc-smoke');
const evidenceRoot = path.join(smokeRoot, 'evidence');
const evidenceTag = process.env.CC_SMOKE_EVIDENCE_TAG ?? '';
const tagSuffix = evidenceTag ? `-${evidenceTag}` : '';
// `CC_SMOKE_JOURNAL` 仅保留旧命令的可运行性：无论取值如何，测试都不再预切 journal_mode。
const journalMode = 'WAL (Rust create_session 新建即 WAL，测试不预切)';
const KEY = 'cc-smoke-synthetic-key';
const AGENTS = ['A', 'B'];
const CRATES = ['r5-sealed-api', 'team-runtime-host', 'sqlite-manual-dispatch'];
const sha256 = file => createHash('sha256').update(fs.readFileSync(file)).digest('hex');

// ── 二进制：优先冻结包，按 manifest 核 sha256；显式 CC_SMOKE_BUILD 或包缺失时走自建 ──
function resolveBinaries() {
  const requested = process.env.CC_SMOKE_BUILD;
  if (requested) {
    const directory = path.resolve(requested);
    for (const crate of CRATES) {
      assert(fs.existsSync(path.join(directory, `teamharness-${crate}`)),
        `CC_SMOKE_BUILD 下缺少 teamharness-${crate}`);
    }
    return {source: `CC_SMOKE_BUILD=${directory}`, files: Object.fromEntries(CRATES.map(crate =>
      [crate, path.join(directory, `teamharness-${crate}`)]))};
  }
  const packageDirectory = path.join(project, 'tmp/cutover-package');
  const bin = path.join(packageDirectory, 'bin');
  if (CRATES.every(crate => fs.existsSync(path.join(bin, `teamharness-${crate}`)))) {
    const manifest = JSON.parse(fs.readFileSync(path.join(packageDirectory, 'manifest.json'), 'utf8'));
    for (const entry of manifest.binaries) {
      assert.equal(sha256(path.join(packageDirectory, entry.path)), entry.sha256,
        `冻结包二进制摘要不符: ${entry.name}`);
    }
    return {source: 'tmp/cutover-package/bin', manifest: manifest.generated_at_local,
      files: Object.fromEntries(CRATES.map(crate => [crate, path.join(bin, `teamharness-${crate}`)]))};
  }
  const target = path.join(smokeRoot, 'target');
  const cargo = process.env.CARGO || path.join(process.env.HOME, '.cargo/bin/cargo');
  for (const crate of CRATES) {
    const result = spawnSync(cargo, ['build', '--offline', '--locked', '--target-dir', target,
      '--manifest-path', path.join(project, `src/prototypes/${crate}/Cargo.toml`)],
    {cwd: project, encoding: 'utf8', timeout: 300_000});
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
  }
  return {source: `CARGO_TARGET_DIR=${target}`, files: Object.fromEntries(CRATES.map(crate =>
    [crate, path.join(target, 'debug', `teamharness-${crate}`)]))};
}

async function freePort() {
  const server = createNetServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const {port} = server.address();
  await new Promise(done => server.close(done));
  return port;
}

function checkpoint(file) {
  const db = new DatabaseSync(file);
  try {
    db.exec('PRAGMA busy_timeout=5000');
    try { db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get(); } catch {}
  } finally { db.close(); }
  for (const suffix of ['-wal', '-shm']) fs.rmSync(file + suffix, {force: true});
}

function textOf(message) {
  if (typeof message?.content === 'string') return message.content;
  if (Array.isArray(message?.content)) return message.content.map(part => part?.text ?? '').join('');
  return '';
}

// ── 本地回环假 provider：按会话标记给不同延迟，按 run 内 turn 数决定广播/收尾 ──
// 每个 run 至少两次请求：turn0 broadcast_to_team(audience=user)，turn1 stop_working。
// 并发会话的另一 Agent 可能先发言，宿主会把先到者以 channelConflict 返回，模型需重试广播。
function fakeProvider({keyFile, certFile, delays}) {
  const failures = [];
  const stats = {inFlight: 0, maxInFlight: 0, sessions: {}};
  const server = createServer({key: fs.readFileSync(keyFile), cert: fs.readFileSync(certFile)},
    async (request, response) => {
      let per;
      try {
        assert.equal(request.method, 'POST');
        assert.equal(request.url, '/v1/chat/completions');
        assert.equal(request.headers.authorization, `Bearer ${KEY}`);
        let raw = '';
        for await (const chunk of request) raw += chunk;
        const body = JSON.parse(raw);
        assert.equal(body.stream, true);
        const messages = Array.isArray(body.messages) ? body.messages : [];
        const joined = messages.map(textOf).join('\n');
        const agent = /你是Agent[ \t]*([A-Za-z0-9_-]{1,32})/.exec(joined)?.[1];
        assert(agent, 'provider 请求里找不到 Agent 身份');
        const marker = [...joined.matchAll(/(CCS\d)-R(\d+)/g)].at(-1)?.[0];
        assert(marker, 'provider 请求里找不到会话/轮次标记');
        const session = marker.slice(0, marker.indexOf('-'));
        per = stats.sessions[session] ??= {requests: 0, conflicts: 0, inFlight: 0,
          maxInFlight: 0, tools: null};
        per.requests++;
        per.tools ??= (body.tools ?? []).map(tool => tool.function?.name).filter(Boolean);
        per.inFlight++;
        per.maxInFlight = Math.max(per.maxInFlight, per.inFlight);
        stats.inFlight++;
        stats.maxInFlight = Math.max(stats.maxInFlight, stats.inFlight);
        const calls = messages.filter(message => message.role === 'assistant' &&
          Array.isArray(message.tool_calls) && message.tool_calls.length).length;
        const results = messages.filter(message => message.role === 'tool');
        const conflicted = /channelConflict|channel_conflict/.test(textOf(results.at(-1)));
        if (conflicted) per.conflicts++;
        const delayed = new AbortController();
        response.on('close', () => delayed.abort());
        try { await sleep(delays[session] ?? 0, undefined, {signal: delayed.signal}); }
        catch (error) { if (error.name === 'AbortError') return; throw error; }
        if (response.destroyed || response.writableEnded) return;
        const step = calls === 0 || conflicted
          ? {name: 'broadcast_to_team', args: {text: `${marker}:${agent}`, audience: 'user'}}
          : {name: 'stop_working', args: {action: 'stop', reason: 'cc-smoke synthetic done'}};
        const frame = (delta, finish) => `data: ${JSON.stringify({choices: [
          {index: 0, delta, finish_reason: finish}]})}\n\n`;
        response.writeHead(200, {'Content-Type': 'text/event-stream'});
        response.end(frame({tool_calls: [{index: 0, id: `cc-${calls}`, type: 'function',
          function: {name: step.name, arguments: JSON.stringify(step.args)}}]}, null) +
          frame({}, 'tool_calls') + 'data: [DONE]\n\n');
      } catch (error) {
        if (request.destroyed || response.destroyed) return;
        failures.push(error.stack || String(error));
        if (!response.headersSent) response.destroy();
      } finally {
        if (per) { per.inFlight--; stats.inFlight--; }
      }
    });
  return {server, failures, stats};
}

// ── 库级读取 ──
function sampleDatabase(file) {
  // 采样只读连接不设 busy_timeout：忙就跳过本次采样，绝不用同步等待占住
  // 与假 provider 共用的事件循环（否则 provider 的延迟定时器会被饿到 20s+）。
  const db = new DatabaseSync(file, {readOnly: true});
  try {
    db.exec('PRAGMA busy_timeout=0');
    const rows = db.prepare('SELECT agent,status FROM team_dispatch').all()
      .map(row => ({agent: String(row.agent), status: String(row.status)}));
    const claimedByAgent = {};
    for (const row of rows) if (row.status === 'claimed') {
      claimedByAgent[row.agent] = (claimedByAgent[row.agent] ?? 0) + 1;
    }
    return {
      total: rows.length,
      claimed: rows.filter(row => row.status === 'claimed').length,
      pending: rows.filter(row => row.status === 'pending').length,
      needsCheck: rows.filter(row => row.status === 'needs_check').length,
      open: rows.filter(row => !['finished', 'discarded', 'needs_check'].includes(row.status)).length,
      claimedByAgent,
    };
  } catch (error) {
    if (/locked|busy/i.test(String(error.message))) return null;
    throw error;
  } finally { db.close(); }
}

function countRunStarts(file) {
  const db = new DatabaseSync(file, {readOnly: true});
  try {
    db.exec('PRAGMA busy_timeout=0');
    return Number(db.prepare("SELECT count(*) AS n FROM runtime_trace " +
      "WHERE json_extract(event,'$.kind')='run_started'").get().n);
  } catch { return 0; } finally { db.close(); }
}

// 瞬时忙锁注入：独立连接 `BEGIN IMMEDIATE` 短暂持写锁（WAL 下挡写不挡读），
// 验证宿主写事务的 5s busy_timeout 有界等待；读侧忙锁归因由
// tests/rust-sqlite-busy-classification.test.mjs 在 rollback 库上单独覆盖。
async function injectTransientWriteLock(file, holdMs) {
  const deadline = Date.now() + 10_000;
  for (;;) {
    const db = new DatabaseSync(file);
    try {
      db.exec('PRAGMA busy_timeout=500');
      db.exec('BEGIN IMMEDIATE');
      db.prepare('SELECT count(*) AS n FROM team_dispatch').get();
      const acquiredAt = Date.now();
      await sleep(holdMs);
      db.exec('COMMIT');
      return {acquiredAt, heldMs: Date.now() - acquiredAt};
    } catch (error) {
      if (!/locked|busy/i.test(String(error.message))) throw error;
      if (Date.now() > deadline) throw new Error(`未能注入瞬时写锁: ${error.message}`);
      await sleep(20);
    } finally { db.close(); }
  }
}

function inspectDatabase(file) {
  const db = new DatabaseSync(file, {readOnly: true});
  try {
    db.exec('PRAGMA busy_timeout=5000');
    const all = sql => db.prepare(sql).all();
    const one = sql => db.prepare(sql).get();
    const dispatches = all(`SELECT id,generation,agent,status,claimant_pid,
      json_extract(context,'$.chatSeq') AS chatSeq, json_extract(context,'$.replyMode') AS replyMode
      FROM team_dispatch ORDER BY id`).map(row => ({
      id: Number(row.id), generation: Number(row.generation), agent: String(row.agent),
      status: String(row.status), claimantPid: row.claimant_pid === null ? null : Number(row.claimant_pid),
      chatSeq: row.chatSeq === null ? null : Number(row.chatSeq), replyMode: row.replyMode,
    }));
    const messages = all('SELECT seq,id,kind,source,body,external_id FROM ledger_message ORDER BY seq')
      .map(row => ({seq: Number(row.seq), id: String(row.id), kind: String(row.kind),
        source: String(row.source), body: String(row.body), externalId: row.external_id}));
    const streamKinds = all('SELECT seq,kind FROM stream ORDER BY seq')
      .map(row => ({seq: Number(row.seq), kind: String(row.kind)}));
    const agentState = all('SELECT agent,state,chat_cursor,inbox_cursor FROM ledger_agent_state ORDER BY agent')
      .map(row => ({agent: String(row.agent), state: String(row.state),
        chatCursor: Number(row.chat_cursor), inboxCursor: Number(row.inbox_cursor)}));
    const waits = Number(one('SELECT count(*) AS n FROM ledger_agent_wait').n);
    const latestGeneration = Number(one("SELECT COALESCE(json_extract(value,'$'),0) AS g " +
      "FROM records WHERE key='control:run-generation'")?.g ?? 0);
    const trace = all('SELECT seq,event FROM runtime_trace ORDER BY seq')
      .map(row => ({seq: Number(row.seq), event: JSON.parse(String(row.event))}));
    const systemErrors = all("SELECT payload FROM stream WHERE kind='system'")
      .map(row => String(row.payload));
    const runs = new Map();
    for (const {event} of trace) {
      const run = runs.get(event.run_id) ?? {started: 0, terminal: 0, cancelled: 0,
        failed: 0, toolStarted: 0, toolFinished: 0};
      if (event.kind === 'run_started') run.started++;
      else if (event.kind === 'run_finished') run.terminal++;
      else if (event.kind === 'run_failed') { run.terminal++; run.failed++; }
      else if (event.kind === 'run_cancelled') { run.terminal++; run.cancelled++; }
      else if (event.kind === 'tool_started') run.toolStarted++;
      else if (['tool_finished', 'tool_failed'].includes(event.kind)) run.toolFinished++;
      runs.set(event.run_id, run);
    }
    const activeSessions = Number(one(`SELECT count(*) AS n FROM records
      WHERE substr(key,1,8)='session:'
      AND (coalesce(json_extract(value,'$.status'),'') NOT IN
        ('idle','ended','error','paused','cancelled','interrupted')
        OR coalesce(json_type(value,'$.pendingTools'),'')!='array'
        OR json_array_length(value,'$.pendingTools')>0)`).n);
    return {
      dispatches,
      messages,
      streamKinds,
      agentState,
      waits,
      activeSessions,
      latestGeneration,
      dispatchByStatus: dispatches.reduce((counts, row) => {
        counts[row.status] = (counts[row.status] ?? 0) + 1; return counts;
      }, {}),
      messageKinds: messages.reduce((counts, row) => {
        counts[row.kind] = (counts[row.kind] ?? 0) + 1; return counts;
      }, {}),
      speechByAgent: messages.filter(row => row.kind === 'speech').reduce((counts, row) => {
        counts[row.source] = (counts[row.source] ?? 0) + 1; return counts;
      }, {}),
      claimantPids: [...new Set(dispatches.map(row => row.claimantPid).filter(pid => pid !== null))].sort(),
      chatSeqs: [...new Set(dispatches.map(row => row.chatSeq).filter(seq => seq !== null))].sort(),
      userSeqs: streamKinds.filter(row => row.kind === 'user').map(row => row.seq),
      systemErrors,
      trace: {
        rows: trace.length,
        byKind: trace.reduce((counts, {event}) => {
          counts[event.kind] = (counts[event.kind] ?? 0) + 1; return counts;
        }, {}),
        runs: [...runs.entries()].map(([id, run]) => ({id, ...run})),
      },
    };
  } finally { db.close(); }
}

function speechesFor(messages, dispatchId) {
  return messages.filter(row => row.kind === 'speech' &&
    String(row.externalId ?? '').startsWith(`r4:${dispatchId}:`)).length;
}

// 轮询到「每库派发总数达到预期，且没有 pending/claimed；needs_check 一出现即失败」。
async function waitSettled(files, expected, label, timeoutMs = 30_000) {
  const start = Date.now();
  const settledAt = {};
  const peak = {total: 0, perSession: {}, perAgent: {}};
  for (;;) {
    const snapshots = files.map(({label: name, file}) => ({name, file, snap: sampleDatabase(file)}));
    let open = 0;
    let needs = 0;
    let claimedTotal = 0;
    for (const {name, snap} of snapshots) {
      if (!snap) continue;
      open += snap.open;
      needs += snap.needsCheck;
      claimedTotal += snap.claimed;
      peak.perSession[name] = Math.max(peak.perSession[name] ?? 0, snap.claimed);
      for (const [agent, count] of Object.entries(snap.claimedByAgent)) {
        const key = `${name}:${agent}`;
        peak.perAgent[key] = Math.max(peak.perAgent[key] ?? 0, count);
      }
    }
    peak.total = Math.max(peak.total, claimedTotal);
    if (needs) throw new Error(`${label}: 出现 dispatch needs_check（不应有）`);
    for (const {name, snap} of snapshots) {
      if (snap && settledAt[name] === undefined && snap.total >= expected[name] && snap.open === 0) {
        settledAt[name] = Date.now() - start;
      }
    }
    if (snapshots.every(({name}) => settledAt[name] !== undefined)) {
      return {elapsed: Date.now() - start, settledAt, peak, snapshots};
    }
    if (Date.now() - start > timeoutMs) {
      throw new Error(`${label} 超时: ${JSON.stringify(snapshots.map(({name, snap}) => ({name, snap})))}`);
    }
    await sleep(20);
  }
}

test('Rust 候选：两会话并发、单会话 10 轮、stop 打断并发会话（库级证据）',
  {timeout: 300_000}, async () => {
    const binaries = resolveBinaries();
    fs.mkdirSync(smokeRoot, {recursive: true});
    assert.equal(fs.realpathSync(smokeRoot), smokeRoot, 'tmp/cc-smoke 必须是规范绝对路径');
    assert.equal(path.dirname(smokeRoot), path.join(project, 'tmp'));
    fs.mkdirSync(evidenceRoot, {recursive: true});
    const databaseDir = path.join(evidenceRoot, `db${tagSuffix}`);
    fs.rmSync(databaseDir, {recursive: true, force: true});
    fs.mkdirSync(databaseDir, {recursive: true});
    const work = fs.mkdtempSync(path.join(smokeRoot, 'work-'));
    const workspace = path.join(work, 'workspace');
    const web = path.join(work, 'web');
    fs.mkdirSync(workspace);
    fs.mkdirSync(web);
    fs.writeFileSync(path.join(web, 'index.html'), '<title>cc-smoke</title>');
    const database = path.join(work, 'root.sqlite');
    const configFile = path.join(work, 'config.json');

    const keyFile = path.join(work, 'key.pem');
    const certFile = path.join(work, 'cert.pem');
    const openssl = spawnSync('openssl', ['req', '-x509', '-nodes', '-newkey', 'rsa:2048', '-days', '1',
      '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1',
      '-keyout', keyFile, '-out', certFile], {encoding: 'utf8', timeout: 20_000});
    assert.ifError(openssl.error);
    assert.equal(openssl.status, 0, openssl.stderr);

    const providerPort = await freePort();
    const servicePort = await freePort();
    const profile = config({
      provider_id: 'cc-smoke-fake', base_url: `https://127.0.0.1:${providerPort}/v1`,
      api: 'openai-chat-completions', model: 'cc-smoke-fake', credential_ref: 'env:CC_SMOKE_KEY',
      system_prompt: '并发与长跑冒烟（本地回环假 provider）', workspace,
      timeout_ms: 20_000, max_output: 1024, max_turns: 8, max_context_chars: 60_000,
      retries: 0, network: true, tools: [],
    });
    const settings = {active: 'local', agent_presets: {A: 'local', B: 'local'},
      profiles: {local: profile}};
    fs.writeFileSync(configFile, `${JSON.stringify(settings, null, 2)}\n`);
    // 根库只用 Node 建 schema / 默认 roster；之后所有会话与运行都由 Rust 宿主完成。
    const store = new Store(database);
    try {
      const app = new ConversationApplication(store, profile, {
        databasePath: database, presets: settings.agent_presets, profiles: settings.profiles,
        defaultProfile: 'local', participants: AGENTS,
        transport: () => assert.fail('冒烟禁止 Node 直连 provider'),
      });
      app.closeConversations();
    } finally { store.close(); }

    const delays = {CCS1: 50, CCS2: 300, CCS3: 20, CCS4: 5000, CCS5: 400, CCS6: 800};
    const {server: provider, failures: providerFailures, stats} = fakeProvider(
      {keyFile, certFile, delays});
    provider.listen(providerPort, '127.0.0.1');
    await once(provider, 'listening');

    const checks = [];
    const phases = {};
    let child;
    let lines;
    let exited;
    let stderr = '';
    let passed = false;
    let failure = null;
    const createdSessions = [];
    try {
      child = spawn(binaries.files['r5-sealed-api'],
        ['serve-operations', '--approve-write-root', database, configFile, web, String(servicePort),
          binaries.files['team-runtime-host'], binaries.files['sqlite-manual-dispatch'],
          '--pi-node', fs.realpathSync(process.execPath)],
        {cwd: project, env: {...process.env, CC_SMOKE_KEY: KEY, NODE_EXTRA_CA_CERTS: certFile,
          ...(process.env.CC_SMOKE_WORKER_HOOK ? {NODE_OPTIONS: `--import ${process.env.CC_SMOKE_WORKER_HOOK}`} : {}),
          TEAMHARNESS_FIXTURE_EXIT_ON_STDIN_EOF: '1'}, stdio: ['pipe', 'pipe', 'pipe']});
      child.stderr.on('data', chunk => { stderr += chunk; });
      lines = createInterface({input: child.stdout});
      exited = once(child, 'close');
      const ready = await Promise.race([once(lines, 'line'), exited.then(() => null)]);
      assert(ready, `宿主未就绪: ${stderr}`);
      const address = JSON.parse(ready[0]).address;
      assert.equal(address, `127.0.0.1:${servicePort}`);
      assert.notEqual(address, '127.0.0.1:8765');

      const base = `http://${address}/api/v2`;
      const json = async (url, options, expected = 200) => {
        const response = await fetch(url, {signal: AbortSignal.timeout(30_000), ...options});
        const body = await response.text();
        assert.equal(response.status, expected, `${url} -> ${response.status} ${body}`);
        return body ? JSON.parse(body) : undefined;
      };
      const createSession = async title => {
        const record = await json(`${base}/conversations`, {method: 'POST',
          headers: {'Content-Type': 'application/json'}, body: JSON.stringify({title, agents: AGENTS})});
        assert.deepEqual(record.agents, AGENTS);
        createdSessions.push(record.id);
        // 只断言、不预置：新建会话库的 journal_mode 必须由 Rust `create_session` 自己写成 WAL。
        const file = path.join(`${database}.conversations`, `${record.id}.sqlite`);
        const db = new DatabaseSync(file, {readOnly: true});
        try {
          db.exec('PRAGMA busy_timeout=5000');
          const mode = db.prepare('PRAGMA journal_mode').get().journal_mode;
          assert.equal(mode, 'wal', `Rust 新建会话库 journal_mode=${mode}，应为 wal`);
        } finally { db.close(); }
        return record;
      };
      const chat = (session, text) => json(`${base}/conversations/${session.id}/chat`,
        {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify({text})});
      const state = session => json(`${base}/conversations/${session.id}/state`);
      const fileOf = session => path.join(`${database}.conversations`, `${session.id}.sqlite`);
      const check = (name, fn) => {
        try {
          const detail = fn();
          checks.push({name, ok: true, detail});
          console.log(`PASS ${name}${detail === undefined ? '' : ` :: ${JSON.stringify(detail)}`}`);
        } catch (error) {
          checks.push({name, ok: false, error: error.message});
          throw error;
        }
      };

      // ── A. 两会话并发 ──────────────────────────────────────────────
      const s1 = await createSession('CC-SMOKE-并发左');
      const s2 = await createSession('CC-SMOKE-并发右');
      const s1File = fileOf(s1);
      const s2File = fileOf(s2);
      const concurrentStart = Date.now();
      const [receipt1, receipt2] = await Promise.all([
        chat(s1, 'CCS1-R1 请回复并发左侧会话'),
        chat(s2, 'CCS2-R1 请回复并发右侧会话'),
      ]);
      assert.equal(receipt1.message.body, 'CCS1-R1 请回复并发左侧会话');
      assert.equal(receipt2.message.body, 'CCS2-R1 请回复并发右侧会话');
      const settledConcurrent = await waitSettled(
        [{label: 'S1', file: s1File}, {label: 'S2', file: s2File}], {S1: 2, S2: 2}, '并发会话');
      const concurrentElapsed = Date.now() - concurrentStart;
      const conc = {S1: inspectDatabase(s1File), S2: inspectDatabase(s2File)};
      phases.concurrency = {
        sessions: {S1: s1.id, S2: s2.id},
        elapsedMs: concurrentElapsed,
        settledMs: settledConcurrent.settledAt,
        peakClaimed: settledConcurrent.peak,
        provider: stats.sessions,
        databases: conc,
      };

      for (const [label, session, inspected, other] of [
        ['S1', s1, conc.S1, 'CCS2'], ['S2', s2, conc.S2, 'CCS1']]) {
        const own = label === 'S1' ? 'CCS1' : 'CCS2';
        check(`${label} 两个派发都 finished`, () => {
          assert.deepEqual(inspected.dispatchByStatus, {finished: 2});
          assert.equal(inspected.dispatches.length, 2);
          return {byStatus: inspected.dispatchByStatus, total: inspected.dispatches.length};
        });
        check(`${label} 同 chatSeq 一 Agent 一派发`, () => {
          const chats = [...new Set(inspected.dispatches.map(row => row.chatSeq))];
          assert.equal(chats.length, 1);
          assert.deepEqual(inspected.dispatches.map(row => row.agent).sort(), AGENTS);
          assert(inspected.dispatches.every(row => row.chatSeq === chats[0]));
          assert.equal(chats[0], inspected.userSeqs[0]);
          return {chatSeq: chats[0], userSeqs: inspected.userSeqs};
        });
        check(`${label} 每个派发恰好一条 speech（无重复回复）`, () => {
          const per = inspected.dispatches.map(row => ({dispatch: row.id,
            agent: row.agent, speeches: speechesFor(inspected.messages, row.id)}));
          assert(per.every(row => row.speeches === 1), JSON.stringify(per));
          assert.deepEqual(inspected.speechByAgent, {A: 1, B: 1});
          assert.equal(inspected.messages.filter(row => row.kind === 'speech').length, 2);
          assert.equal(inspected.streamKinds.filter(row => row.kind === 'speech').length, 2);
          return per;
        });
        check(`${label} 消息不串会话`, () => {
          assert(inspected.messages.length > 0, '没有消息');
          for (const row of inspected.messages) {
            assert(row.body.includes(own), `消息不含本会话标记: ${row.kind}/${row.body}`);
            assert(!row.body.includes(other), `消息串到别的会话: ${row.body}`);
          }
          return {messages: inspected.messages.length, kinds: inspected.messageKinds};
        });
        check(`${label} agent_state 收尾 idle、无 wait`, () => {
          assert.deepEqual(inspected.agentState.map(row => [row.agent, row.state]),
            [['A', 'idle'], ['B', 'idle']]);
          assert.equal(inspected.waits, 0);
          return {agents: inspected.agentState, waits: inspected.waits};
        });
        check(`${label} 采集期同 Agent 从未被两个派发同时认领`, () => {
          assert.equal(settledConcurrent.peak.perSession[label], 2);
          for (const agent of AGENTS) assert.equal(settledConcurrent.peak.perAgent[`${label}:${agent}`], 1);
          assert.equal(inspected.claimantPids.length, 1,
            `同一会话的派发应只由一个宿主进程认领: ${JSON.stringify(inspected.claimantPids)}`);
          return {peakSessionClaimed: settledConcurrent.peak.perSession[label],
            claimantPids: inspected.claimantPids};
        });
        const current = await state(session);
        check(`${label} HTTP state: running/queued/needs_check 全空`, () => {
          assert.deepEqual(current.running, []);
          assert.deepEqual(current.queued, []);
          assert.deepEqual(current.dispatch_needs_check, []);
          assert.deepEqual(current.agents.map(row => [row.agent, row.state]),
            [['A', 'idle'], ['B', 'idle']]);
          assert(current.agents.every(row => row.wait === null || row.wait === undefined));
          return {running: current.running.length, queued: current.queued.length,
            needsCheck: current.dispatch_needs_check.length};
        });
      }
      check('并发：两会话各自只有一个宿主 pid 且互不共享', () => {
        assert.equal(conc.S1.claimantPids.length, 1);
        assert.equal(conc.S2.claimantPids.length, 1);
        assert.notDeepEqual(conc.S1.claimantPids, conc.S2.claimantPids);
        return {S1: conc.S1.claimantPids, S2: conc.S2.claimantPids};
      });
      check('并发：300ms 会话晚于 50ms 会话收尾（延迟确实造成交错）', () => {
        assert(settledConcurrent.settledAt.S2 > settledConcurrent.settledAt.S1,
          `S1=${settledConcurrent.settledAt.S1} S2=${settledConcurrent.settledAt.S2}`);
        return settledConcurrent.settledAt;
      });
      check('并发：峰值并发确实达到 2 会话 × 2 Agent', () => {
        assert.equal(settledConcurrent.peak.perSession.S1, 2);
        assert.equal(settledConcurrent.peak.perSession.S2, 2);
        assert(settledConcurrent.peak.total >= 3, `peak=${settledConcurrent.peak.total}`);
        return settledConcurrent.peak;
      });
      check('根库（default 会话）未被任何 chat 写入', () => {
        const root = inspectDatabase(database);
        assert.equal(root.dispatches.length, 0);
        assert.equal(root.messages.length, 0);
        return {dispatch: root.dispatches.length, messages: root.messages.length};
      });

      // ── B. 单会话 10 轮连续 chat ───────────────────────────────────
      const s3 = await createSession('CC-SMOKE-十轮长跑');
      const s3File = fileOf(s3);
      const rounds = [];
      for (let round = 1; round <= 10; round++) {
        const started = Date.now();
        await chat(s3, `CCS3-R${round} 第 ${round} 轮`);
        const done = await waitSettled([{label: 'S3', file: s3File}],
          {S3: round * 2}, `第 ${round} 轮`);
        const current = await state(s3);
        assert.deepEqual(current.running, [], `第 ${round} 轮 running 未清空`);
        assert.deepEqual(current.queued, []);
        assert.deepEqual(current.dispatch_needs_check, []);
        rounds.push({round, elapsedMs: Date.now() - started, settledMs: done.settledAt.S3 ?? done.elapsed});
      }
      const ten = inspectDatabase(s3File);
      const average = rounds.reduce((sum, row) => sum + row.elapsedMs, 0) / rounds.length;
      phases.tenRounds = {
        session: s3.id,
        rounds,
        averageMs: Number(average.toFixed(1)),
        minMs: Math.min(...rounds.map(row => row.elapsedMs)),
        maxMs: Math.max(...rounds.map(row => row.elapsedMs)),
        database: ten,
        provider: stats.sessions.CCS3,
      };
      check('10 轮共 20 个派发全部 finished', () => {
        assert.deepEqual(ten.dispatchByStatus, {finished: 20});
        assert.equal(ten.dispatches.length, 20);
        return {byStatus: ten.dispatchByStatus, total: ten.dispatches.length};
      });
      check('10 轮 chatSeq 恰好 10 组，每组 2 个不同 Agent', () => {
        assert.equal(ten.chatSeqs.length, 10);
        assert.equal(ten.userSeqs.length, 10);
        const groups = new Map();
        for (const row of ten.dispatches) {
          const group = groups.get(row.chatSeq) ?? [];
          group.push(row);
          groups.set(row.chatSeq, group);
        }
        assert.equal(groups.size, 10);
        for (const [chatSeq, group] of groups) {
          assert.equal(group.length, 2, `chatSeq ${chatSeq}`);
          assert.deepEqual(group.map(row => row.agent).sort(), AGENTS);
        }
        return {chatSeqs: ten.chatSeqs, userSeqs: ten.userSeqs};
      });
      check('10 轮每轮每 Agent 恰好一条 speech（无重复回复）', () => {
        assert.equal(ten.messages.filter(row => row.kind === 'user').length, 10);
        assert.equal(ten.messages.filter(row => row.kind === 'speech').length, 20);
        assert.deepEqual(ten.speechByAgent, {A: 10, B: 10});
        for (const row of ten.dispatches) {
          assert.equal(speechesFor(ten.messages, row.id), 1, `dispatch ${row.id} (${row.agent})`);
        }
        return {speechByAgent: ten.speechByAgent, totalSpeech: 20};
      });
      check('10 轮 agent_state 最终 idle / wait 空 / pendingTools 无残留', () => {
        assert.deepEqual(ten.agentState.map(row => [row.agent, row.state]),
          [['A', 'idle'], ['B', 'idle']]);
        assert.equal(ten.waits, 0);
        assert.equal(ten.activeSessions, 0);
        assert.equal(ten.latestGeneration, 0);
        const last = Math.max(...ten.userSeqs);
        for (const row of ten.agentState) assert(row.chatCursor >= last,
          `chat_cursor ${row.chatCursor} < ${last}`);
        return {agentState: ten.agentState, waits: ten.waits, activeSessions: ten.activeSessions};
      });
      check('10 轮 runtime_trace 与 20 次 run 一一对应', () => {
        assert.equal(ten.trace.runs.length, 20);
        assert.equal(ten.trace.byKind.run_started, 20);
        assert.equal(ten.trace.byKind.run_finished, 20);
        assert.equal(ten.trace.byKind.run_failed ?? 0, 0);
        assert.equal(ten.trace.byKind.run_cancelled ?? 0, 0);
        for (const run of ten.trace.runs) {
          assert.equal(run.started, 1, `run ${run.id} run_started 数`);
          assert.equal(run.terminal, 1, `run ${run.id} 终态行数`);
          assert.equal(run.toolStarted, run.toolFinished, `run ${run.id} 工具开始/结束不配对`);
        }
        return {rows: ten.trace.rows, byKind: ten.trace.byKind, runs: ten.trace.runs.length};
      });
      check('10 轮耗时已记录（平均 / 最小 / 最大）', () => ({
        averageMs: phases.tenRounds.averageMs,
        minMs: phases.tenRounds.minMs,
        maxMs: phases.tenRounds.maxMs,
      }));

      // ── C. stop 打断并发中的会话 ──────────────────────────────────
      const s4 = await createSession('CC-SMOKE-被停会话');
      const s5 = await createSession('CC-SMOKE-旁观会话');
      const s4File = fileOf(s4);
      const s5File = fileOf(s5);
      const stopStart = Date.now();
      await Promise.all([
        chat(s4, 'CCS4-R1 这一轮会被 stop 打断'),
        chat(s5, 'CCS5-R1 这一轮不受另一会话 stop 影响'),
      ]);
      let claimedAt = null;
      while (Date.now() - stopStart < 20_000) {
        const snap = sampleDatabase(s4File);
        if (snap?.claimed === 2 && countRunStarts(s4File) >= 2) {
          claimedAt = Date.now() - stopStart;
          break;
        }
        await sleep(10);
      }
      assert(claimedAt !== null, `未观察到被停会话 2 个 Agent 已认领并开始运行: ` +
        `${JSON.stringify(sampleDatabase(s4File))} ${stderr}`);
      const stopResponse = await json(`${base}/conversations/${s4.id}/stop`, {method: 'POST',
        headers: {'Content-Type': 'application/json'}, body: '{}'});
      const stopReturned = Date.now() - stopStart;
      assert.equal(stopResponse.stopped.length, 2, JSON.stringify(stopResponse));
      assert(stopResponse.stopped.every(entry => /^dispatch:\d+$/.test(entry)));
      await waitSettled([{label: 'S5', file: s5File}], {S5: 2}, '旁观会话');
      const stopped = inspectDatabase(s4File);
      const bystander = inspectDatabase(s5File);
      const [stoppedState, bystanderState] = await Promise.all([state(s4), state(s5)]);
      phases.stop = {
        stoppedSession: s4.id,
        bystanderSession: s5.id,
        claimedObservedMs: claimedAt,
        stopReturnedMs: stopReturned,
        stopResponse,
        stopped,
        bystander,
        provider: {CCS4: stats.sessions.CCS4, CCS5: stats.sessions.CCS5},
      };
      check('stop：被停会话 2 个旧派发都废弃', () => {
        assert.deepEqual(stopped.dispatchByStatus, {discarded: 2});
        assert.equal(stopped.dispatches.filter(row => row.status === 'pending').length, 0);
        return stopped.dispatchByStatus;
      });
      check('stop：被停会话没有产生 speech，agent_state 无残留非 idle', () => {
        assert.equal(stopped.messages.filter(row => row.kind === 'speech').length, 0);
        assert.equal(stopped.speechByAgent.A ?? 0, 0);
        // 首轮在途就停：库内可能还没有 agent_state 行（/state 投影按 idle 呈现），
        // 只要求「没有非 idle 残留」，不虚构行。
        assert(stopped.agentState.every(row => row.state === 'idle'),
          JSON.stringify(stopped.agentState));
        assert.equal(stopped.waits, 0);
        return {speech: 0, agentStateRows: stopped.agentState.length, waits: stopped.waits};
      });
      check('stop：被停会话的两个 run 落 run_cancelled(user_cancelled)', () => {
        assert.equal(stopped.trace.runs.length, 2);
        assert.equal(stopped.trace.byKind.run_started, 2);
        assert.equal(stopped.trace.byKind.run_cancelled, 2);
        assert.equal(stopped.trace.byKind.run_finished ?? 0, 0);
        for (const run of stopped.trace.runs) {
          assert.equal(run.started, 1);
          assert.equal(run.terminal, 1);
          assert.equal(run.cancelled, 1);
        }
        return {rows: stopped.trace.rows, byKind: stopped.trace.byKind};
      });
      check('stop：另一会话不受影响，2 个派发 finished + 各一条 speech', () => {
        assert.deepEqual(bystander.dispatchByStatus, {finished: 2});
        for (const row of bystander.dispatches) {
          assert.equal(speechesFor(bystander.messages, row.id), 1, `dispatch ${row.id}`);
        }
        assert.deepEqual(bystander.speechByAgent, {A: 1, B: 1});
        assert.equal(bystander.trace.byKind.run_finished, 2);
        return {byStatus: bystander.dispatchByStatus, speech: bystander.speechByAgent};
      });
      check('stop：HTTP state 收尾（被停会话 running/queued 空，旁观会话 idle）', () => {
        assert.deepEqual(stoppedState.running, []);
        assert.deepEqual(stoppedState.queued, []);
        assert.deepEqual(stoppedState.dispatch_needs_check, []);
        assert.deepEqual(bystanderState.running, []);
        assert.deepEqual(bystanderState.queued, []);
        assert.deepEqual(bystanderState.dispatch_needs_check, []);
        return {stopped: 'clean', bystander: 'clean'};
      });
      // ── D. 瞬时忙锁：另一连接短暂持写锁，run 不得被误判成 tool_permission ──
      const s6 = await createSession('CC-SMOKE-瞬时锁');
      const s6File = fileOf(s6);
      const lockStart = Date.now();
      await chat(s6, 'CCS6-R1 瞬时锁回归');
      const requestDeadline = Date.now() + 20_000;
      while ((stats.sessions.CCS6?.requests ?? 0) < 1) {
        assert(Date.now() < requestDeadline, `未观察到 CCS6 的 provider 请求: ${stderr}`);
        await sleep(5);
      }
      // provider 回包前持写锁 1.5s：覆盖宿主完成派发/收尾的写事务窗口（远小于 5s 上界）。
      const lock = await injectTransientWriteLock(s6File, 1_500);
      const settledLock = await waitSettled([{label: 'S6', file: s6File}], {S6: 2}, '瞬时锁会话');
      const locked = inspectDatabase(s6File);
      const lockState = await state(s6);
      phases.transientLock = {
        session: s6.id,
        injectedAfterMs: lock.acquiredAt - lockStart,
        lockHeldMs: lock.heldMs,
        elapsedMs: Date.now() - lockStart,
        settledMs: settledLock.settledAt.S6 ?? settledLock.elapsed,
        database: locked,
        provider: stats.sessions.CCS6,
      };
      check('瞬时锁：2 个派发 finished，无 run_failed', () => {
        assert.deepEqual(locked.dispatchByStatus, {finished: 2});
        assert.equal(locked.trace.byKind.run_failed ?? 0, 0,
          `run_failed: ${JSON.stringify(locked.trace.byKind)}`);
        assert.equal(locked.trace.byKind.run_finished, 2);
        return {dispatch: locked.dispatchByStatus, trace: locked.trace.byKind};
      });
      check('瞬时锁：无 tool_permission 系统错误、agent_state 收尾 idle', () => {
        assert.deepEqual(locked.systemErrors, [], locked.systemErrors.join('\n'));
        assert.deepEqual(locked.agentState.map(row => [row.agent, row.state]),
          [['A', 'idle'], ['B', 'idle']]);
        assert.deepEqual(locked.speechByAgent, {A: 1, B: 1});
        assert.deepEqual(lockState.running, []);
        assert.deepEqual(lockState.queued, []);
        assert.deepEqual(lockState.dispatch_needs_check, []);
        return {systemErrors: locked.systemErrors.length, agentState: locked.agentState,
          speechByAgent: locked.speechByAgent};
      });

      check('假 provider 全程无断言失败', () => {
        assert.deepEqual(providerFailures, [], providerFailures.join('\n'));
        return {failures: 0, sessions: Object.fromEntries(Object.entries(stats.sessions)
          .map(([name, value]) => [name, {requests: value.requests, conflicts: value.conflicts}]))};
      });
      passed = true;
    } catch (error) {
      failure = {message: error.message, stack: error.stack};
      throw error;
    } finally {
      // 收尾：先停宿主，再 checkpoint + 把库复制进证据目录。
      try {
        if (child && child.exitCode === null && child.signalCode === null) {
          child.stdin.end();
          const guard = setTimeout(() => child.kill(), 5000);
          try {
            const code = await exited;
            if (passed) assert.equal(code[0], 0, `宿主退出码非 0: ${code} ${stderr}`);
            else console.log(`宿主退出码 ${JSON.stringify(code)}（本轮已失败，不覆盖原始错误）`);
          } finally { clearTimeout(guard); }
        }
      } finally {
        provider.closeAllConnections();
        await new Promise(done => provider.close(done));
        if (lines) lines.close();
      }
      const evidence = {
        schema: 'teamharness.rust-concurrency-smoke/1',
        generatedAt: new Date().toISOString(),
        run: 'node --test tests/rust-concurrency-smoke.test.mjs',
        journalMode,
        binaries: {source: binaries.source, packageBuiltAt: binaries.manifest,
          files: Object.fromEntries(CRATES.map(crate => [path.relative(project, binaries.files[crate]),
            sha256(binaries.files[crate])]))},
        isolation: {work, workspace, web, rootDatabase: database, providerPort, servicePort,
          provider: 'https://127.0.0.1 self-signed, zero external network'},
        delays,
        phases,
        checks,
        providerStats: stats,
        providerFailures,
        hostStderr: stderr,
        failure,
        passed,
      };
      const copies = [];
      const all = [['root', database], ...createdSessions.map((id, index) =>
        [`S${index + 1}`, path.join(`${database}.conversations`, `${id}.sqlite`)])];
      for (const [name, file] of all) {
        if (!file || !fs.existsSync(file)) continue;
        checkpoint(file);
        const target = path.join(evidenceRoot, `db${tagSuffix}`, `${name}.sqlite`);
        fs.copyFileSync(file, target, fs.constants.COPYFILE_EXCL);
        copies.push({name, file: path.relative(evidenceRoot, target), bytes: fs.statSync(target).size,
          sha256: sha256(target)});
      }
      evidence.evidenceDatabases = copies;
      fs.writeFileSync(path.join(evidenceRoot, `summary${tagSuffix}.json`), `${JSON.stringify(evidence, null, 2)}\n`);
      fs.writeFileSync(path.join(evidenceRoot, `summary${tagSuffix}.md`), renderSummary(evidence));
      if (process.env.CC_SMOKE_KEEP !== '1') fs.rmSync(work, {recursive: true, force: true});
      console.log(`证据: ${path.relative(project, evidenceRoot)}/summary${tagSuffix}.json`);
      if (!passed && stderr.trim()) console.log(`宿主 stderr:\n${stderr.split('\n').slice(-60).join('\n')}`);
    }
    assert(passed);
  });

function renderSummary(evidence) {
  const lines = ['# Rust 候选并发 / 长跑冒烟证据', '',
    `- 生成: ${evidence.generatedAt}`,
    `- 二进制: \`${evidence.binaries.source}\`${evidence.binaries.packageBuiltAt ?
      `（冻结包构建于 ${evidence.binaries.packageBuiltAt}）` : ''}`,
    `- 隔离: root=${path.basename(evidence.isolation.rootDatabase)}，` +
      `provider=127.0.0.1:${evidence.isolation.providerPort}，service=127.0.0.1:${evidence.isolation.servicePort}`,
    `- 会话库 journal_mode: ${evidence.journalMode}`,
    `- 假 provider 延迟(ms): ${JSON.stringify(evidence.delays)}`,
    `- 结论: ${evidence.passed ? '通过' : '失败'}`, ''];
  if (evidence.phases.concurrency) {
    const c = evidence.phases.concurrency;
    lines.push('## A. 两会话并发', '',
      `- 总耗时 ${c.elapsedMs}ms；S1 收尾 ${c.settledMs.S1}ms，S2 收尾 ${c.settledMs.S2}ms`,
      `- 峰值 claimed: 总 ${c.peakClaimed.total}，S1=${c.peakClaimed.perSession.S1}，S2=${c.peakClaimed.perSession.S2}`,
      `- S1: dispatch=${JSON.stringify(c.databases.S1.dispatchByStatus)} / ` +
        `messages=${JSON.stringify(c.databases.S1.messageKinds)} / ` +
        `trace rows=${c.databases.S1.trace.rows} runs=${c.databases.S1.trace.runs.length}`,
      `- S2: dispatch=${JSON.stringify(c.databases.S2.dispatchByStatus)} / ` +
        `messages=${JSON.stringify(c.databases.S2.messageKinds)} / ` +
        `trace rows=${c.databases.S2.trace.rows} runs=${c.databases.S2.trace.runs.length}`, '');
  }
  if (evidence.phases.tenRounds) {
    const t = evidence.phases.tenRounds;
    lines.push('## B. 单会话 10 轮', '',
      `- 每轮耗时(ms): ${t.rounds.map(row => row.elapsedMs).join(', ')}`,
      `- 平均 ${t.averageMs}ms（min ${t.minMs} / max ${t.maxMs}）`,
      `- dispatch=${JSON.stringify(t.database.dispatchByStatus)}，` +
        `messages=${JSON.stringify(t.database.messageKinds)}，` +
        `trace rows=${t.database.trace.rows} / runs=${t.database.trace.runs.length}`,
      `- agent_state=${JSON.stringify(t.database.agentState)}，waits=${t.database.waits}`, '');
  }
  if (evidence.phases.stop) {
    const s = evidence.phases.stop;
    lines.push('## C. stop 打断并发会话', '',
      `- 观察到 2 个 claimed 用时 ${s.claimedObservedMs}ms；stop 返回 ${s.stopReturnedMs}ms；` +
        `stopped=${JSON.stringify(s.stopResponse.stopped)}`,
      `- 被停会话 dispatch=${JSON.stringify(s.stopped.dispatchByStatus)}，` +
        `trace=${JSON.stringify(s.stopped.trace.byKind)}，` +
        `speech=${s.stopped.messages.filter(row => row.kind === 'speech').length}`,
      `- 旁观会话 dispatch=${JSON.stringify(s.bystander.dispatchByStatus)}，` +
        `trace=${JSON.stringify(s.bystander.trace.byKind)}，` +
        `speech=${JSON.stringify(s.bystander.speechByAgent)}`, '');
  }
  if (evidence.phases.transientLock) {
    const l = evidence.phases.transientLock;
    lines.push('## D. 瞬时忙锁（BEGIN IMMEDIATE 短暂持锁）', '',
      `- 会话 ${l.session}；provider 首请求后 ${l.injectedAfterMs}ms 持锁 ${l.lockHeldMs}ms；` +
        `总耗时 ${l.elapsedMs}ms，收尾 ${l.settledMs}ms`,
      `- dispatch=${JSON.stringify(l.database.dispatchByStatus)}，` +
        `trace=${JSON.stringify(l.database.trace.byKind)}，` +
        `system 错误=${l.database.systemErrors.length}，` +
        `agent_state=${JSON.stringify(l.database.agentState)}`, '');
  }
  lines.push('## 断言', '');
  for (const check of evidence.checks) {
    lines.push(`- ${check.ok ? 'PASS' : 'FAIL'} ${check.name}` +
      (check.detail === undefined ? '' : ` — \`${JSON.stringify(check.detail)}\``));
  }
  lines.push('', '## 证据库', '');
  for (const copy of evidence.evidenceDatabases) {
    lines.push(`- \`${copy.file}\` (${copy.bytes}B, sha256 ${copy.sha256.slice(0, 16)}…)`);
  }
  lines.push('', '## 残余边界', '',
    '- Rust `create_session` 现在在新建会话库时直接写 `journal_mode=WAL`（与 Node Store 基线一致）；',
    '  测试不再预切 WAL，`CC_SMOKE_JOURNAL=default` 与默认跑同口径。',
    '- 既有 rollback-journal 会话库不迁移（只在新建时设 WAL）；它们靠 5s `busy_timeout` +',
    '  `runtime_busy` 归因运行，见 docs/rust-cutover-runbook.md §1.1。',
    '- 瞬时忙锁用例用独立连接 `BEGIN IMMEDIATE` 持写锁 1.5s（WAL 下挡写不挡读），',
    '  验证宿主写事务的忙等待；worker 读侧忙锁归因由 tests/rust-sqlite-busy-classification.test.mjs 覆盖。',
    '  忙锁上界仍可能被超过真实 5s 的长写事务触发。',
    '- 没有真实多用户身份/远程并发：本机 127.0.0.1 两个会话，共享一个宿主服务进程。',
    '- “同 Agent 被两个派发同时认领”只在每会话单条 chat（2 个派发 / 2 个 Agent）下采样验证；',
    '  同一 Agent 的重叠排队（两条 chat 在途）未纳入本组用例。',
    '- 观察期是 10 轮短长跑，不是小时/天级浸泡；假 provider 不是真实模型。',
    '- 未覆盖 provider 侧限流/超时/断线，也未覆盖正式端口与正式库。', '');
  return `${lines.join('\n')}`;
}
