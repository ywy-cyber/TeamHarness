import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, readFileSync, rmSync, readdirSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {main} from '../src/interfaces/cli/main.mjs';

test('init-db publishes a complete fresh DB without replacing it', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'teamharness-init-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const db = join(dir, 'harness.sqlite');
  assert.equal((await main(['init-db', '--db', db])).initialized, true);
  assert.deepEqual(readdirSync(dir), ['harness.sqlite']);
  const before = readFileSync(db);
  await assert.rejects(main(['init-db', '--db', db]), {code: 'EEXIST'});
  assert.deepEqual(readFileSync(db), before);
  const conn = new DatabaseSync(`file:${db}?immutable=1`, {readOnly: true});
  try {
    for (const table of ['records', 'ledger_roster', 'ledger_task', 'ledger_search', 'team_dispatch']) {
      assert(conn.prepare('SELECT name FROM sqlite_schema WHERE name=?').get(table));
    }
    assert.equal(conn.prepare('PRAGMA quick_check').get().quick_check, 'ok');
  } finally { conn.close(); }
});
