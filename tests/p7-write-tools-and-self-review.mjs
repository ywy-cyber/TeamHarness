// P7 写工具放开 / 三档真拉开 / 审计流 / workspace 提示词版本化 / 自我反省 —— Rust 自足验收。
//
// 自足性：Node 只用来建夹具库（建表、写 roster / 工具上限 / 会话配置）与起子进程；
// 所有断言只针对 Rust 宿主的 control / tool 响应、落盘文件与库内审计行，
// 不拿现役 Node 的权限实现当 oracle。
//
// P7 加固：full-access 放开 shell 解释器（bash -c 可用）；read-only/workspace-write 仍拒解释器，
// 且按完整 argv 递归识别 env/sudo/nohup/time/nice/xargs/command 等包装器与 find -exec 间接执行；
// 切档被拒、越权拒都落 denied 审计；permission_state 暴露 stored_mode / mode_clamped。
//
// 覆盖：① 三档 × 写路径矩阵（根内成功、根外按档放行/拒绝）与 exec 差异；
// ② full-access 未开操作员闸门时 available:false + operator_not_enabled，且切档被拒；
// ③ 每次 write/edit/exec/提示词改写/自我反省（含拒绝）都有字段齐全的审计行；
// ④ 越权改 harness_system_prompt / 别人的文件 / 越界路径被拒且落审计；
// ⑤ 连续两次修改产生 v1/v2，可按版本读回并回滚到 v1；
// ⑥ self_review 落新版本且审计在案；⑦ GET 读入口（audit + 版本 + permission 状态）走真实 HTTP。

import assert from 'node:assert/strict';
import {spawn, spawnSync} from 'node:child_process';
import {once} from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {createInterface} from 'node:readline';
import {DatabaseSync} from 'node:sqlite';
import {fileURLToPath} from 'node:url';
import {Ledger} from '../src/infrastructure/ledger.mjs';
import {SqliteDispatch} from '../src/infrastructure/sqlite-dispatch.mjs';
import {Store} from '../src/infrastructure/store.mjs';

const root = fs.realpathSync(fileURLToPath(new URL('../', import.meta.url)));
const scratch = fs.mkdtempSync(path.join(root, 'tmp/p7-write-'));
const build = path.resolve(root, process.env.P7_BUILD ?? 'tmp/p7-target');
const cargo = process.env.CARGO ?? path.join(os.homedir(), '.cargo/bin/cargo');
const hostBinary = path.join(build, 'debug/teamharness-team-runtime-host');
const workerBinary = path.join(build, 'debug/teamharness-sqlite-manual-dispatch');
const apiBinary = path.join(build, 'debug/teamharness-r5-sealed-api');
const HOSTED = [];

function sh(command, args, options = {}) {
  const result = spawnSync(command, args, {encoding: 'utf8', timeout: 300_000, ...options});
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  return result.stdout;
}

for (const crate of ['team-runtime-host', 'sqlite-manual-dispatch', 'r5-sealed-api']) {
  sh(cargo, ['build', '--offline', '--locked', '--manifest-path',
    `src/prototypes/${crate}/Cargo.toml`, '--target-dir', build], {cwd: root});
}

const TOOLS = ['read', 'write', 'edit', 'exec', 'team_task', 'view',
  'update_workspace_prompt', 'self_review'];
const SENSITIVE = ['write', 'edit', 'exec', 'update_workspace_prompt', 'self_review'];
// 包装器绕行样例（要求：workspace-write 下全部拒，full-access 下解析到解释器也放行）。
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

function fixture(name, {tools = TOOLS, prompt = '# A prompt\n', config} = {}) {
  const directory = path.join(scratch, `${name}.r5-runtime`);
  const workspace = path.join(directory, 'workspace');
  fs.mkdirSync(workspace, {recursive: true});
  fs.writeFileSync(path.join(workspace, 'AGENTS-A.md'), prompt);
  fs.writeFileSync(path.join(workspace, 'AGENTS-B.md'), '# B prompt\n');
  const file = path.join(directory, `${name}.manual-dispatch-fixture.sqlite`);
  const store = new Store(file);
  try {
    store.put('fixture:rust-r4-recovery-team', 'fixture');
    store.put('fixture:rust-r4-candidate', true);
    store.put('fixture:rust-manual-dispatch', true);
    store.put('fixture:r5-runtime-writer', true);
    store.put('control:run-generation', 7);
    store.put('fixture:rust-r4-tool-policy:A', {tools});
    store.put('fixture:rust-r4-tool-policy:B', {tools});
    store.put('conversation-config:default', config ?? {
      agents: ['A', 'B'], workspace_prompt: {A: 'AGENTS-A.md', B: 'AGENTS-B.md'}});
    new Ledger(store, {teamId: 'fixture', participants: ['A', 'B']});
    new SqliteDispatch(store);
  } finally {
    store.close();
  }
  return {directory, workspace, file};
}

function identity(directory) {
  const stat = fs.lstatSync(directory, {bigint: true});
  return `${stat.dev}:${stat.ino}`;
}

function setConfig(file, value) {
  const db = new DatabaseSync(file);
  try {
    db.prepare('UPDATE records SET value=? WHERE key=?').run(JSON.stringify(value), 'conversation-config:default');
  } finally {
    db.close();
  }
}

function host(entry, {fullAccess = false} = {}) {
  const args = [entry.file, workerBinary, '--workspace-root', entry.workspace,
    '--workspace-root-identity', identity(entry.workspace)];
  if (fullAccess) args.push('--enable-full-access');
  const child = spawn(hostBinary, args, {
    cwd: root, stdio: ['pipe', 'pipe', 'pipe'],
    env: {PATH: '/usr/bin:/bin', HOME: process.env.HOME, TEAMHARNESS_ENABLE_FULL_ACCESS: ''},
  });
  const queue = [];
  const waiters = [];
  let stderr = '';
  let exited;
  child.stderr.on('data', bytes => { stderr += bytes.toString(); });
  const lines = createInterface({input: child.stdout});
  lines.on('line', line => {
    let value;
    try { value = JSON.parse(line); } catch { return; }
    const index = waiters.findIndex(waiter => waiter.predicate(value));
    if (index >= 0) waiters.splice(index, 1)[0].resolve(value);
    else queue.push(value);
  });
  child.on('exit', code => {
    exited = code;
    for (const waiter of waiters.splice(0)) waiter.reject(new Error(`host exited ${code}: ${stderr}`));
  });
  let sequence = 0;
  const session = {
    child,
    stderr: () => stderr,
    async next(predicate, timeout = 15_000) {
      const index = queue.findIndex(predicate);
      if (index >= 0) return queue.splice(index, 1)[0];
      return new Promise((resolve, reject) => {
        const waiter = {predicate, resolve, reject};
        const timer = setTimeout(() => {
          waiters.splice(waiters.indexOf(waiter), 1);
          reject(new Error(`timeout; exited=${exited}; queue=${JSON.stringify(queue)}; stderr=${stderr}`));
        }, timeout);
        waiter.resolve = value => { clearTimeout(timer); resolve(value); };
        waiters.push(waiter);
      });
    },
    async control(op, extra = {}) {
      const request = `p7-${++sequence}`;
      child.stdin.write(`${JSON.stringify({request_id: request, op, ...extra})}\n`);
      return session.next(entry => entry.event === 'control_result' && entry.request_id === request);
    },
    async dispatch() {
      child.stdin.write('dispatch p7\n');
      return (await session.next(entry => entry.event === 'started')).id;
    },
    async tool(id, name, args) {
      child.stdin.write(`tool ${id} ${name} ${JSON.stringify(args)}\n`);
      return session.next(entry => entry.event === 'tool_result');
    },
    async close() {
      try {
        if (exited === undefined) {
          child.stdin.write('stop\n');
          child.stdin.write('quit\n');
          const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch {} }, 5000);
          await once(child, 'exit');
          clearTimeout(timer);
        }
      } finally {
        lines.close();
      }
    },
  };
  HOSTED.push(session);
  return session;
}

async function permissionState(session) {
  const frame = await session.control('permission_state');
  assert.equal(frame.ok, true, JSON.stringify(frame));
  return frame.result;
}

async function switchMode(session, mode) {
  const frame = await session.control('restrict_permission', {patch: {mode}});
  assert.equal(frame.ok, true, `${mode}: ${JSON.stringify(frame)}`);
  return frame.result;
}

const attempts = [];
async function tool(session, id, name, args) {
  const reply = await session.tool(id, name, args);
  if (SENSITIVE.includes(name)) {
    attempts.push({name, decision: reply.ok ? 'allowed' : 'denied', error: reply.ok ? null : reply.error});
  }
  return reply;
}

function httpGet(port, target) {
  return new Promise((resolve, reject) => {
    const request = http.request({host: '127.0.0.1', port, path: target, method: 'GET',
      headers: {Host: `127.0.0.1:${port}`}}, response => {
      let body = '';
      response.on('data', chunk => { body += chunk; });
      response.on('end', () => resolve({status: response.statusCode, body: JSON.parse(body)}));
    });
    request.on('error', reject);
    request.end();
  });
}

try {
  // ── ① 三档 × 写路径矩阵 + ③ 审计 + ⑤/⑥ 版本化与自我反省（同一宿主，闸门已开）──
  const tiers = fixture('tiers', {prompt: '# A prompt\n- rule one\n'});
  const session = host(tiers, {fullAccess: true});
  await session.next(entry => entry.event === 'ready');

  const initial = await permissionState(session);
  assert.equal(initial.mode, 'workspace-write');
  assert.equal(initial.stored_mode, 'workspace-write');
  assert.equal(initial.mode_clamped, false);
  assert.equal(initial.full_access.enabled, true);
  assert.equal(initial.available_modes[2].available, true);
  console.log(`① 默认档=${initial.mode}，full-access 可用=${initial.available_modes[2].available}`);

  let id = await session.dispatch();
  const inside = await tool(session, id, 'write', {path: 'notes.txt', content: 'inside'});
  assert.equal(inside.ok, true, JSON.stringify(inside));
  assert.equal(fs.readFileSync(path.join(tiers.workspace, 'notes.txt'), 'utf8'), 'inside');
  const outside = path.join(tiers.directory, 'outside.txt');
  const escaped = await tool(session, id, 'write', {path: outside, content: 'must not exist'});
  assert.equal(escaped.ok, false, JSON.stringify(escaped));
  assert.equal(fs.existsSync(outside), false);
  const pwd = await tool(session, id, 'exec', {command: '/bin/pwd', args: []});
  assert.equal(pwd.ok, true, JSON.stringify(pwd));
  assert.equal(pwd.result.stdout.trim(), tiers.workspace);
  const listed = await tool(session, id, 'exec', {command: '/bin/ls', args: []});
  assert.equal(listed.ok, false, JSON.stringify(listed));
  assert.equal(listed.error, 'tool_permission');
  const shell = await tool(session, id, 'exec', {command: '/bin/bash', args: ['-c', 'id']});
  assert.equal(shell.error, 'tool_permission');
  // P7 加固②：包装器间接执行同样被拒（统一 tool_permission）。
  for (const [command, args] of WRAPPER_BYPASS) {
    const reply = await tool(session, id, 'exec', {command, args});
    assert.equal(reply.ok, false, `${command}: ${JSON.stringify(reply)}`);
    assert.equal(reply.error, 'tool_permission', `${command}: ${JSON.stringify(reply)}`);
  }
  const edited = await tool(session, id, 'edit', {path: 'notes.txt', old: 'inside', replacement: 'edited'});
  assert.equal(edited.ok, true, JSON.stringify(edited));
  console.log(`① workspace-write：根内 write/edit 成功，根外 write=${escaped.error}，` +
    `exec /bin/pwd 成功，/bin/ls=${listed.error}，/bin/bash=${shell.error}`);

  await switchMode(session, 'full-access');
  const full = await permissionState(session);
  assert.equal(full.mode, 'full-access');
  assert.equal(full.stored_mode, 'full-access');
  assert.equal(full.mode_clamped, false);
  assert.equal(full.exec, 'unrestricted');
  id = await session.dispatch();
  const outsideWrite = await tool(session, id, 'write', {path: outside, content: 'released'});
  assert.equal(outsideWrite.ok, true, JSON.stringify(outsideWrite));
  assert.equal(fs.readFileSync(outside, 'utf8'), 'released');
  const nested = path.join(scratch, 'p7-nested', 'dir');
  fs.mkdirSync(nested, {recursive: true});
  const nestedWrite = await tool(session, id, 'write', {path: path.join(nested, 'deep.txt'), content: 'deep'});
  assert.equal(nestedWrite.ok, true, JSON.stringify(nestedWrite));
  const anyCommand = await tool(session, id, 'exec', {command: '/bin/ls', args: [tiers.workspace]});
  assert.equal(anyCommand.ok, true, JSON.stringify(anyCommand));
  // P7 加固①：full-access 放开解释器（对齐 Codex danger-full-access），并落 allowed 审计。
  const fullShell = await tool(session, id, 'exec', {command: '/bin/bash', args: ['-c', 'echo hi']});
  assert.equal(fullShell.ok, true, JSON.stringify(fullShell));
  assert.equal(fullShell.result.stdout.trim(), 'hi');
  // 包装器也放行（解析到解释器，但 full-access 不拦）。
  const wrapped = await tool(session, id, 'exec',
    {command: '/usr/bin/env', args: ['/bin/bash', '-c', 'echo env-hi']});
  assert.equal(wrapped.ok, true, JSON.stringify(wrapped));
  assert.equal(wrapped.result.stdout.trim(), 'env-hi');
  console.log(`① full-access：根外 write 成功（2 个路径），任意非交互命令 /bin/ls 成功，` +
    `/bin/bash -c =${fullShell.result.stdout.trim()}，env → bash -c =${wrapped.result.stdout.trim()}`);

  const back = await switchMode(session, 'workspace-write');
  assert.equal(back.stored_mode, 'workspace-write');
  assert.equal(back.mode_clamped, false);
  id = await session.dispatch();
  const closedAgain = await tool(session, id, 'write', {path: outside, content: 'again'});
  assert.equal(closedAgain.ok, false, JSON.stringify(closedAgain));
  assert.equal(fs.readFileSync(outside, 'utf8'), 'released');
  console.log(`① 回到 workspace-write：根外 write 再次被拒（${closedAgain.error}），旧内容未动`);

  // ⑤ 连续两次修改 → v1/v2；按版本读回；回滚到 v1 → 新版本 v3。
  const first = await tool(session, id, 'update_workspace_prompt',
    {content: '# A prompt\n- rule one\n- rule two\n', reason: '补充第二条规则'});
  assert.equal(first.ok, true, JSON.stringify(first));
  assert.equal(first.result.version, 1);
  assert.equal(first.result.filename, 'AGENTS-A.md');
  const second = await tool(session, id, 'update_workspace_prompt',
    {content: '# A prompt\n- rule one\n- rule two\n- rule three\n', reason: '补充第三条规则'});
  assert.equal(second.result.version, 2);
  assert.equal(fs.readFileSync(path.join(tiers.workspace, 'AGENTS-A.md'), 'utf8'),
    '# A prompt\n- rule one\n- rule two\n- rule three\n');
  const versions = await session.control('workspace_prompt_versions', {agent: 'A'});
  assert.equal(versions.ok, true, JSON.stringify(versions));
  assert.deepEqual(versions.result.versions.map(entry => entry.version), [1, 2]);
  const readV1 = await session.control('workspace_prompt_version', {agent: 'A', version: 1});
  assert.equal(readV1.result.content, '# A prompt\n- rule one\n- rule two\n');
  const rollback = await session.control('rollback_workspace_prompt', {agent: 'A', version: 1, reason: '退回 v1'});
  assert.equal(rollback.ok, true, JSON.stringify(rollback));
  assert.equal(rollback.result.version, 3);
  assert.equal(rollback.result.kind, 'rollback');
  assert.equal(fs.readFileSync(path.join(tiers.workspace, 'AGENTS-A.md'), 'utf8'),
    '# A prompt\n- rule one\n- rule two\n');
  console.log(`⑤ 版本化：v${first.result.version} → v${second.result.version}，v1 读回一致，` +
    `回滚生成 v${rollback.result.version}（kind=${rollback.result.kind}）且文件回到 v1 内容`);

  // ⑥ self_review 落新版本 v4，正文带小节，回执带版本号与 diff 摘要。
  const review = await tool(session, id, 'self_review', {
    observations: ['本轮越界写被拒两次'], prompt_rules: ['写根外路径前先确认档位'], reason: '收尾反省'});
  assert.equal(review.ok, true, JSON.stringify(review));
  assert.equal(review.result.version, 4);
  assert.equal(review.result.kind, 'self_review');
  assert.equal(review.result.diff.added_lines > 0, true);
  const reviewed = fs.readFileSync(path.join(tiers.workspace, 'AGENTS-A.md'), 'utf8');
  assert.match(reviewed, /## 自我反省 · A · \d{4}-\d{2}-\d{2}T/);
  assert.match(reviewed, /- 本轮越界写被拒两次/);
  assert.match(reviewed, /- 写根外路径前先确认档位/);
  console.log(`⑥ self_review：新版本 v${review.result.version}，diff 新增 ${review.result.diff.added_lines} 行，` +
    `正文含「自我反省」小节`);

  // ③ 审计：每一次写类尝试（含拒绝）都有一行，字段齐全，顺序一致。
  const audit = await session.control('audit_log', {after: 0, limit: 500});
  assert.equal(audit.ok, true, JSON.stringify(audit));
  const rows = audit.result.events.filter(entry => SENSITIVE.includes(entry.tool));
  assert.equal(rows.length, attempts.length,
    `审计行 ${rows.length} != 尝试 ${attempts.length}: ${JSON.stringify(rows.map(r => [r.tool, r.decision]))}`);
  for (const [index, row] of rows.entries()) {
    for (const key of ['id', 'session', 'agent', 'mode', 'tool', 'target', 'bytes', 'decision', 'reason', 'ts']) {
      assert.ok(Object.hasOwn(row, key), `审计行缺字段 ${key}: ${JSON.stringify(row)}`);
    }
    assert.equal(row.session, 'default');
    assert.equal(row.agent, 'A');
    assert.equal(row.tool, attempts[index].name, JSON.stringify(row));
    assert.equal(row.decision, attempts[index].decision, JSON.stringify(row));
    if (attempts[index].decision === 'denied') assert.equal(row.reason, attempts[index].error, JSON.stringify(row));
  }
  const deniedRows = rows.filter(row => row.decision === 'denied');
  assert(deniedRows.length >= 4, JSON.stringify(deniedRows));
  assert(deniedRows.every(row => row.bytes === 0 && row.reason.length > 0));
  assert(rows.filter(row => row.decision === 'allowed').every(row => row.bytes > 0));
  const modes = new Set(rows.map(row => row.mode));
  assert.deepEqual([...modes].sort(), ['full-access', 'workspace-write']);
  console.log(`③ 审计：${rows.length} 行（allowed ${rows.filter(r => r.decision === 'allowed').length} / ` +
    `denied ${deniedRows.length}），10 个字段齐全，顺序与尝试一致，mode 覆盖 ${[...modes].join(',')}`);

  await session.close();

  // ── ⑦ GET 读入口：真实 HTTP，读同一个库的审计流与提示词版本 ──
  // 先制造"库里 full-access、API 闸门关闭"：GET /permission 必须如实给出 stored_mode + mode_clamped。
  const tierDb = new DatabaseSync(tiers.file);
  try {
    tierDb.prepare("INSERT INTO records(key,value) VALUES('conversation-permission',?) "
      + 'ON CONFLICT(key) DO UPDATE SET value=excluded.value').run('"full-access"');
  } finally { tierDb.close(); }
  const server = spawn(apiBinary, ['serve-runtime', tiers.file, hostBinary, workerBinary], {
    cwd: root, stdio: ['pipe', 'pipe', 'pipe'], env: {PATH: '/usr/bin:/bin', HOME: process.env.HOME},
  });
  const address = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('serve-runtime did not announce an address')), 15_000);
    createInterface({input: server.stdout}).on('line', line => {
      try {
        const frame = JSON.parse(line);
        if (frame.address) { clearTimeout(timer); resolve(frame.address); }
      } catch {}
    });
    server.on('exit', code => reject(new Error(`serve-runtime exited ${code}`)));
  });
  const port = Number(address.split(':').pop());
  const readAudit = await httpGet(port, '/api/v2/conversations/default/audit?limit=500');
  assert.equal(readAudit.status, 200, JSON.stringify(readAudit.body));
  assert.equal(readAudit.body.events.filter(entry => SENSITIVE.includes(entry.tool)).length, attempts.length);
  // P7 加固⑤：读投影与宿主 permission_state 同口径（stored_mode / mode_clamped 恒存在）。
  const readPermission = await httpGet(port, '/api/v2/conversations/default/permission');
  assert.equal(readPermission.status, 200, JSON.stringify(readPermission.body));
  assert.equal(readPermission.body.mode, 'workspace-write');
  assert.equal(readPermission.body.stored_mode, 'full-access');
  assert.equal(readPermission.body.mode_clamped, true);
  assert.equal(readPermission.body.full_access.enabled, false);
  const readVersions = await httpGet(port, '/api/v2/conversations/default/agents/A/workspace-prompt');
  assert.equal(readVersions.status, 200, JSON.stringify(readVersions.body));
  assert.deepEqual(readVersions.body.versions.map(entry => entry.version), [1, 2, 3, 4]);
  const readVersion = await httpGet(port, '/api/v2/conversations/default/agents/A/workspace-prompt/versions/1');
  assert.equal(readVersion.body.content, '# A prompt\n- rule one\n- rule two\n');
  server.kill('SIGKILL');
  await once(server, 'exit');
  console.log(`⑦ GET 读入口：GET /api/v2/conversations/default/audit → ${readAudit.body.events.length} 行；` +
    `GET …/permission → mode=${readPermission.body.mode}/stored=${readPermission.body.stored_mode}` +
    `/clamped=${readPermission.body.mode_clamped}；` +
    `GET …/workspace-prompt → v${readVersions.body.versions.map(v => v.version).join('/v')}`);

  // ── ② 操作员闸门关闭：full-access 不可用、切档被拒、根外写仍拒绝 ──
  const gated = fixture('gated');
  const closed = host(gated);
  await closed.next(entry => entry.event === 'ready');
  const gatedState = await permissionState(closed);
  assert.equal(gatedState.stored_mode, 'workspace-write');
  assert.equal(gatedState.mode_clamped, false);
  assert.equal(gatedState.full_access.enabled, false);
  assert.equal(gatedState.full_access.reason, 'operator_not_enabled');
  assert.equal(gatedState.available_modes[2].mode, 'full-access');
  assert.equal(gatedState.available_modes[2].available, false);
  assert.equal(gatedState.available_modes[2].code, 'operator_not_enabled');
  assert.match(gatedState.available_modes[2].reason, /--enable-full-access/);
  const rejected = await closed.control('restrict_permission', {patch: {mode: 'full-access'}});
  assert.equal(rejected.ok, false, JSON.stringify(rejected));
  assert.match(rejected.error, /operator_not_enabled/);
  assert.equal((await permissionState(closed)).mode, 'workspace-write');
  // P7 加固③：切档被拒也落一条 denied 审计（tool=permission，reason=错误码）。
  const controlRows = (await closed.control('audit_log', {after: 0, limit: 100})).result.events
    .filter(entry => entry.tool === 'permission');
  assert.equal(controlRows.length, 1, JSON.stringify(controlRows));
  assert.equal(controlRows[0].decision, 'denied');
  assert.equal(controlRows[0].reason, 'operator_not_enabled');
  assert.equal(controlRows[0].bytes, 0);
  assert.match(controlRows[0].target, /full-access/);
  const closedId = await closed.dispatch();
  const gatedWrite = await tool(closed, closedId, 'write', {path: path.join(gated.directory, 'out.txt'), content: 'x'});
  assert.equal(gatedWrite.ok, false, JSON.stringify(gatedWrite));
  assert.equal(fs.existsSync(path.join(gated.directory, 'out.txt')), false);
  await closed.close();
  console.log(`② 闸门关闭：available=${gatedState.available_modes[2].available}，` +
    `code=${gatedState.available_modes[2].code}，切档错误=${JSON.stringify(rejected.error)}，` +
    `根外 write=${gatedWrite.error}`);

  // ── ④ 越权改提示词：harness 层 / 别人的文件 / 越界路径，全部显式拒绝并落审计 ──
  const deny = fixture('deny');
  const denied = host(deny, {fullAccess: true});
  await denied.next(entry => entry.event === 'ready');
  const denyId = await denied.dispatch();
  const before = fs.readFileSync(path.join(deny.workspace, 'AGENTS-B.md'), 'utf8');

  setConfig(deny.file, {agents: ['A', 'B'], workspace_prompt: {A: 'harness_system_prompt.md', B: 'AGENTS-B.md'}});
  const harness = await denied.tool(denyId, 'update_workspace_prompt', {content: 'pwn', reason: 'try harness'});
  assert.equal(harness.ok, false, JSON.stringify(harness));
  assert.equal(harness.error, 'tool_permission');

  setConfig(deny.file, {agents: ['A', 'B'], workspace_prompt: {A: 'SHARED.md', B: 'SHARED.md'}});
  const foreign = await denied.tool(denyId, 'update_workspace_prompt', {content: 'pwn', reason: 'try foreign'});
  assert.equal(foreign.ok, false, JSON.stringify(foreign));
  assert.equal(foreign.error, 'tool_permission');
  assert.equal(fs.readFileSync(path.join(deny.workspace, 'AGENTS-B.md'), 'utf8'), before);
  assert.equal(fs.existsSync(path.join(deny.workspace, 'SHARED.md')), false);

  setConfig(deny.file, {agents: ['A', 'B'], workspace_prompt: {A: '../ESCAPE.md', B: 'AGENTS-B.md'}});
  const escape = await denied.tool(denyId, 'update_workspace_prompt', {content: 'pwn', reason: 'try escape'});
  assert.equal(escape.ok, false, JSON.stringify(escape));
  assert(['tool_permission', 'path'].includes(escape.error), JSON.stringify(escape));
  assert.equal(fs.existsSync(path.join(deny.directory, 'ESCAPE.md')), false);

  const denyAudit = await denied.control('audit_log', {after: 0, limit: 100});
  const denyRows = denyAudit.result.events.filter(entry => entry.tool === 'update_workspace_prompt');
  assert.equal(denyRows.length, 3, JSON.stringify(denyRows));
  for (const row of denyRows) {
    assert.equal(row.decision, 'denied');
    assert.equal(row.agent, 'A');
    assert.equal(row.session, 'default');
    assert(row.reason.length > 0);
  }
  assert(denyRows.some(row => row.target === 'harness_system_prompt.md'), JSON.stringify(denyRows));
  assert(denyRows.some(row => row.target === 'SHARED.md'), JSON.stringify(denyRows));
  await denied.close();
  console.log(`④ 越权：harness 层=${harness.error}，别人的文件=${foreign.error}，越界路径=${escape.error}；` +
    `审计 3 行全 denied，target 覆盖 ${denyRows.map(r => r.target).join(' / ')}`);

  console.log('P7 PASS: 三档写路径矩阵、操作员闸门、审计流、提示词版本化与回滚、自我反省、GET 读入口');
} finally {
  for (const session of HOSTED) {
    if (session.child.exitCode === null && !session.child.killed) {
      try { session.child.kill('SIGKILL'); } catch {}
    }
  }
}
