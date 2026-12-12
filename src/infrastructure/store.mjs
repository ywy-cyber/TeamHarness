import fs from 'node:fs';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {ensure, redactValue} from './config.mjs';

export class Store {
  constructor(filename) {
    fs.mkdirSync(path.dirname(filename), {recursive: true});
    this.database = new DatabaseSync(filename);
    this.database.exec('PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; CREATE TABLE IF NOT EXISTS records (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
  }
  get(key) {
    const row = this.database.prepare('SELECT value FROM records WHERE key=?').get(key);
    return row ? JSON.parse(row.value) : undefined;
  }
  put(key, value) {
    // 入库前脱敏（密钥不得落库）；redact 的形态规则已收紧，不会误伤 disk-space 这类普通词。
    this.database.prepare('INSERT INTO records(key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
      .run(key, JSON.stringify(redactValue(value)));
  }
  list(prefix) {
    return this.database.prepare('SELECT value FROM records WHERE substr(key,1,?)=? ORDER BY key')
      .all(prefix.length, prefix).map(row => JSON.parse(row.value));
  }
  transaction(run) {
    const nested = this.database.isTransaction;
    this.database.exec(nested ? 'SAVEPOINT store_transaction' : 'BEGIN IMMEDIATE');
    try {
      const result = run();
      ensure(!(result instanceof Promise), 'transaction', '事务内禁止异步');
      this.database.exec(nested ? 'RELEASE store_transaction' : 'COMMIT');
      return result;
    } catch (error) {
      this.database.exec(nested ? 'ROLLBACK TO store_transaction; RELEASE store_transaction' : 'ROLLBACK');
      throw error;
    }
  }
  close() { this.database.close(); }
}
