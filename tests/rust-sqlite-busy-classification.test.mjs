// 忙锁归因回归（rollback journal 库）：worker 的 context reader 读到瞬时写锁时必须
// 有界等待或抛 `runtime_busy`，绝不能把锁错误折成 `tool_permission`。
//
// 背景：会话宿主写库与 worker 只读连接并发时，rollback 库的 `BEGIN EXCLUSIVE` 会挡住
// 读者；旧代码 `isCurrent()` 用 `catch { return false; }` 把锁错误判成权限失败。
// 本测试用独立持有进程制造读锁阻塞，零外网、只碰 tmp/ 隔离目录。
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {fileURLToPath} from 'node:url';
import {isBusyError, openContextReader} from '../src/prototypes/team-runtime-host/context.mjs';

const project = fs.realpathSync(fileURLToPath(new URL('../', import.meta.url)));
const tmp = fs.realpathSync(path.join(project, 'tmp'));

function fixture(directory, name) {
  const file = path.join(directory, `${name}.manual-dispatch-fixture.sqlite`);
  const db = new DatabaseSync(file);
  try {
    db.exec(`PRAGMA journal_mode=DELETE;
      CREATE TABLE records(key TEXT PRIMARY KEY, value TEXT);
      CREATE TABLE ledger_roster(team_id TEXT, agent TEXT, active INTEGER);
      CREATE TABLE team_dispatch(id INTEGER PRIMARY KEY, generation INTEGER, agent TEXT,
        context TEXT, claimant_pid INTEGER, status TEXT);
      INSERT INTO records VALUES ('fixture:rust-r4-recovery-team','"fixture"');
      INSERT INTO records VALUES ('control:run-generation','7');
      INSERT INTO records VALUES ('fixture:rust-r4-tool-policy:A','{"tools":["fixture_probe"]}');
      INSERT INTO ledger_roster VALUES ('fixture','A',1);
      INSERT INTO team_dispatch VALUES (1,7,'A','{}',42,'claimed');`);
  } finally { db.close(); }
  return file;
}

// 独立进程持有 `BEGIN EXCLUSIVE`（rollback journal 下会挡读），到点自动 COMMIT。
async function holdExclusive(file, holdMs) {
  const child = spawn(process.execPath, ['--input-type=module', '-e', `
    import {DatabaseSync} from 'node:sqlite';
    const db = new DatabaseSync(${JSON.stringify(file)});
    db.exec('PRAGMA busy_timeout=5000');
    db.exec('BEGIN EXCLUSIVE');
    process.stdout.write('locked\\n');
    await new Promise(resolve => setTimeout(resolve, ${holdMs}));
    db.exec('COMMIT');
    db.close();
  `], {stdio: ['ignore', 'pipe', 'inherit']});
  const exited = new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', code => resolve(code));
  });
  let output = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', chunk => { output += chunk; });
  const deadline = Date.now() + 10_000;
  while (!output.includes('locked')) {
    if (child.exitCode !== null) throw new Error('锁持有进程提前退出');
    if (Date.now() > deadline) throw new Error(`锁持有进程未就绪: ${output}`);
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  return {exited, kill: () => child.kill('SIGKILL')};
}

test('rollback 库瞬时读锁：reader 等待后返回同一 scope，不判权限失败', async () => {
  const directory = fs.mkdtempSync(path.join(tmp, 'rust-sqlite-busy-'));
  const file = fixture(directory, 'waits');
  const reader = openContextReader(file, {id: 1, generation: 7, owner: 42});
  try {
    const snapshot = JSON.stringify(reader.readToolScope());
    const holder = await holdExclusive(file, 600);
    try {
      assert.equal(JSON.stringify(reader.readToolScope()), snapshot);
    } finally {
      await holder.exited;
    }
  } finally {
    reader.close();
    fs.rmSync(directory, {recursive: true, force: true});
  }
});

test('rollback 库长读锁：超时抛 runtime_busy，绝不抛 tool_permission', async () => {
  const directory = fs.mkdtempSync(path.join(tmp, 'rust-sqlite-busy-'));
  const file = fixture(directory, 'timeout');
  const reader = openContextReader(file, {id: 1, generation: 7, owner: 42});
  const holder = await holdExclusive(file, 6_000);
  try {
    assert.throws(() => reader.readToolScope(), error => {
      assert.equal(error.code, 'runtime_busy');
      assert.equal(isBusyError(error), true);
      assert.notEqual(error.code, 'tool_permission');
      assert.doesNotMatch(String(error.message), /tool_permission/);
      return true;
    });
  } finally {
    holder.kill();
    await holder.exited;
    reader.close();
    fs.rmSync(directory, {recursive: true, force: true});
  }
});
