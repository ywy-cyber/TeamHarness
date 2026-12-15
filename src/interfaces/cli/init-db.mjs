import fs from 'node:fs';
import path from 'node:path';
import {Store} from '../../infrastructure/store.mjs';
import {Ledger} from '../../infrastructure/ledger.mjs';
import {SqliteDispatch} from '../../infrastructure/sqlite-dispatch.mjs';

// Stage in the same directory, then publish without replacing an existing DB.
export function initializeDatabase(database) {
  const directory = path.dirname(database);
  fs.mkdirSync(directory, {recursive: true});
  const stage = fs.mkdtempSync(path.join(directory, '.init-db-'));
  const file = path.join(stage, 'database.sqlite');
  try {
    fs.closeSync(fs.openSync(file, 'wx', 0o600));
    const store = new Store(file);
    try {
      new Ledger(store, {teamId: 'default'});
      new SqliteDispatch(store);
      store.put('conversation-permission', 'read-only');
      store.database.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get();
    } finally { store.close(); }
    if (['-wal', '-shm'].some(suffix => fs.existsSync(file + suffix))) throw new Error('SQLite 初始化未关闭日志');
    fs.linkSync(file, database);
    return {database, initialized: true};
  } finally { fs.rmSync(stage, {recursive: true, force: true}); }
}
