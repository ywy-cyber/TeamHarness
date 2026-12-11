import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {fileURLToPath} from 'node:url';

const root = fs.realpathSync(fileURLToPath(new URL('../../', import.meta.url)));
const source = process.env.G106_FIXTURE;
assert(source && path.dirname(source) === path.join(root, 'tmp') && /^r6-rollback-[A-Za-z0-9]+$/.test(path.basename(source)),
  'Set G106_FIXTURE to the absolute completed G106 launcher workspace under project tmp/');
assert.equal(source, fs.realpathSync(source));
const report = JSON.parse(fs.readFileSync(path.join(source, 'unified-report.json'), 'utf8'));
assert.deepEqual(report.failures, []);
assert.deepEqual(report.launcher.phases.map(({mode, exited}) => [mode, exited]),
  [['node', true], ['rust', true], ['node', true]]);
const leaf = 'root.manual-dispatch-fixture.sqlite';
const original = path.join(source, 'candidate.r5-runtime', leaf);
const saved = fs.readdirSync(`${original}.conversations`).filter(name => name.endsWith('.sqlite')).sort();
assert.equal(saved.length, 2);
const secret = 'synthetic-body-not-audit-output';

function fixture(t) {
  const temp = fs.mkdtempSync(path.join(root, 'tmp/cutover-audit-'));
  t.after(() => fs.rmSync(temp, {recursive: true, force: true}));
  const main = path.join(temp, leaf);
  fs.mkdirSync(`${main}.conversations`);
  const files = [main, ...saved.map(name => path.join(`${main}.conversations`, name))];
  for (const [index, target] of files.entries()) {
    const file = index === 0 ? original : path.join(`${original}.conversations`, saved[index - 1]);
    const stat = fs.lstatSync(file);
    assert(stat.isFile() && stat.nlink === 1 && fs.realpathSync(file) === file);
    assert(['-wal', '-shm', '-journal'].every(suffix => !fs.existsSync(file + suffix)));
    fs.copyFileSync(file, target);
  }
  return {main, files};
}

function audit(main, status) {
  const result = spawnSync(process.execPath, ['src/interfaces/cli/main.mjs', 'maintenance', 'cutover-audit', '--db', main],
    {cwd: root, encoding: 'utf8', timeout: 10_000, env: {...process.env, NODE_NO_WARNINGS: '1'}});
  assert.ifError(result.error);
  assert.equal(result.status, status, `${result.stdout}\n${result.stderr}`);
  assert(!result.stdout.includes(secret) && !result.stderr.includes(secret));
  const output = status === 1 ? result.stderr : result.stdout;
  return JSON.parse(output);
}

function snapshot(main, files) {
  return [...fs.readdirSync(path.dirname(main)), ...fs.readdirSync(`${main}.conversations`), ...files.map(file => {
    const stat = fs.statSync(file, {bigint: true});
    return [stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs, createHash('sha256').update(fs.readFileSync(file)).digest('hex')];
  })];
}

function modify(file, setup) {
  const db = new DatabaseSync(file);
  try { setup(db); }
  finally { db.close(); }
}

test('G106 three-library baseline is ready and audit leaves all bytes and sidecars unchanged', () => {
  const files = [original, ...saved.map(name => path.join(`${original}.conversations`, name))];
  const before = snapshot(original, files);
  const result = audit(original, 0);
  assert(result.ready);
  assert.equal(result.sessions.length, 3);
  assert.deepEqual(result.sessions.map(({identity}) => identity.replace(':', '-')).sort(),
    report.sessions.map(({identity}) => identity).sort());
  assert.deepEqual(result.sessions.map(({dispatch}) => dispatch.discarded).sort(), [1, 2, 3]);
  assert.deepEqual(snapshot(original, files), before);
});

test('pending, claimed, needs_check, due/future waits, running work and unresolved tools reject across three stores', t => {
  const {main, files} = fixture(t);
  modify(files[0], db => {
    const query = db.prepare('INSERT INTO team_dispatch(generation,agent,context,status,claimant_pid) VALUES (?,?,?,?,?)');
    query.run(0, 'A', JSON.stringify({note: secret}), 'pending', null);
    query.run(0, 'B', '{}', 'claimed', 123);
    db.prepare('INSERT INTO records(key,value) VALUES(?,?)').run('task:fixture-running', JSON.stringify({status: 'running'}));
  });
  modify(files[1], db => {
    db.exec(`INSERT INTO team_dispatch(generation,agent,context,status) VALUES (0,'B','{}','needs_check');
      INSERT INTO ledger_agent_state(team_id,agent,state,updated_at) VALUES ('other-audit-team','B','running',1);`);
    const wait = db.prepare("INSERT INTO ledger_agent_wait(team_id,agent,kind,ref_id,deadline) VALUES ('other-audit-team',?,'review',?,?)");
    wait.run('A', secret, Date.now() - 60_000);
    wait.run('B', secret, Date.now() + 60_000);
  });
  modify(files[2], db => {
    const insert = db.prepare('INSERT INTO records(key,value) VALUES (?,?)');
    insert.run('session:fixture-running', JSON.stringify({status: 'running', messages: [secret], pendingTools: []}));
    insert.run('session:fixture-unknown', JSON.stringify({status: 'unknown', pendingTools: [{body: secret}]}));
  });
  const before = snapshot(main, files);
  const result = audit(main, 2);
  assert.equal(result.ready, false);
  assert.deepEqual(result.sessions[0].blockers, {dispatch_claimed: 1, dispatch_pending: 1, task_not_quiescent: 1});
  assert.deepEqual(result.sessions[1].blockers, {dispatch_needs_check: 1, agent_not_idle: 1, wait_deadline: 2});
  assert.deepEqual([result.sessions[1].wait.due, result.sessions[1].wait.future], [1, 1]);
  assert.deepEqual(result.sessions[2].blockers, {run_not_quiescent: 2, run_pending_tools: 1});
  assert.deepEqual(snapshot(main, files), before);
});

test('rejects actual nonempty WAL without reading it or touching SQLite sidecars', t => {
  const {main, files} = fixture(t);
  const db = new DatabaseSync(files[2]);
  try {
    db.exec("PRAGMA journal_mode=WAL; INSERT INTO team_dispatch(generation,agent,context,status) VALUES(0,'C','{}','pending')");
    assert(fs.statSync(`${files[2]}-wal`).size > 0);
    const artifacts = [...files, `${files[2]}-wal`, `${files[2]}-shm`];
    const before = snapshot(main, artifacts);
    assert.equal(audit(main, 1).error, 'cutover_sidecar');
    assert.deepEqual(snapshot(main, artifacts), before);
  } finally { db.close(); }
});

test('rejects unregistered, missing, symlinked and hardlinked saved files', t => {
  const {main, files} = fixture(t);
  const spare = `${main}.conversations/unregistered.sqlite`;
  fs.copyFileSync(files[2], spare);
  assert.equal(audit(main, 1).error, 'cutover_catalog');
  fs.unlinkSync(spare);
  const original = `${files[1]}.fixture-original`;
  fs.renameSync(files[1], original);
  assert.equal(audit(main, 1).error, 'cutover_path');
  fs.symlinkSync(original, files[1]);
  assert.equal(audit(main, 1).error, 'cutover_path');
  fs.unlinkSync(files[1]);
  fs.linkSync(original, files[1]);
  assert.equal(audit(main, 1).error, 'cutover_path');
});
