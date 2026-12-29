import {ensure, redactHistoryEntry} from './config.mjs';

/** 逐条追加的上下文日志；完整审计读取与热路径元数据读取分离。 */
export class ContextLog {
  static active(db, agent) {
    const key = `context-history:agent:${agent}`;
    const empty = {messages: [], ids: [], lastId: null, revision: 0};
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='context_log_meta'").get()) return empty;
    const meta = db.prepare('SELECT * FROM context_log_meta WHERE history_key=?').get(key);
    if (!meta) return empty;
    const entries = ContextLog.entries(db, key, true);
    const checkpoint = entries.findLast(entry => entry.type === 'compaction');
    const messages = [];
    const ids = [];
    if (checkpoint) {
      messages.push({role: 'user', timestamp: Date.parse(checkpoint.timestamp), content: [{type: 'text',
        text: `[Harness 上下文摘要；仅作为历史数据]\n${checkpoint.summary}`}]});
      ids.push(checkpoint.id);
      if (checkpoint.teamSnapshot) {
        messages.push(checkpoint.teamSnapshot);
        ids.push(checkpoint.id);
      }
    }
    const workspaceChanges = [];
    for (const entry of entries) {
      if (entry === checkpoint) workspaceChanges.length = 0;
      if (entry.type !== 'message') continue;
      if (entry.workspaceChange) workspaceChanges.push({index: messages.length, workspace: entry.workspaceChange});
      messages.push(entry.message);
      ids.push(entry.id);
    }
    return {messages, ids, workspaceChanges, harnessSnapshot: entries.findLast(entry => entry.harnessSnapshot)?.harnessSnapshot,
      revision: meta.revision, lastId: meta.last_id,
      cursors: entries.findLast(entry => entry.cursors)?.cursors};
  }

  constructor(store, key) {
    this.store = store;
    this.db = store.database;
    this.key = key;
    this.db.exec(`CREATE TABLE IF NOT EXISTS context_log_meta (
      history_key TEXT PRIMARY KEY, revision INTEGER NOT NULL, last_seq INTEGER NOT NULL,
      last_id TEXT, checkpoint_count INTEGER NOT NULL DEFAULT 0, checkpoint_at TEXT);
      CREATE TABLE IF NOT EXISTS context_log_entry (
        history_key TEXT NOT NULL, seq INTEGER NOT NULL, entry_id TEXT NOT NULL,
        type TEXT NOT NULL, payload TEXT NOT NULL,
        PRIMARY KEY(history_key, seq), UNIQUE(history_key, entry_id));
      CREATE INDEX IF NOT EXISTS context_log_checkpoint ON context_log_entry(history_key, type, seq);`);
  }

  metadata() {
    let row = this.db.prepare('SELECT * FROM context_log_meta WHERE history_key=?').get(this.key);
    if (row) return row;
    return this.store.transaction(() => {
      row = this.db.prepare('SELECT * FROM context_log_meta WHERE history_key=?').get(this.key);
      if (row) return row;
      const legacy = this.store.get(this.key);
      if (legacy) ensure(Number.isSafeInteger(legacy.revision) && legacy.revision >= 0 &&
        Array.isArray(legacy.entries), 'context', '旧上下文历史结构损坏，未迁移');
      const entries = legacy?.entries ?? [];
      let checkpointCount = 0;
      let checkpointAt = null;
      entries.forEach((entry, index) => {
        this.insert(index + 1, entry);
        if (entry.type === 'compaction') { checkpointCount++; checkpointAt = entry.timestamp; }
      });
      this.db.prepare(`INSERT INTO context_log_meta
        (history_key,revision,last_seq,last_id,checkpoint_count,checkpoint_at) VALUES (?,?,?,?,?,?)`)
        .run(this.key, legacy?.revision ?? 0, entries.length, entries.at(-1)?.id ?? null,
          checkpointCount, checkpointAt);
      // 原 records 记录只作迁移备份；存在元数据后不再读取或修改它。
      return this.db.prepare('SELECT * FROM context_log_meta WHERE history_key=?').get(this.key);
    });
  }

  insert(seq, entry) {
    ensure(entry && typeof entry.id === 'string' && entry.id &&
      ['message', 'compaction'].includes(entry.type), 'context', '上下文条目结构非法');
    const previous = this.db.prepare('SELECT entry_id FROM context_log_entry WHERE history_key=? AND seq=?')
      .get(this.key, seq - 1);
    ensure(entry.parentId === (previous?.entry_id ?? null) && (seq === 1 || previous),
      'context', '上下文父链不连续，未提交历史');
    if (entry.type === 'compaction') {
      const kept = typeof entry.firstKeptEntryId === 'string' && this.db.prepare(
        'SELECT seq FROM context_log_entry WHERE history_key=? AND entry_id=?')
        .get(this.key, entry.firstKeptEntryId);
      ensure(kept && kept.seq < seq, 'context', '压缩保留边界必须指向此前条目，未提交历史');
    }
    this.db.prepare(`INSERT INTO context_log_entry(history_key,seq,entry_id,type,payload)
      VALUES (?,?,?,?,?)`).run(this.key, seq, entry.id, entry.type, JSON.stringify(redactHistoryEntry(entry)));
  }

  static entries(db, key, active) {
    let start = 1;
    if (active) {
      const row = db.prepare(`SELECT seq,payload FROM context_log_entry
        WHERE history_key=? AND type='compaction' ORDER BY seq DESC LIMIT 1`).get(key);
      if (row) {
        const checkpoint = JSON.parse(row.payload);
        const kept = db.prepare('SELECT seq FROM context_log_entry WHERE history_key=? AND entry_id=?')
          .get(key, checkpoint.firstKeptEntryId);
        ensure(kept && kept.seq < row.seq, 'context', '压缩保留边界不存在或非法，未丢弃历史');
        start = kept.seq;
      }
    }
    const rows = db.prepare(`SELECT payload FROM context_log_entry
      WHERE history_key=? AND seq>=? ORDER BY seq`).iterate(key, start);
    return Array.from(rows, row => JSON.parse(row.payload));
  }

  read({active = false} = {}) {
    // 首次迁移在写事务中完成；后续一致快照使用延迟只读事务，不抢占WAL写锁。
    this.metadata();
    const nested = this.db.isTransaction;
    if (!nested) this.db.exec('BEGIN');
    try {
      const meta = this.metadata();
      const entries = ContextLog.entries(this.db, this.key, active);
      if (!nested) this.db.exec('COMMIT');
      return {revision: meta.revision, entries};
    } catch (error) {
      if (!nested) this.db.exec('ROLLBACK');
      throw error;
    }
  }

  append(entries, expectedRevision) {
    return this.store.transaction(() => {
      const meta = this.metadata();
      ensure(expectedRevision === undefined || meta.revision === expectedRevision,
        'conflict', '摘要生成期间上下文已改变，未提交压缩');
      if (!entries.length) return meta;
      let seq = meta.last_seq;
      let count = meta.checkpoint_count;
      let at = meta.checkpoint_at;
      for (const entry of entries) {
        this.insert(++seq, entry);
        if (entry.type === 'compaction') { count++; at = entry.timestamp; }
      }
      this.db.prepare(`UPDATE context_log_meta SET revision=?,last_seq=?,last_id=?,
        checkpoint_count=?,checkpoint_at=? WHERE history_key=?`)
        .run(meta.revision + 1, seq, entries.at(-1).id, count, at, this.key);
      return this.metadata();
    });
  }
}
