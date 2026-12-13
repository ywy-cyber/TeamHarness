import {randomUUID} from 'node:crypto';
import {compactEntries} from '../infrastructure/compaction.mjs';
import {piCompaction} from '../infrastructure/pi.mjs';
import {ensure} from '../infrastructure/config.mjs';

/** 每次运行持有独立的原始消息游标；压缩不重写 Agent 内部历史。 */
export function contextProjection(history, {settings, transport, beforeCommit, snapshot, initialMessages = []} = {}) {
  let previous = structuredClone(initialMessages);
  const sync = context => {
    const messages = context.messages.filter(message => message.role !== 'system');
    ensure(messages.length >= previous.length && previous.every((message, index) =>
      JSON.stringify(message) === JSON.stringify(messages[index])),
    'context', '原始上下文前缀发生变化，拒绝沿用旧压缩边界');
    history.append(messages.slice(previous.length));
    previous = structuredClone(messages);
  };
  const project = async (context, signal, fixedRoles = [], force = false) => {
    sync(context);
    let projected = await history.project();
    if (settings?.compaction?.enabled) {
      const implementation = await piCompaction();
      const fixed = [...context.messages.filter(message => message.role === 'system'), ...fixedRoles];
      const tokens = implementation.estimateContextTokens([...fixed, ...projected]).tokens;
      if (force || implementation.shouldCompact(tokens, settings.compaction.contextWindow, settings.compaction)) {
        const result = await history.compact(settings, {...settings.compaction, transport, signal, beforeCommit, snapshot});
        ensure(result.status === 'compacted', 'context_limit', '达到压缩阈值但无可安全压缩的历史');
        projected = await history.project();
        ensure(!implementation.shouldCompact(implementation.estimateContextTokens([...fixed, ...projected]).tokens,
          settings.compaction.contextWindow, settings.compaction), 'context_limit', '压缩后仍超出预留阈值，未继续请求');
      }
    }
    return {...context, messages: [...context.messages.filter(message => message.role === 'system'), ...projected]};
  };
  project.sync = sync;
  return project;
}

/** 仅保存模型上下文的追加日志；压缩投影与原始审计历史分离。 */
export class ContextHistory {
  constructor(store, id) {
    this.store = store;
    this.key = `context-history:${id}`;
  }

  read() { return this.store.get(this.key) ?? {revision: 0, entries: []}; }

  append(messages) {
    return this.store.transaction(() => {
      const record = this.read();
      for (const message of messages) {
        const entry = {type: 'message', id: randomUUID(), parentId: record.entries.at(-1)?.id ?? null,
          timestamp: new Date().toISOString(), message};
        record.entries.push(entry);
      }
      if (messages.length) {
        record.revision++;
        this.store.put(this.key, record);
      }
      return record;
    });
  }

  async project() {
    const pi = await piCompaction();
    // Agent 核心不认识 coding-agent 专用的 compactionSummary 角色，沿用 Pi 官方转换。
    const entries = this.read().entries;
    const messages = [...pi.buildSessionProjection(entries).messages];
    const checkpoint = entries.findLast(entry => entry.type === 'compaction');
    const summary = messages.findIndex(message => message.role === 'compactionSummary');
    if (summary >= 0 && checkpoint?.teamSnapshot) messages.splice(summary + 1, 0, checkpoint.teamSnapshot);
    return pi.convertToLlm(messages);
  }

  async compact(settings, {beforeCommit = () => {}, snapshot, ...options} = {}) {
    const before = this.read();
    const result = await compactEntries(settings, before.entries, options);
    if (!result) return {status: 'not_needed'};
    if (options.signal?.aborted) throw options.signal.reason ?? new Error('压缩已取消');
    return this.store.transaction(() => {
      beforeCommit();
      const current = this.read();
      ensure(current.revision === before.revision, 'conflict', '摘要生成期间上下文已改变，未提交压缩');
      const entry = {type: 'compaction', id: randomUUID(), parentId: current.entries.at(-1)?.id ?? null,
        timestamp: new Date().toISOString(), ...result,
        ...(snapshot ? {teamSnapshot: snapshot()} : {})};
      current.entries.push(entry);
      current.revision++;
      this.store.put(this.key, current);
      return {status: 'compacted', id: entry.id, ...result};
    });
  }
}
