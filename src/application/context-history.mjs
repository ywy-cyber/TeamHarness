import {randomUUID} from 'node:crypto';
import {compactEntries} from '../infrastructure/compaction.mjs';
import {piCompaction} from '../infrastructure/pi.mjs';
import {ensure} from '../infrastructure/config.mjs';
import {ContextLog} from '../infrastructure/context-log.mjs';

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
  static peek(store, id) { return ContextLog.peek(store, `context-history:${id}`); }

  constructor(store, id) {
    this.store = store;
    this.key = `context-history:${id}`;
    this.log = new ContextLog(store, this.key);
  }

  read() { return this.log.read(); }

  readActive() { return this.log.read({active: true}); }

  metadata() { return this.log.metadata(); }

  append(messages) {
    return this.store.transaction(() => {
      const meta = this.metadata();
      let parentId = meta.last_id;
      const entries = messages.map(message => {
        const entry = {type: 'message', id: randomUUID(), parentId,
          timestamp: new Date().toISOString(), message};
        parentId = entry.id;
        return entry;
      });
      return this.log.append(entries, meta.revision);
    });
  }

  async project() {
    const pi = await piCompaction();
    // Agent 核心不认识 coding-agent 专用的 compactionSummary 角色，沿用 Pi 官方转换。
    const entries = this.readActive().entries;
    const messages = [...pi.buildSessionProjection(entries).messages];
    const checkpoint = entries.findLast(entry => entry.type === 'compaction');
    const summary = messages.findIndex(message => message.role === 'compactionSummary');
    if (summary >= 0 && checkpoint?.teamSnapshot) messages.splice(summary + 1, 0, checkpoint.teamSnapshot);
    // 失败尝试本身保留审计，但不能发送无正文/无工具的空assistant协议消息。
    const converted = pi.convertToLlm(messages).filter(message => !(message.role === 'assistant' &&
      ['error', 'aborted'].includes(message.stopReason) && Array.isArray(message.content) &&
      message.content.every(block => (block.type === 'text' && !block.text?.trim()) ||
        (block.type === 'thinking' && !block.thinking?.trim()))));
    if (!checkpoint) return converted;
    // 检查点前采集的供应商usage描述的是旧上下文，不能用于新投影预算。
    // 只修改投影副本，原始审计保留真实用量。
    const checkpointIndex = entries.findLastIndex(entry => entry.type === 'compaction');
    const stale = new Set(entries.slice(0, checkpointIndex).filter(entry => entry.type === 'message')
      .map(entry => entry.message));
    return converted.map(message => message.role === 'assistant' && stale.has(message)
      ? {...message, usage: {input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0}} : message);
  }

  async compact(settings, {beforeCommit = () => {}, snapshot, ...options} = {}) {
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
        ...(snapshot ? {teamSnapshot: snapshot()} : {})};
      this.log.append([entry], before.revision);
      return {status: 'compacted', id: entry.id, ...result};
    });
  }
}
