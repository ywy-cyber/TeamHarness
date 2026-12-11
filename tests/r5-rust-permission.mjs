// R5 会话权限的 Rust 宿主契约验收（P3 三档：read-only / workspace-write / full-access）。
//
// 自足性：Node 侧只用来建夹具库（建表、写 roster / 工具上限 / 会话与派发行），所有断言都只看
// Rust 宿主 `restrict_permission` 的 control 响应与库内事实；不拿现役 Node 的权限实现当 oracle
// （旧两态 `legacy` / `read-only` 已由 Rust `permission-policy` 取代）。
//
// 与 tests/p3-permission-tiers.mjs 的分工：P3 管三档 × 工具授予、available_modes 真枚举、
// 切档废止 claim/在途 worker、read-only 零副作用与工作区越界；本文件管 PATCH 严格性
// （含 `danger-full-access` 别名）、同档幂等、代次失配 `control_stop`、写失败整事务回滚、
// 切档事务在库内的落地效果（派发废止 / 会话打断 / 等待清理）与存储值往返。
//
// P7 口径：`full-access` 需要操作员闸门 `--enable-full-access`。主用例显式带该参数；
// 另起一组闸门关闭的宿主，覆盖 operator_not_enabled、切档（含别名）被拒零业务副作用、
// 拒绝审计行（tool=permission）与回落档位；`stored_mode`/`mode_clamped` 两种情形都断言。

import assert from 'node:assert/strict';
import {spawn, spawnSync} from 'node:child_process';
import {once} from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createInterface} from 'node:readline';
import {DatabaseSync} from 'node:sqlite';
import {fileURLToPath} from 'node:url';
import {Ledger} from '../src/infrastructure/ledger.mjs';
import {SqliteDispatch} from '../src/infrastructure/sqlite-dispatch.mjs';
import {Store} from '../src/infrastructure/store.mjs';

const root = fs.realpathSync(fileURLToPath(new URL('../', import.meta.url)));
const scratch = fs.mkdtempSync(path.join(root, 'tmp/r5-permission-'));
const build = process.env.CARGO_TARGET_DIR
  ? path.resolve(root, process.env.CARGO_TARGET_DIR)
  : path.join(scratch, 'build');
const cargo = process.env.CARGO || path.join(os.homedir(), '.cargo/bin/cargo');
const hostBinary = path.join(build, 'debug/teamharness-team-runtime-host');
const workerBinary = path.join(build, 'debug/teamharness-sqlite-manual-dispatch');
const modes = ['read-only', 'workspace-write', 'full-access'];
const toolset = ['read', 'write', 'edit', 'exec', 'team_task', 'view', 'bash'];
const hosted = [];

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

// 夹具：只在 Node 侧建表与播撒状态；断言不经过 Node 的权限实现。
function fixture(name = 'fixture') {
  const directory = path.join(scratch, name);
  fs.mkdirSync(directory, {recursive: true});
  const file = path.join(directory, 'default.manual-dispatch-fixture.sqlite');
  const store = new Store(file);
  try {
    store.put('fixture:rust-r4-recovery-team', 'fixture');
    store.put('fixture:rust-r4-candidate', true);
    store.put('fixture:rust-manual-dispatch', true);
    store.put('control:run-generation', 7);
    store.put('fixture:rust-r4-tool-policy:A', {tools: toolset});
    store.put('fixture:rust-r4-tool-policy:B', {tools: toolset});
    new SqliteDispatch(store);
    new Ledger(store, {teamId: 'fixture', participants: ['A', 'B']});
    for (const [id, status] of [['default', 'running'], ['task-1', 'pause_requested'],
      ['task-2', 'cancel_requested'], ['settled', 'idle']]) {
      store.put(`session:${id}`, {id, status, error: 'prior'});
    }
    // 只有 roster 内且状态为 running/waiting 的成员会被切档归位；Z 不在 roster，必须原样保留。
    store.database.exec(`INSERT INTO ledger_agent_state(team_id,agent,state,updated_at) VALUES
      ('fixture','A','running',1),('fixture','B','waiting',2),('fixture','Z','running',3);
      INSERT INTO ledger_agent_wait(team_id,agent,kind,ref_id,deadline) VALUES
      ('fixture','B','review','R-0001',${Date.now() + 3_600_000}),('fixture','Z','review','R-0002',${Date.now() + 3_600_000})`);
  } finally {
    store.close();
  }
  return file;
}

function host(file, {fullAccess = false} = {}) {
  // P7 操作员闸门：显式传 `--enable-full-access`（宿主会先取闸门再摘掉该参数）。
  const args = [file, workerBinary];
  if (fullAccess) args.push('--enable-full-access');
  const child = spawn(hostBinary, args, {
    cwd: root, stdio: ['pipe', 'pipe', 'pipe'],
    // 环境变量兜底也会开闸门，这里显式清空，保证"闸门关闭"用例真的关闭。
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
    if (index >= 0) {
      const [waiter] = waiters.splice(index, 1);
      waiter.resolve(value);
    } else {
      queue.push(value);
    }
  });
  child.on('exit', code => {
    exited = code;
    for (const waiter of waiters.splice(0)) waiter.reject(new Error(`host exited ${code}: ${stderr}`));
  });
  let sequence = 0;
  const session = {
    child,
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
      const request_id = `r5-${++sequence}`;
      child.stdin.write(`${JSON.stringify({request_id, op, ...extra})}\n`);
      return session.next(entry => entry.event === 'control_result' && entry.request_id === request_id);
    },
    async close() {
      lines.close();
      try {
        if (exited === undefined) {
          child.stdin.end();
          const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch {} }, 5000);
          await once(child, 'exit');
          clearTimeout(timer);
        }
      } finally {
        assert.equal(exited, 0, stderr);
      }
    },
  };
  hosted.push(session);
  return session;
}

const patch = (session, value) => session.control('restrict_permission', {patch: value});
const permissionState = async session => {
  const frame = await session.control('permission_state');
  assert.equal(frame.ok, true, JSON.stringify(frame));
  return frame.result;
};

function snapshot(file) {
  const db = new DatabaseSync(file, {readOnly: true});
  try {
    const rows = sql => db.prepare(sql).all().map(row => ({...row}));
    const record = key => db.prepare('SELECT value FROM records WHERE key=?').get(key)?.value ?? null;
    return {
      permission: record('conversation-permission'),
      generation: record('control:run-generation'),
      sessions: rows("SELECT key,value FROM records WHERE substr(key,1,8)='session:' ORDER BY key"),
      dispatch: rows('SELECT id,generation,agent,status FROM team_dispatch ORDER BY id'),
      states: rows('SELECT agent,state FROM ledger_agent_state ORDER BY agent'),
      waits: rows('SELECT agent,kind FROM ledger_agent_wait ORDER BY agent'),
    };
  } finally {
    db.close();
  }
}

// 外部改库（模拟运维/并发写）：busy_timeout 只影响这条测试自己的连接。
function mutate(file, sql) {
  const db = new DatabaseSync(file);
  try {
    db.exec('PRAGMA busy_timeout=5000');
    db.exec(sql);
  } finally {
    db.close();
  }
}

try {
  const file = fixture();
  const session = host(file, {fullAccess: true});
  await session.next(entry => entry.event === 'ready');

  // ① 未设置档位 = 缺省 workspace-write，不是旧两态里的 legacy/只读。
  assert.equal(snapshot(file).permission, null);
  const initial = await permissionState(session);
  assert.equal(initial.mode, 'workspace-write');
  assert.equal(initial.stored_mode, 'workspace-write');
  assert.equal(initial.mode_clamped, false);
  assert.equal(initial.default_mode, 'workspace-write');
  assert.equal(initial.approval_policy, 'not_implemented');
  assert.equal(initial.exec, 'whitelist');
  assert.deepEqual(initial.available_modes.map(entry => entry.mode), modes);
  // 闸门开启（--enable-full-access）：三档全部可选，full-access 不再带 operator_not_enabled。
  assert.equal(initial.full_access.enabled, true);
  assert.equal(initial.full_access.reason, null);
  assert.equal(initial.full_access.enable, '--enable-full-access');
  assert.equal(initial.full_access.environment, 'TEAMHARNESS_ENABLE_FULL_ACCESS');
  for (const entry of initial.available_modes) {
    assert.equal(entry.available, true, JSON.stringify(entry));
    assert.equal(entry.code, 'available', JSON.stringify(entry));
    assert.equal(typeof entry.reason, 'string');
    assert(entry.reason.length > 0);
  }
  assert.equal(initial.available_modes[2].mode, 'full-access');
  assert.equal(initial.available_modes[2].code, 'available');
  assert.deepEqual(initial.granted_tools, ['read', 'write', 'edit', 'exec', 'team_task', 'view']);
  assert(!initial.available_modes.some(entry => entry.mode === 'legacy'));

  // ② PATCH 严格性：只认三档字面量且必须恰好一个 mode 字段；旧两态 legacy 已被取代。
  const untouched = snapshot(file);
  for (const invalid of [{mode: 'legacy'}, {mode: 'workspace'}, {mode: 'danger'},
    {mode: 'read-only', extra: true}, {}, {mode: 1}, {mode: null}, null, 'read-only']) {
    const frame = await patch(session, invalid);
    assert.equal(frame.ok, false, `${JSON.stringify(invalid)}: ${JSON.stringify(frame)}`);
    assert.match(frame.error, /^permission: 仅支持 read-only、workspace-write、full-access/);
    assert.equal(frame.result, undefined);
  }
  assert.deepEqual(snapshot(file), untouched);

  // ③ `danger-full-access` 是 full-access 的别名，存储写回规范名。
  const alias = await patch(session, {mode: 'danger-full-access'});
  assert.equal(alias.ok, true, JSON.stringify(alias));
  assert.equal(alias.result.mode, 'full-access');
  assert.equal(alias.result.previous, 'workspace-write');
  assert.equal(alias.result.changed, true);
  assert.equal(alias.result.event, 'permission_restricted');
  assert.equal(alias.result.generation, 8);
  // 闸门已开：别名落地后 exec 不再是白名单，宿主自报 full-access enabled。
  assert.equal(alias.result.exec, 'unrestricted');
  assert.equal(alias.result.full_access.enabled, true);
  assert.equal(alias.result.available_modes[2].available, true);
  assert.equal(snapshot(file).permission, '"full-access"');
  assert.equal(snapshot(file).generation, '8');

  // ④ 同档 PATCH 幂等：changed=false，不推进代次、不写库。
  const steady = snapshot(file);
  const noop = await patch(session, {mode: 'full-access'});
  assert.equal(noop.ok, true, JSON.stringify(noop));
  assert.equal(noop.result.changed, false);
  assert.equal(noop.result.mode, 'full-access');
  assert.equal(noop.result.previous, 'full-access');
  assert.equal(noop.result.generation, 8);
  assert.deepEqual(snapshot(file), steady);

  // ⑤ 代次失配：库内代次被抢先推进时拒绝切档（control_stop），档位与代次都不动。
  mutate(file, "UPDATE records SET value='999' WHERE key='control:run-generation'");
  const stale = await patch(session, {mode: 'read-only'});
  assert.equal(stale.ok, false, JSON.stringify(stale));
  assert.equal(stale.error, 'control_stop');
  assert.equal(snapshot(file).permission, '"full-access"');
  mutate(file, "UPDATE records SET value='8' WHERE key='control:run-generation'");

  // ⑥ 写失败整事务回滚：前序更新（代次/派发/会话/等待/成员状态）一并回滚。
  for (const [injection, expected] of [
    ["SELECT RAISE(ABORT,'fixture failure');", /fixture failure/],
    ['SELECT RAISE(IGNORE);', /affected zero rows/],
  ]) {
    mutate(file, `CREATE TRIGGER permission_failure BEFORE INSERT ON records
      WHEN NEW.key='conversation-permission' BEGIN ${injection} END`);
    try {
      const before = snapshot(file);
      const failed = await patch(session, {mode: 'read-only'});
      assert.equal(failed.ok, false, JSON.stringify(failed));
      assert.match(failed.error, expected);
      assert.deepEqual(snapshot(file), before);
    } finally {
      mutate(file, 'DROP TRIGGER IF EXISTS permission_failure');
    }
  }

  // 后灌当前代次的派发，验证切档在同一事务内废止 pending/claimed。
  const writer = new Store(file);
  try {
    const dispatch = new SqliteDispatch(writer);
    dispatch.enqueue(8, 'A', {});
    dispatch.claim(dispatch.enqueue(8, 'B', {}), 8);
  } finally {
    writer.close();
  }
  assert.deepEqual(snapshot(file).dispatch.map(row => row.status), ['pending', 'claimed']);

  // ⑦ 切档事务的库内落地效果：代次 +1、派发废止、运行中会话打断、等待清理、成员归位。
  const before = snapshot(file);
  const cutover = await patch(session, {mode: 'read-only'});
  assert.equal(cutover.ok, true, JSON.stringify(cutover));
  assert.equal(cutover.result.mode, 'read-only');
  assert.equal(cutover.result.changed, true);
  assert.equal(cutover.result.generation, 9);
  assert.deepEqual(cutover.result.granted_tools, ['read', 'team_task', 'view']);
  assert.deepEqual(cutover.result.denied_tools.filter(entry => entry.code === 'mode').map(entry => entry.tool),
    ['write', 'edit', 'exec', 'update_workspace_prompt', 'self_review', 'bash']);

  const after = snapshot(file);
  assert.equal(after.permission, '"read-only"');
  assert.equal(after.generation, '9');
  assert.deepEqual(after.dispatch.map(row => row.status), ['discarded', 'discarded']);
  const statuses = Object.fromEntries(after.sessions.map(({key, value}) => [key, JSON.parse(value)]));
  assert.equal(statuses['session:default'].status, 'interrupted');
  assert.equal(statuses['session:task-1'].status, 'interrupted');
  assert.equal(statuses['session:task-2'].status, 'interrupted');
  assert.equal(statuses['session:settled'].status, 'idle');
  assert.match(statuses['session:default'].error, /用户切换会话权限档位$/);
  assert.equal(statuses['session:settled'].error, 'prior');
  // 只有 roster 内成员被归位；Z 不在 roster，状态与等待原样保留。
  assert.deepEqual(after.states, [{agent: 'A', state: 'idle'}, {agent: 'B', state: 'idle'},
    {agent: 'Z', state: 'running'}]);
  assert.deepEqual(after.waits, [{agent: 'Z', kind: 'review'}]);

  // ⑧ 只读档下三档枚举仍在，只是当前档切到了 read-only。
  const readonly = await permissionState(session);
  assert.equal(readonly.mode, 'read-only');
  assert.equal(readonly.stored_mode, 'read-only');
  assert.equal(readonly.mode_clamped, false);
  assert.deepEqual(readonly.available_modes.map(entry => entry.mode), modes);

  // ⑨ 存储值往返：重开宿主仍读回 read-only，不因"键存在"推断。
  await session.close();
  assert.equal(before.generation, '8');
  const reopened = host(file, {fullAccess: true});
  await reopened.next(entry => entry.event === 'ready');
  const restored = await permissionState(reopened);
  assert.equal(restored.mode, 'read-only');
  assert.deepEqual(restored.granted_tools, ['read', 'team_task', 'view']);
  assert.equal(restored.available_modes[2].available, true);
  await reopened.close();

  // ⑩ 操作员闸门关闭（P7 口径）：full-access 不可用 + operator_not_enabled，切档（含别名）被拒且库内不动；
  //    库内残留 full-access 时，实际执行档回落到 workspace-write（存储值不动，exec 回到白名单）。
  const gatedFile = fixture('gated');
  const gated = host(gatedFile);
  await gated.next(entry => entry.event === 'ready');
  const closedState = await permissionState(gated);
  assert.equal(closedState.mode, 'workspace-write');
  assert.equal(closedState.stored_mode, 'workspace-write');
  assert.equal(closedState.mode_clamped, false);
  assert.equal(closedState.full_access.enabled, false);
  assert.equal(closedState.full_access.reason, 'operator_not_enabled');
  assert.equal(closedState.full_access.enable, '--enable-full-access');
  assert.equal(closedState.full_access.environment, 'TEAMHARNESS_ENABLE_FULL_ACCESS');
  assert.deepEqual(closedState.available_modes.map(entry => entry.mode), modes);
  const closedFull = closedState.available_modes.find(entry => entry.mode === 'full-access');
  assert.equal(closedFull.available, false, JSON.stringify(closedFull));
  assert.equal(closedFull.code, 'operator_not_enabled', JSON.stringify(closedFull));
  assert.match(closedFull.reason, /--enable-full-access/);
  assert.equal(closedState.available_modes[0].available, true);
  assert.equal(closedState.available_modes[1].available, true);
  assert.equal(closedState.exec, 'whitelist');

  const gatedBefore = snapshot(gatedFile);
  for (const mode of ['full-access', 'danger-full-access']) {
    const rejected = await patch(gated, {mode});
    assert.equal(rejected.ok, false, `${mode}: ${JSON.stringify(rejected)}`);
    assert.match(rejected.error, /^permission: full-access 需要操作员显式启用（operator_not_enabled）$/,
      `${mode}: ${JSON.stringify(rejected)}`);
    assert.equal(rejected.result, undefined);
  }
  // 拒绝必须零业务副作用：档位、代次、派发、会话、成员状态全不动，也不写 conversation-permission；
  // 唯一新增的是拒绝审计行（P7 加固③：切档被拒也落 decision=denied）。
  assert.deepEqual(snapshot(gatedFile), gatedBefore);
  assert.equal(gatedBefore.permission, null);
  assert.equal(gatedBefore.generation, '7');
  assert.equal((await permissionState(gated)).mode, 'workspace-write');
  const denialAudit = (await gated.control('audit_log', {after: 0, limit: 100})).result.events
    .filter(entry => entry.tool === 'permission');
  assert.equal(denialAudit.length, 2, JSON.stringify(denialAudit));
  for (const row of denialAudit) {
    assert.equal(row.decision, 'denied');
    assert.equal(row.reason, 'operator_not_enabled', JSON.stringify(row));
    assert.equal(row.bytes, 0);
    assert.equal(row.mode, 'workspace-write');
    assert.match(row.target, /full-access|danger-full-access/);
  }
  await gated.close();

  mutate(gatedFile, `INSERT INTO records(key,value) VALUES('conversation-permission','"full-access"')
    ON CONFLICT(key) DO UPDATE SET value=excluded.value`);
  const clamped = host(gatedFile);
  await clamped.next(entry => entry.event === 'ready');
  const clampedState = await permissionState(clamped);
  // 存储值仍是 full-access，但实际执行档回落为 workspace-write：exec 回到白名单、档位不可选。
  assert.equal(clampedState.mode, 'workspace-write');
  // P7 加固⑤：库里存着 full-access、闸门关着，两个字段必须把"回落"讲清楚。
  assert.equal(clampedState.stored_mode, 'full-access');
  assert.equal(clampedState.mode_clamped, true);
  assert.equal(clampedState.exec, 'whitelist');
  assert.equal(clampedState.full_access.enabled, false);
  assert.equal(clampedState.full_access.reason, 'operator_not_enabled');
  assert.equal(clampedState.available_modes[2].available, false);
  assert.equal(clampedState.available_modes[2].code, 'operator_not_enabled');
  assert.deepEqual(clampedState.granted_tools, ['read', 'write', 'edit', 'exec', 'team_task', 'view']);
  assert.equal(snapshot(gatedFile).permission, '"full-access"');
  await clamped.close();

  console.log('R5 permission PASS: 3-tier patch strictness + alias, no-op idempotency, stale epoch, '
    + 'atomic rollback (abort/ignore), transactional cutover effects, durable reopen, '
    + 'closed-gate rejection (alias too) with audited denial, full-access clamp with stored_mode/mode_clamped');
} finally {
  for (const session of hosted) {
    if (session.child.exitCode === null && !session.child.killed) {
      try { session.child.kill('SIGKILL'); } catch {}
    }
  }
  fs.rmSync(scratch, {recursive: true, force: true});
}
