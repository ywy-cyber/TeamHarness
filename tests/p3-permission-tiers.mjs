// P3 会话权限三档的 Rust 自足验收。
//
// Node 冻结层只用作夹具构造（建库、写 roster/策略记录）；所有断言针对 Rust 宿主的
// 控制响应与工具闸门结果，不拿 Node 的权限实现当 oracle。
//
// 覆盖：三档 × 实际授予工具集、往返切换对称、切档废止旧 claim/在途 worker、
// read-only 写请求零副作用、workspace-write 越界拒绝、available_modes 真枚举、
// 档位定义唯一性抽查。
//
// P7 口径：`full-access` 需要操作员闸门 `--enable-full-access`。本文件两种情形都覆盖 ——
// 闸门关闭（不可用 + operator_not_enabled + 切档被拒 + 回落档位下越界写被拒并落审计）与
// 闸门开启（可用 + 根外写成功 + 非白名单命令成功 + shell 解释器仍被拒）。

import assert from 'node:assert/strict';
import {spawn, spawnSync} from 'node:child_process';
import {once} from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createInterface} from 'node:readline';
import {DatabaseSync} from 'node:sqlite';
import {fileURLToPath} from 'node:url';
import {chatTools} from '../src/prototypes/team-runtime-host/chat-tools.mjs';
import {memberToolProjection} from '../src/prototypes/team-runtime-host/member-tool-projection.mjs';
import {Ledger} from '../src/infrastructure/ledger.mjs';
import {SqliteDispatch} from '../src/infrastructure/sqlite-dispatch.mjs';
import {Store} from '../src/infrastructure/store.mjs';

const root = fs.realpathSync(fileURLToPath(new URL('../', import.meta.url)));
const scratch = fs.mkdtempSync(path.join(root, 'tmp/p3-permissions-'));
const build = process.env.CARGO_TARGET_DIR
  ? path.resolve(root, process.env.CARGO_TARGET_DIR)
  : path.join(scratch, 'build');
const cargo = process.env.CARGO || path.join(os.homedir(), '.cargo/bin/cargo');
const hostBinary = path.join(build, 'debug/teamharness-team-runtime-host');
const workerBinary = path.join(build, 'debug/teamharness-sqlite-manual-dispatch');
const hosts = [];

function sh(command, args, options = {}) {
  const result = spawnSync(command, args, {encoding: 'utf8', timeout: 180_000, ...options});
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  return result.stdout;
}

for (const crate of ['team-runtime-host', 'sqlite-manual-dispatch']) {
  sh(cargo, ['build', '--offline', '--locked', '--manifest-path',
    `src/prototypes/${crate}/Cargo.toml`, '--target-dir', build], {cwd: root});
}

const MODES = ['read-only', 'workspace-write', 'full-access'];
const SENSITIVE = ['read', 'write', 'edit', 'exec'];

function fixture(name, {tools, notes = 'notes'} = {}) {
  const directory = path.join(scratch, name);
  const workspace = path.join(directory, 'workspace');
  fs.mkdirSync(path.join(workspace, 'sub'), {recursive: true});
  fs.writeFileSync(path.join(workspace, 'notes.txt'), notes);
  const file = path.join(directory, `${name}.manual-dispatch-fixture.sqlite`);
  const store = new Store(file);
  try {
    store.put('fixture:rust-r4-recovery-team', 'fixture');
    store.put('fixture:rust-r4-candidate', true);
    store.put('fixture:rust-manual-dispatch', true);
    store.put('control:run-generation', 7);
    new Ledger(store, {teamId: 'fixture', participants: ['A']});
    new SqliteDispatch(store);
    if (tools) store.put('fixture:rust-r4-tool-policy:A', {tools});
  } finally {
    store.close();
  }
  return {directory, workspace, file};
}

function identity(directory) {
  const stat = fs.lstatSync(directory, {bigint: true});
  return `${stat.dev}:${stat.ino}`;
}

function host(fixture, env = {}, {fullAccess = false} = {}) {
  // 宿主先按 `--enable-full-access` 取闸门，再把该参数摘掉；追加在位置参数之后不影响解析。
  const args = [fixture.file, workerBinary, '--workspace-root', fixture.workspace,
    '--workspace-root-identity', identity(fixture.workspace)];
  if (fullAccess) args.push('--enable-full-access');
  const child = spawn(hostBinary, args, {
    cwd: root, stdio: ['pipe', 'pipe', 'pipe'],
    // 环境变量兜底同样会开闸门，这里显式清空，保证"闸门关闭"用例真的关闭。
    env: {PATH: '/usr/bin:/bin', HOME: process.env.HOME, TEAMHARNESS_ENABLE_FULL_ACCESS: '', ...env},
  });
  const queue = [];
  const waiters = [];
  let stderr = '';
  let exited;
  child.stderr.on('data', bytes => { stderr += bytes.toString(); });
  const lines = createInterface({input: child.stdout});
  lines.on('line', line => {
    if (process.env.P3_DEBUG) console.error('HOST>', line);
    let value;
    try { value = JSON.parse(line); } catch { return; }
    const index = waiters.findIndex(waiter => waiter.predicate(value));
    if (index >= 0) {
      const [waiter] = waiters.splice(index, 1);
      waiter.resolve(value);
    } else {
      queue.push(value);
    }
  });
  child.on('exit', code => {
    exited = code;
    for (const waiter of waiters.splice(0)) {
      waiter.reject(new Error(`host exited ${code}: ${stderr}`));
    }
  });
  let sequence = 0;
  const session = {
    child, stderr: () => stderr,
    send(line) { child.stdin.write(`${line}\n`); },
    next(predicate, timeout = 10_000) {
      const index = queue.findIndex(predicate);
      if (index >= 0) return Promise.resolve(queue.splice(index, 1)[0]);
      return new Promise((resolve, reject) => {
        const waiter = {predicate, resolve, reject};
        const timer = setTimeout(() => {
          waiters.splice(waiters.indexOf(waiter), 1);
          reject(new Error(`timeout waiting for host event; exited=${exited}; queue=${JSON.stringify(queue)}; stderr=${stderr}`));
        }, timeout);
        waiter.resolve = value => { clearTimeout(timer); resolve(value); };
        waiters.push(waiter);
      });
    },
    async control(op, extra = {}) {
      const request = `p3-${++sequence}`;
      session.send(JSON.stringify({request_id: request, op, ...extra}));
      const frame = await session.next(entry => entry.event === 'control_result' && entry.request_id === request);
      return frame;
    },
    async dispatch() {
      session.send('dispatch p3');
      const started = await session.next(entry => entry.event === 'started');
      return started.id;
    },
    async tool(id, name, args) {
      session.send(`tool ${id} ${name} ${JSON.stringify(args)}`);
      return session.next(entry => entry.event === 'tool_result');
    },
    async close() {
      try {
        if (exited === undefined) {
          session.send('stop');
          session.send('quit');
          const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch {} }, 5000);
          await once(child, 'exit');
          clearTimeout(timer);
        }
      } finally {
        lines.close();
      }
    },
  };
  hosts.push(session);
  return session;
}

function dbSnapshot(file) {
  const stat = fs.lstatSync(file, {bigint: true});
  const db = new DatabaseSync(file, {readOnly: true});
  try {
    const count = table => db.prepare(`SELECT count(*) AS count FROM ${table}`).get().count;
    return {
      mtimeNs: stat.mtimeNs, size: stat.size,
      records: count('records'), dispatches: count('team_dispatch'),
      states: count('ledger_agent_state'), messages: count('ledger_message'),
    };
  } finally { db.close(); }
}

const fileSnapshot = file => {
  if (!fs.existsSync(file)) return {exists: false};
  const stat = fs.lstatSync(file, {bigint: true});
  return {exists: true, mtimeNs: stat.mtimeNs, size: stat.size, content: fs.readFileSync(file, 'utf8')};
};

function storedPermission(file) {
  const db = new DatabaseSync(file, {readOnly: true});
  try {
    return db.prepare("SELECT value FROM records WHERE key='conversation-permission'").get()?.value ?? null;
  } finally { db.close(); }
}

async function auditEvents(session, after = 0, limit = 500) {
  const frame = await session.control('audit_log', {after, limit});
  assert.equal(frame.ok, true, JSON.stringify(frame));
  return frame.result.events;
}

async function permissionState(session) {
  const frame = await session.control('permission_state');
  assert.equal(frame.ok, true, JSON.stringify(frame));
  return frame.result;
}

async function switchMode(session, mode) {
  const frame = await session.control('restrict_permission', {patch: {mode}});
  assert.equal(frame.ok, true, `${mode}: ${JSON.stringify(frame)}`);
  assert.equal(frame.result.mode, mode);
  assert.equal(frame.result.event, 'permission_restricted');
  return frame.result;
}

async function expectTool(session, id, name, args, error) {
  const reply = await session.tool(id, name, args);
  if (error) {
    assert.equal(reply.ok, false, `${name} should be denied: ${JSON.stringify(reply)}`);
    assert.equal(reply.error, error, `${name}: ${JSON.stringify(reply)}`);
  } else {
    assert.equal(reply.ok, true, `${name}: ${JSON.stringify(reply)}`);
  }
  return reply;
}

function execTool(command, args = []) {
  return ['exec', {command, args}];
}

function assertToolsGranted(state, expected) {
  const agent = state.agents.find(entry => entry.agent === 'A');
  assert(agent, JSON.stringify(state));
  assert.deepEqual(agent.tools, expected, JSON.stringify(agent));
}

// 包装器绕行样例：全部在 read-only / workspace-write 下必须 tool_permission。
const WRAPPER_BYPASS = [
  ['/usr/bin/env', ['/bin/bash', '-c', 'echo bypass']],
  ['/usr/bin/env', ['-i', 'bash', 'bypass.sh']],
  ['/usr/bin/env', ['FOO=bar', 'bash', '-c', 'echo bypass']],
  ['/usr/bin/sudo', ['-u', 'root', 'bash', '-c', 'echo bypass']],
  ['/usr/bin/nohup', ['bash', '-c', 'echo bypass']],
  ['/usr/bin/time', ['bash', '-c', 'echo bypass']],
  ['/usr/bin/nice', ['-n', '5', 'bash', '-c', 'echo bypass']],
  ['/usr/bin/xargs', ['bash', '-c', 'echo bypass']],
  ['/usr/bin/timeout', ['5', 'bash', '-c', 'echo bypass']],
  ['/usr/bin/find', ['.', '-exec', 'bash', '-c', 'echo bypass', ';']],
  ['/bin/bash', ['bypass.sh']],
  ['/usr/bin/python3', ['-c', 'print("bypass")']],
  ['/usr/bin/node', ['-e', 'console.log("bypass")']],
];

// 业务状态快照（只数业务表）：审计行是拒绝时的**预期副作用**，不能算"切档零副作用"。
function businessSnapshot(file) {
  const db = new DatabaseSync(file, {readOnly: true});
  try {
    const count = table => db.prepare(`SELECT count(*) AS count FROM ${table}`).get().count;
    return {records: count('records'), dispatches: count('team_dispatch'),
      states: count('ledger_agent_state'), messages: count('ledger_message')};
  } finally { db.close(); }
}

try {
  // ⓪ 操作员闸门关闭：full-access 不可用、切档被拒且存储不动、回落档位下越界写被拒并落审计。
  const gated = fixture('gated', {tools: ['read', 'write', 'edit', 'exec', 'team_task', 'view', 'bash']});
  const gatedSession = host(gated);
  await gatedSession.next(entry => entry.event === 'ready');

  const gatedState = await permissionState(gatedSession);
  assert.equal(gatedState.mode, 'workspace-write');
  assert.equal(gatedState.stored_mode, 'workspace-write');
  assert.equal(gatedState.mode_clamped, false);
  assert.equal(gatedState.full_access.enabled, false);
  assert.equal(gatedState.full_access.reason, 'operator_not_enabled');
  assert.equal(gatedState.full_access.enable, '--enable-full-access');
  assert.equal(gatedState.full_access.environment, 'TEAMHARNESS_ENABLE_FULL_ACCESS');
  assert.deepEqual(gatedState.available_modes.map(entry => entry.mode), MODES);
  const gatedFull = gatedState.available_modes.find(entry => entry.mode === 'full-access');
  assert.equal(gatedFull.available, false, JSON.stringify(gatedFull));
  assert.equal(gatedFull.code, 'operator_not_enabled', JSON.stringify(gatedFull));
  assert.match(gatedFull.reason, /--enable-full-access/);
  assert.equal(gatedState.available_modes[1].available, true);
  assert.equal(gatedState.exec, 'whitelist');

  // 切档必须被拒：不是删掉断言，而是显式要求失败且库里不留痕（档位、代次、mtime 全不动）。
  const gatedStored = storedPermission(gated.file);
  const gatedDb = businessSnapshot(gated.file);
  for (const mode of ['full-access', 'danger-full-access']) {
    const rejected = await gatedSession.control('restrict_permission', {patch: {mode}});
    assert.equal(rejected.ok, false, `${mode}: ${JSON.stringify(rejected)}`);
    assert.match(rejected.error, /^permission: full-access 需要操作员显式启用（operator_not_enabled）$/,
      `${mode}: ${JSON.stringify(rejected)}`);
    assert.equal(rejected.result, undefined);
  }
  assert.equal(storedPermission(gated.file), gatedStored);
  assert.equal(gatedStored, null);
  assert.deepEqual(businessSnapshot(gated.file), gatedDb);
  assert.equal((await permissionState(gatedSession)).mode, 'workspace-write');
  // ③ 切档被拒也落审计：tool=permission、decision=denied、reason=operator_not_enabled。
  const controlRows = (await auditEvents(gatedSession)).filter(row => row.tool === 'permission');
  assert.equal(controlRows.length, 2, JSON.stringify(controlRows));
  for (const row of controlRows) {
    assert.equal(row.decision, 'denied');
    assert.equal(row.reason, 'operator_not_enabled', JSON.stringify(row));
    assert.equal(row.mode, 'workspace-write');
    assert.equal(row.bytes, 0);
    assert.match(row.target, /full-access|danger-full-access/);
  }

  // 闸门关闭时 full-access 回落为 workspace-write 的实际执行档：根外写仍拒、根内写照常，且都落审计。
  fs.mkdirSync(path.join(gated.directory, 'outside'), {recursive: true});
  const gatedOutside = path.join(gated.directory, 'outside/gated.txt');
  const gatedId = await gatedSession.dispatch();
  const gatedOutsideReply = await gatedSession.tool(gatedId, 'write', {path: gatedOutside, content: 'must not exist'});
  assert.equal(gatedOutsideReply.ok, false, JSON.stringify(gatedOutsideReply));
  assert(['path', 'tool_permission'].includes(gatedOutsideReply.error), JSON.stringify(gatedOutsideReply));
  assert.equal(fs.existsSync(gatedOutside), false);
  const gatedInsideReply = await gatedSession.tool(gatedId, 'write', {path: 'gated-inside.txt', content: 'inside'});
  assert.equal(gatedInsideReply.ok, true, JSON.stringify(gatedInsideReply));
  assert.equal(fs.readFileSync(path.join(gated.workspace, 'gated-inside.txt'), 'utf8'), 'inside');
  const gatedAudit = (await auditEvents(gatedSession)).filter(row => row.tool === 'write');
  assert.deepEqual(gatedAudit.map(row => [row.tool, row.decision, row.mode]),
    [['write', 'denied', 'workspace-write'], ['write', 'allowed', 'workspace-write']],
    JSON.stringify(gatedAudit));
  // 审计原因就是这次尝试的错误码；拒绝行字节为 0，放行行字节为正。
  assert.equal(gatedAudit[0].reason, gatedOutsideReply.error);
  assert(['path', 'tool_permission'].includes(gatedAudit[0].reason));
  assert.equal(gatedAudit[0].bytes, 0);
  assert.equal(gatedAudit[0].target, gatedOutside);
  assert.equal(gatedAudit[1].reason, '');
  assert.equal(gatedAudit[1].bytes, 6);
  await gatedSession.close();

  // ① 三档 × 实际授予工具集；② 往返对称；③ 切档拒旧 claim；④ 零副作用；⑤ 越界拒绝。
  const writable = fixture('writable', {tools: ['read', 'write', 'edit', 'exec', 'team_task', 'view', 'bash']});
  const session = host(writable, {TEAMHARNESS_EXEC_ALLOWLIST: '/bin/cat'}, {fullAccess: true});
  await session.next(entry => entry.event === 'ready');

  const defaultState = await permissionState(session);
  assert.equal(defaultState.mode, 'workspace-write');
  assert.equal(defaultState.stored_mode, 'workspace-write');
  assert.equal(defaultState.mode_clamped, false);
  assert.equal(defaultState.default_mode, 'workspace-write');
  assert.equal(defaultState.approval_policy, 'not_implemented');
  assert.equal(defaultState.exec, 'whitelist');
  // 闸门开启：full-access 可选，且宿主自报 enabled。
  assert.equal(defaultState.full_access.enabled, true);
  assert.equal(defaultState.full_access.reason, null);
  assert.equal(defaultState.full_access.enable, '--enable-full-access');
  assert.equal(defaultState.full_access.environment, 'TEAMHARNESS_ENABLE_FULL_ACCESS');
  assert.equal(defaultState.available_modes.length, 3);
  assert.deepEqual(defaultState.available_modes.map(entry => entry.mode), MODES);
  for (const entry of defaultState.available_modes) {
    assert.equal(entry.available, true, JSON.stringify(entry));
    assert.equal(entry.code, 'available', JSON.stringify(entry));
    assert.equal(typeof entry.reason, 'string');
    assert(entry.reason.length > 0);
  }
  assert.equal(defaultState.available_modes[2].mode, 'full-access');
  assert.equal(defaultState.available_modes[2].code, 'available');

  const expected = {
    'read-only': ['read', 'team_task', 'view'],
    'workspace-write': ['read', 'write', 'edit', 'exec', 'team_task', 'view'],
    'full-access': ['read', 'write', 'edit', 'exec', 'team_task', 'view'],
  };
  // worker 面向模型的工具清单只消费宿主授予集合，与宿主闸门同源。
  const workerTools = grantedTools => chatTools({actor: 'A', settings: {tools: ['read', 'write', 'edit', 'exec',
    'team_task', 'view', 'bash']}, memberSettings: undefined, grantedTools, request: async () => ({}),
    view: () => ({}), observed: () => 0, workspaceRead: true}).map(tool => tool.name);
  assert.deepEqual(SENSITIVE.filter(name => workerTools(expected['read-only']).includes(name)), ['read']);
  assert.deepEqual(SENSITIVE.filter(name => workerTools(expected['workspace-write']).includes(name)),
    ['read', 'write', 'edit', 'exec']);
  assert.deepEqual(SENSITIVE.filter(name => workerTools(expected['full-access']).includes(name)),
    ['read', 'write', 'edit', 'exec']);

  // 成员工具投影同样只消费 Rust 给出的 policyTools，不再看 Node 的档位判断。
  const projection = memberToolProjection({actor: 'A', settings: {tools: ['read', 'write', 'edit', 'exec',
    'team_task', 'view', 'bash']}, memberSettings: undefined, policyTools: ['read', 'team_task', 'view'],
    workspaceRead: true});
  assert.deepEqual(projection.available_tools, ['read', 'team_task', 'view']);
  assert(projection.tools.includes('read'));
  assert(!projection.tools.includes('write'));
  assert.deepEqual(projection.restricted_tools, ['write', 'edit', 'exec']);
  assert.throws(() => memberToolProjection({actor: 'A', settings: {tools: ['read']}}), /Invalid trusted member tool state/);

  const notes = path.join(writable.workspace, 'notes.txt');
  // 根外写目标目录（父目录必须已存在，full-access 不自动建目录）。
  const outsideRoot = path.join(writable.directory, 'outside-root');
  fs.mkdirSync(outsideRoot, {recursive: true});
  const grantedByMode = {};
  let readOnlyBaseline;
  let previousId;

  // ① 三档 × 实际授予工具集（行为测试同样走宿主闸门，不看 Node 实现）。
  for (const [index, mode] of MODES.entries()) {
    if (index === 0) await switchMode(session, mode);
    const state = await permissionState(session);
    assert.equal(state.mode, mode);
    assert.equal(state.stored_mode, mode);
    assert.equal(state.mode_clamped, false);
    assert.deepEqual(state.available_modes.map(entry => entry.mode), MODES);
    assertToolsGranted(state, expected[mode]);
    grantedByMode[mode] = state.agents.find(entry => entry.agent === 'A');
    if (mode === 'read-only') readOnlyBaseline = state;

    // ③ 上一次切档已废止的 claim 不能再执行任何工具。
    if (previousId !== undefined) {
      const stale = await session.tool(previousId, 'read', {path: 'notes.txt'});
      assert.equal(stale.ok, false);
      assert.equal(stale.error, 'tool_permission');
    }

    session.send('dispatch p3');
    const started = await session.next(entry => entry.event === 'started');
    const id = started.id;
    previousId = id;

    await expectTool(session, id, 'read', {path: 'notes.txt'}, null);
    await expectTool(session, id, 'write', {path: `mode-${mode}.txt`, content: mode},
      mode === 'read-only' ? 'tool_permission' : null);
    await expectTool(session, id, 'edit', {path: `mode-${mode}.txt`, old: mode, replacement: 'edited'},
      mode === 'read-only' ? 'tool_permission' : null);
    await expectTool(session, id, ...execTool('/bin/pwd'),
      mode === 'read-only' ? 'tool_permission' : null);
    // P7 加固：解释器 read-only/workspace-write 拒绝（统一 tool_permission），full-access 放开。
    // 借参数区分三档审计行（target = `/bin/bash -c echo <mode>`）。
    const shellReply = await expectTool(session, id, ...execTool('/bin/bash', ['-c', `echo ${mode}`]),
      mode === 'full-access' ? null : 'tool_permission');
    if (mode === 'full-access') assert.equal(shellReply.result.stdout.trim(), mode);
    if (mode === 'workspace-write') {
      // 包装器/间接入口：workspace-write 下每条都必须拒（不能靠白名单兜底就算完）。
      for (const [command, args] of WRAPPER_BYPASS) {
        const reply = await session.tool(id, 'exec', {command, args});
        assert.equal(reply.ok, false, `${command} ${JSON.stringify(args)}: ${JSON.stringify(reply)}`);
        assert.equal(reply.error, 'tool_permission', `${command} ${JSON.stringify(args)}: ${JSON.stringify(reply)}`);
      }
    }
    if (mode === 'full-access') {
      const reply = await expectTool(session, id, ...execTool('/bin/cat', [notes]), null);
      assert.equal(reply.result.stdout, 'notes');
    } else {
      await expectTool(session, id, ...execTool('/bin/cat', [notes]), 'tool_permission');
    }
    // 根外写：只有闸门开启的 full-access 放行；其余档位拒绝且目标不落盘。
    const outsideTarget = path.join(outsideRoot, `mode-${mode}.txt`);
    const outsideWrite = await session.tool(id, 'write', {path: outsideTarget, content: `outside-${mode}`});
    if (mode === 'full-access') {
      assert.equal(outsideWrite.ok, true, JSON.stringify(outsideWrite));
      assert.equal(fs.readFileSync(outsideTarget, 'utf8'), `outside-${mode}`);
    } else {
      assert.equal(outsideWrite.ok, false, JSON.stringify(outsideWrite));
      assert(['path', 'tool_permission'].includes(outsideWrite.error), JSON.stringify(outsideWrite));
      assert.equal(fs.existsSync(outsideTarget), false);
    }
    if (mode === 'read-only') {
      assert.equal(fs.existsSync(path.join(writable.workspace, 'mode-read-only.txt')), false);
    } else {
      assert.equal(fs.readFileSync(path.join(writable.workspace, `mode-${mode}.txt`), 'utf8'), 'edited');
    }

    if (index < MODES.length - 1) {
      const interrupted = session.next(entry => entry.event === 'interrupted');
      await switchMode(session, MODES[index + 1]);
      const event = await interrupted;
      assert(event.cancelled.includes(id), JSON.stringify(event));
      assert.equal(started.pid > 0, true);
      assert.throws(() => process.kill(started.pid, 0), /ESRCH/,
        `in-flight worker ${started.pid} should be gone: ${JSON.stringify(event)}`);
    }
  }

  // ① 审计：三档 bash -c 各一行（read-only/workspace-write denied、full-access allowed），
  //    包装器样例在 workspace-write 下全部 denied 且 reason=tool_permission。
  const execRows = (await auditEvents(session)).filter(row => row.tool === 'exec');
  const bashRows = execRows.filter(row => row.target.startsWith('/bin/bash -c echo '));
  assert.deepEqual(bashRows.map(row => [row.mode, row.decision, row.reason]),
    [['read-only', 'denied', 'tool_permission'], ['workspace-write', 'denied', 'tool_permission'],
      ['full-access', 'allowed', '']], JSON.stringify(bashRows));
  assert(bashRows[2].bytes > 0);
  const bypassRows = execRows.filter(row => row.target.includes('bypass'));
  assert.equal(bypassRows.length, WRAPPER_BYPASS.length, JSON.stringify(bypassRows.map(row => row.target)));
  assert(bypassRows.every(row => row.decision === 'denied' && row.reason === 'tool_permission'),
    JSON.stringify(bypassRows));

  // ② 往返 read-only → full-access → read-only：档位、授予集与拒绝原因完全对称。
  await switchMode(session, 'read-only');
  const returned = await permissionState(session);
  assert.equal(returned.mode, 'read-only');
  assert.deepEqual(returned.available_modes, readOnlyBaseline.available_modes);
  assert.deepEqual(returned.agents, readOnlyBaseline.agents);
  await switchMode(session, 'full-access');
  const fullAgain = await permissionState(session);
  assert.deepEqual(fullAgain.agents[0].tools, grantedByMode['full-access'].tools);
  assert.deepEqual(fullAgain.available_modes, readOnlyBaseline.available_modes);
  await switchMode(session, 'read-only');

  // ④ read-only 写请求被拒且零副作用（库行数/mtime、目标文件、既有文件均不变）。
  const readOnlyId = await session.dispatch();
  const beforeDb = dbSnapshot(writable.file);
  const beforeNotes = fileSnapshot(notes);
  const target = path.join(writable.workspace, 'readonly-side-effect.txt');
  const writeReply = await session.tool(readOnlyId, 'write', {path: 'readonly-side-effect.txt', content: 'must not exist'});
  assert.equal(writeReply.ok, false);
  assert.equal(writeReply.error, 'tool_permission');
  const execReply = await session.tool(readOnlyId, ...execTool('/bin/pwd'));
  assert.equal(execReply.ok, false);
  assert.equal(execReply.error, 'tool_permission');
  assert.deepEqual(dbSnapshot(writable.file), beforeDb);
  assert.deepEqual(fileSnapshot(notes), beforeNotes);
  assert.equal(fs.existsSync(target), false);

  // ⑤ workspace-write 越界路径拒绝：绝对路径、..、符号链接、符号链接目录、硬链接。
  await switchMode(session, 'workspace-write');
  const writeId = await session.dispatch();
  const outside = path.join(writable.directory, 'outside');
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, 'target.txt'), 'outside');
  fs.symlinkSync(path.join(outside, 'target.txt'), path.join(writable.workspace, 'link.txt'));
  fs.symlinkSync(outside, path.join(writable.workspace, 'linkdir'));
  fs.writeFileSync(path.join(outside, 'hard.txt'), 'hard');
  fs.linkSync(path.join(outside, 'hard.txt'), path.join(writable.workspace, 'hard.txt'));
  for (const [label, request] of [
    ['parent', {path: '../escaped.txt', content: 'x'}],
    ['absolute', {path: path.join(outside, 'absolute.txt'), content: 'x'}],
    ['nested-parent', {path: 'sub/../../escaped.txt', content: 'x'}],
    ['symlink-file', {path: 'link.txt', content: 'x'}],
    ['symlink-dir', {path: 'linkdir/new.txt', content: 'x'}],
    ['hardlink', {path: 'hard.txt', content: 'x'}],
  ]) {
    const reply = await session.tool(writeId, 'write', request);
    assert.equal(reply.ok, false, `${label}: ${JSON.stringify(reply)}`);
    assert(['path', 'tool_permission'].includes(reply.error), `${label}: ${JSON.stringify(reply)}`);
  }
  assert.equal(fs.existsSync(path.join(writable.directory, 'escaped.txt')), false);
  assert.equal(fs.existsSync(path.join(outside, 'absolute.txt')), false);
  assert.equal(fs.readFileSync(path.join(outside, 'target.txt'), 'utf8'), 'outside');
  assert.equal(fs.readFileSync(path.join(outside, 'hard.txt'), 'utf8'), 'hard');
  const inside = await session.tool(writeId, 'write', {path: 'sub/inside.txt', content: 'inside'});
  assert.equal(inside.ok, true, JSON.stringify(inside));
  assert.equal(fs.readFileSync(path.join(writable.workspace, 'sub/inside.txt'), 'utf8'), 'inside');
  await session.close();

  // ⑥ profile 未授 write/edit/exec 时，三档仍是真枚举但受限档不可用，且不授出写工具。
  // 闸门开启是前提：否则 full-access 会先被 operator_not_enabled 拦掉，掩盖 profile 上限。
  const narrow = fixture('narrow', {tools: ['read', 'team_task']});
  const narrowSession = host(narrow, {}, {fullAccess: true});
  await narrowSession.next(entry => entry.event === 'ready');
  await switchMode(narrowSession, 'full-access');
  const narrowState = await permissionState(narrowSession);
  assert.equal(narrowState.mode, 'full-access');
  assert.equal(narrowState.full_access.enabled, true);
  assert.equal(narrowState.available_modes.length, 3);
  assert.equal(narrowState.available_modes[0].available, true);
  assert.equal(narrowState.available_modes[1].available, false);
  assert.equal(narrowState.available_modes[2].available, false);
  assert.equal(narrowState.available_modes[1].code, 'profile_ceiling');
  assert.equal(narrowState.available_modes[2].code, 'profile_ceiling');
  assert.match(narrowState.available_modes[1].reason, /未授予|等价/);
  assert.match(narrowState.available_modes[2].reason, /未授予|等价/);
  assertToolsGranted(narrowState, ['read', 'team_task']);
  const narrowId = await narrowSession.dispatch();
  const deniedWrite = await narrowSession.tool(narrowId, 'write', {path: 'nope.txt', content: 'x'});
  assert.equal(deniedWrite.ok, false);
  assert.equal(deniedWrite.error, 'tool_permission');
  assert.equal(fs.existsSync(path.join(narrow.workspace, 'nope.txt')), false);
  assert.equal(narrowState.agents[0].denied_tools.some(entry => entry.tool === 'write'
    && entry.code === 'profile_ceiling'), true);
  await narrowSession.close();

  // ⑦ 档位定义唯一性：枚举与三档字面量只出现在 permission-policy，其他 Rust 文件只引用。
  const rustFiles = [];
  const walk = directory => {
    for (const entry of fs.readdirSync(directory, {withFileTypes: true})) {
      const target = path.join(directory, entry.name);
      if (entry.isDirectory()) { if (entry.name !== 'target') walk(target); }
      else if (entry.name.endsWith('.rs')) rustFiles.push(path.relative(root, target));
    }
  };
  walk(path.join(root, 'src/prototypes'));
  assert(rustFiles.length > 10);
  const read = file => fs.readFileSync(path.join(root, file), 'utf8');
  const enumHits = rustFiles.filter(file => /enum\s+Mode\b/.test(read(file)));
  assert.deepEqual(enumHits, ['src/prototypes/permission-policy/src/lib.rs']);
  const literalHits = rustFiles.filter(file => /"danger-full-access"|"workspace-write"|"full-access"|"read-only"/
    .test(read(file)))
    .filter(file => !file.startsWith('src/prototypes/permission-policy/'));
  assert.deepEqual(literalHits, []);
  const references = rustFiles.filter(file => /teamharness_permission_policy|permission::(mode|grants|restrict|state)/
    .test(read(file)));
  assert(references.includes('src/prototypes/team-runtime-host/src/permission.rs'));
  assert(references.includes('src/prototypes/team-runtime-host/src/chat_tools.rs'));
  assert(references.includes('src/prototypes/r5-sealed-api/src/web_reads.rs'));

  console.log('P3 permissions PASS: 3 tiers, round trip, revoked claim/worker, zero-side-effect read-only, '
    + 'workspace escapes, true available_modes, closed-gate rejection with audited fallback, '
    + 'open-gate root-outside write, interpreter matrix (full-access shell allowed / wrapper bypass denied), '
    + 'control-op denial audited, stored_mode+mode_clamped, single source');
} finally {
  for (const session of hosts) {
    if (session.child.exitCode === null && !session.child.killed) {
      try { session.child.kill('SIGKILL'); } catch {}
    }
  }
  fs.rmSync(scratch, {recursive: true, force: true});
}
