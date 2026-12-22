import {randomUUID} from 'node:crypto';
import {compactEntries} from '../infrastructure/compaction.mjs';
import {ensure} from '../infrastructure/config.mjs';
import {ContextLog} from '../infrastructure/context-log.mjs';

/** 仅保存模型上下文的追加日志；压缩投影与原始审计历史分离。 */
export class ContextHistory {
  constructor(store, id) {
    this.store = store;
    this.key = `context-history:${id}`;
    this.log = new ContextLog(store, this.key);
  }

  readActive() { return this.log.read({active: true}); }

  metadata() { return this.log.metadata(); }

  async compact(settings, {beforeCommit = () => {}, snapshot, harnessSnapshot, ...options} = {}) {
    const before = this.readActive();
    const result = await compactEntries(settings, before.entries, options);
    if (!result) return {status: 'not_needed'};
    if (options.signal?.aborted) throw options.signal.reason ?? new Error('压缩已取消');
    return this.store.transaction(() => {
      beforeCommit();
      const current = this.metadata();
      ensure(current.revision === before.revision, 'conflict', '摘要生成期间上下文已改变，未提交压缩');
      const entry = {type: 'compaction', id: randomUUID(), parentId: current.last_id,
        timestamp: new Date().toISOString(), ...result,
        ...(harnessSnapshot ? {harnessSnapshot: harnessSnapshot()} : {}),
        ...(snapshot ? {teamSnapshot: snapshot()} : {})};
      this.log.append([entry], before.revision);
      return {status: 'compacted', id: entry.id, ...result};
    });
  }
}
