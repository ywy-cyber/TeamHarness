import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {backup, DatabaseSync} from 'node:sqlite';
import {Ledger} from '../src/infrastructure/ledger.mjs';
import {SqliteDispatch} from '../src/infrastructure/sqlite-dispatch.mjs';
import {Store} from '../src/infrastructure/store.mjs';
import {Trace} from '../src/infrastructure/trace.mjs';

const conversation = 'ba745b17-a614-4c1c-a3f8-33e379d93cbe';
const run = '6294426f-08c7-4d58-a30c-c6a857c3906d';
const runKey = `session:${run}`;
const laterKey = 'session:92bbff93-2563-42b4-a2e7-14e7bd297492';
const marker = 'synthetic smoke-test marker';
const text = (role, value) => ({role, content: [{type: 'text', text: value}]});

export async function maintenanceTests(stage, test, directory, root) {
  if (!['maintenance', 'all'].includes(stage)) return;
  await test('维护 CLI：固定 ID 和追加正文不能通过完整指纹校验', () => {
    const mainPath = path.join(directory, 'maintenance.sqlite');
    const main = new Store(mainPath);
    main.put(`conversation:${conversation}`, {id: conversation, title: '验收 · 百智云浏览器'});
    main.close();
    const target = path.join(`${mainPath}.conversations`, `${conversation}.sqlite`);
    const store = new Store(target);
    const ledger = new Ledger(store, {participants: ['DeepSeek-A']});
    new SqliteDispatch(store);
    const trace = new Trace(store);
    trace.initialize();
    ledger.userBroadcast({text: `reply with ${marker}`, targets: ['DeepSeek-A']});
    ledger.appendMessage({kind: 'speech', source: 'DeepSeek-A', targets: [], text: marker});
    ledger.userBroadcast({text: 'later work', targets: ['DeepSeek-A']});
    ledger.putAgentState('DeepSeek-A', {chat_cursor: 3, inbox_cursor: 2});
    store.put('team-broadcast-seen:DeepSeek-A', 3);
    store.put(runKey, {id: run, actor: 'DeepSeek-A', status: 'ended', pendingTools: [],
      messages: [text('user', `reply with ${marker}`), text('assistant', marker)]});
    store.put(laterKey, {status: 'ended', messages: [text('user', marker), text('assistant', 'later result')]});
    trace.append({run_id: run, kind: 'run_started', at: 1});
    trace.append({run_id: run, kind: 'run_finished', at: 2});
    trace.append({run_id: 'later', kind: 'run_started', at: 3});
    store.close();

    const invoke = (...flags) => spawnSync(process.execPath, [
      path.join(root, 'src/interfaces/cli/main.mjs'),
      'maintenance', 'remove-baizhi-browser-smoke', '--db', mainPath, ...flags,
    ], {encoding: 'utf8', timeout: 5000});
    const read = (filename, readOnly, action) => {
      const database = new DatabaseSync(filename, {readOnly});
      try { return action(database); } finally { database.close(); }
    };
    const snapshot = () => read(target, true, database => {
      const tables = ['ledger_message', 'stream', 'ledger_search',
        'runtime_trace', 'records', 'ledger_agent_state', 'ledger_counter', 'sqlite_sequence', 'team_dispatch'];
      return tables.map(table => database.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all());
    });
    for (const id of ['M-0001', 'M-0002']) {
      read(target, false, database => database.prepare(
        "UPDATE ledger_message SET body=body || ' ordinary fixture text' WHERE id=?").run(id));
      const before = snapshot();
      for (const args of [[], ['--apply']]) {
        const result = invoke(...args);
        assert.equal(result.status, 1, result.stderr);
        assert.match(result.stderr, /maintenance_mismatch.*完整正文指纹/);
        assert.equal(result.stdout, '');
        assert.deepEqual(snapshot(), before);
      }
    }
  });

  const evidence = process.env.TEAMHARNESS_MAINTENANCE_EVIDENCE_DB;
  if (stage !== 'maintenance' || !evidence) return;
  await test('维护 CLI：原证据隔离副本的预览、改文拒绝、回滚及精确清理', async () => {
    const scratch = fs.mkdtempSync(path.join(directory, 'private-'));
    const mainPath = path.join(scratch, 'maintenance.sqlite');
    const main = new Store(mainPath);
    main.put(`conversation:${conversation}`, {id: conversation, title: '验收 · 百智云浏览器'});
    main.close();
    const target = path.join(`${mainPath}.conversations`, `${conversation}.sqlite`);
    fs.mkdirSync(path.dirname(target));
    const read = (filename, readOnly, action) => {
      const database = new DatabaseSync(filename, {readOnly});
      try { return action(database); } finally { database.close(); }
    };
    const invoke = (...flags) => spawnSync(process.execPath, [
      path.join(root, 'src/interfaces/cli/main.mjs'),
      'maintenance', 'remove-baizhi-browser-smoke', '--db', mainPath, ...flags,
    ], {encoding: 'utf8', timeout: 5000});
    const fingerprint = (retained = false) => read(target, true, database => {
      const filters = {ledger_message: 'seq>2', stream: 'seq>2', ledger_search: 'rowid>2',
        runtime_trace: 'seq>2', records: `key!='${runKey}'`};
      const tables = database.prepare(`SELECT name FROM sqlite_schema WHERE type='table'
        AND name NOT LIKE 'ledger_search_%' ORDER BY name`).all();
      const hash = createHash('sha256');
      for (const {name} of tables) {
        const where = retained && filters[name] ? ` WHERE ${filters[name]}` : '';
        const identifier = `"${name.replaceAll('"', '""')}"`;
        for (const row of database.prepare(`SELECT rowid,* FROM ${identifier}${where} ORDER BY rowid`).iterate()) {
          hash.update(JSON.stringify([name, row]));
        }
      }
      return hash.digest('hex');
    });
    try {
      const original = new DatabaseSync(evidence, {readOnly: true});
      try { await backup(original, target); } finally { original.close(); }
      const before = fingerprint();
      const retained = fingerprint(true);
      const preview = invoke();
      assert.equal(preview.status, 0, preview.stderr);
      assert.deepEqual(JSON.parse(preview.stdout), {mode: 'preview', conversation,
        messages: ['M-0001', 'M-0002'], stream: [1, 2], index: [1, 2], run, trace: [1, 2]});
      assert.equal(fingerprint(), before);

      for (const id of ['M-0001', 'M-0002']) {
        read(target, false, database => database.prepare(
          "UPDATE ledger_message SET body=body || ' ordinary fixture text' WHERE id=?").run(id));
        const altered = fingerprint();
        const rejected = invoke('--apply');
        assert.equal(rejected.status, 1, rejected.stderr);
        assert.match(rejected.stderr, /maintenance_mismatch.*完整正文指纹/);
        assert.equal(fingerprint(), altered);
        read(target, false, database => database.prepare(
          'UPDATE ledger_message SET body=substr(body,1,length(body)-?) WHERE id=?').run(' ordinary fixture text'.length, id));
        assert.equal(fingerprint(), before);
      }

      read(target, false, database => database.prepare(`UPDATE records SET value=json_insert(value,'$.messages[#]',
        json_object('role','user','content','ordinary fixture text')) WHERE key=?`).run(runKey));
      const alteredRun = fingerprint();
      const rejectedRun = invoke('--apply');
      assert.equal(rejectedRun.status, 1, rejectedRun.stderr);
      assert.match(rejectedRun.stderr, /maintenance_mismatch.*独占验收运行/);
      assert.equal(fingerprint(), alteredRun);
      read(target, false, database => database.prepare(
        "UPDATE records SET value=json_remove(value,'$.messages[#-1]') WHERE key=?").run(runKey));
      assert.equal(fingerprint(), before);

      read(target, true, database => {
        database.exec('BEGIN');
        database.prepare('SELECT count(*) FROM records').get();
        const busy = invoke('--apply');
        assert.equal(busy.status, 1, busy.stderr);
        assert.match(busy.stderr, /database is locked/);
      });
      assert.equal(fingerprint(), before);

      read(target, false, database => database.exec(`CREATE TRIGGER stop_cleanup BEFORE DELETE ON records
        WHEN old.key='${runKey}' BEGIN SELECT RAISE(ABORT,'fixture rollback'); END`));
      const failed = invoke('--apply');
      assert.equal(failed.status, 1, failed.stderr);
      assert.match(failed.stderr, /fixture rollback/);
      assert.equal(fingerprint(), before);
      read(target, false, database => database.exec('DROP TRIGGER stop_cleanup'));

      const applied = invoke('--apply');
      assert.equal(applied.status, 0, applied.stderr);
      assert.equal(JSON.parse(applied.stdout).mode, 'applied');
      assert.equal(fingerprint(), retained);
      read(target, true, database => {
        assert.equal(database.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
        assert.equal(database.prepare('SELECT count(*) AS matches FROM ledger_search WHERE rowid IN (1,2)')
          .get().matches, 0);
      });
      const repeated = invoke('--apply');
      assert.equal(repeated.status, 1, repeated.stderr);
      assert.match(repeated.stderr, /maintenance_mismatch/);
      assert.equal(fingerprint(), retained);
    } finally {
      fs.rmSync(scratch, {recursive: true, force: true});
    }
  });
}
