import {ensure, redact} from './config.mjs';


const text = value => redact(String(value ?? '')).trim();
const json = value => JSON.stringify(value ?? null);
const parse = (value, fallback) => {
  if (value === null || value === undefined) return fallback;
  try { return JSON.parse(value); } catch { return fallback; }
};
const pad = number => String(number).padStart(4, '0');

export class Ledger {
  constructor(store, {teamId = 'default', participants = []} = {}) {
    ensure(store && store.database, 'store', 'Ledger需要已打开的Store');
    ensure(typeof teamId === 'string' && teamId.trim(), 'team', 'teamId不能为空');
    this.store = store;
    this.db = store.database;
    this.teamId = teamId;
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS ledger_counter (name TEXT PRIMARY KEY, value INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS ledger_message (
        seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, team_id TEXT NOT NULL,
        kind TEXT NOT NULL, source TEXT NOT NULL, targets TEXT NOT NULL, task_id TEXT, event_id TEXT,
        reply_to TEXT, points TEXT NOT NULL, body TEXT NOT NULL, created_at INTEGER NOT NULL,
        external_id TEXT
      );
      CREATE TABLE IF NOT EXISTS ledger_agent_state (
        team_id TEXT NOT NULL, agent TEXT NOT NULL, chat_cursor INTEGER NOT NULL DEFAULT 0,
        inbox_cursor INTEGER NOT NULL DEFAULT 0, state TEXT NOT NULL DEFAULT 'idle',
        updated_at INTEGER NOT NULL, PRIMARY KEY (team_id, agent)
      );
      CREATE TABLE IF NOT EXISTS ledger_agent_wait (
        team_id TEXT NOT NULL, agent TEXT NOT NULL, kind TEXT NOT NULL,
        ref_id TEXT NOT NULL, deadline INTEGER NOT NULL, PRIMARY KEY (team_id, agent)
      );
      CREATE TABLE IF NOT EXISTS ledger_roster (
        team_id TEXT NOT NULL, agent TEXT NOT NULL, active INTEGER NOT NULL DEFAULT 1,
        joined_at INTEGER NOT NULL, PRIMARY KEY (team_id, agent)
      );
      CREATE TABLE IF NOT EXISTS stream (
        seq INTEGER PRIMARY KEY AUTOINCREMENT, team_id TEXT NOT NULL, kind TEXT NOT NULL,
        ref_id TEXT, task_id TEXT, event_id TEXT, source TEXT, summary TEXT NOT NULL,
        index_text TEXT NOT NULL, payload TEXT NOT NULL, at INTEGER NOT NULL
      );
      CREATE VIRTUAL TABLE IF NOT EXISTS ledger_search USING fts5(
        index_text, kind UNINDEXED, ref_id UNINDEXED, task_id UNINDEXED, event_id UNINDEXED,
        tokenize='trigram'
      );
      CREATE INDEX IF NOT EXISTS stream_ref ON stream(team_id, kind, ref_id);
    `);
    const messageColumns = this.db.prepare('PRAGMA table_info(ledger_message)').all().map(row => row.name);
    if (!messageColumns.includes('external_id')) this.db.exec('ALTER TABLE ledger_message ADD COLUMN external_id TEXT');
    this.db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS ledger_message_external
      ON ledger_message(team_id, external_id) WHERE external_id IS NOT NULL`);
    const seeded = this.db.prepare('SELECT count(*) AS n FROM ledger_roster WHERE team_id=?')
      .get(this.teamId).n;
    if (!seeded) {
      for (const agent of participants) {
        if (typeof agent === 'string' && agent.trim()) {
          this.db.prepare('INSERT OR IGNORE INTO ledger_roster(team_id,agent,active,joined_at) VALUES (?,?,?,?)')
            .run(this.teamId, agent.trim(), 1, Date.now());
        }
      }
    }
  }

  nextId(prefix) {
    const row = this.db.prepare('SELECT value FROM ledger_counter WHERE name=?').get(prefix);
    const value = (row?.value || 0) + 1;
    this.db.prepare(`INSERT INTO ledger_counter(name,value) VALUES (?,?)
      ON CONFLICT(name) DO UPDATE SET value=excluded.value`).run(prefix, value);
    return `${prefix}-${pad(value)}`;
  }

  writeStream({kind, refId = null, taskId = null, eventId = null, source = null,
    summary, indexText, payload}) {
    const at = Date.now();
    const indexed = [indexText, summary].filter(Boolean).join('\n');
    const result = this.db.prepare(`INSERT INTO stream
      (team_id,kind,ref_id,task_id,event_id,source,summary,index_text,payload,at)
      VALUES (?,?,?,?,?,?,?,?,?,?)`).run(this.teamId, kind, refId, taskId, eventId, source,
      text(summary).slice(0, 400), text(indexed), json(payload), at);
    const seq = Number(result.lastInsertRowid);
    this.db.prepare(`INSERT INTO ledger_search(rowid,index_text,kind,ref_id,task_id,event_id)
      VALUES (?,?,?,?,?,?)`).run(seq, text(indexed), kind, refId, taskId, eventId);
    return seq;
  }

  agentWait(agent) {
    return this.db.prepare(`SELECT kind,ref_id,deadline FROM ledger_agent_wait
      WHERE team_id=? AND agent=? AND kind='review'`).get(this.teamId, agent);
  }

  listRoster({includeInactive = false} = {}) {
    const rows = this.db.prepare(`SELECT agent, active, joined_at FROM ledger_roster
      WHERE team_id=? ${includeInactive ? '' : 'AND active=1'} ORDER BY agent`).all(this.teamId);
    return rows.map(row => ({agent: row.agent, active: row.active === 1,
      joined_at: Number(row.joined_at)}));
  }

  addAgent(agent) {
    const actor = text(agent);
    ensure(/^[A-Za-z0-9_\-\u4e00-\u9fa5]{1,32}$/.test(actor), 'agent', 'Agent名只允许1–32位字母、数字、下划线或中文');
    return this.store.transaction(() => {
      const existing = this.db.prepare('SELECT active FROM ledger_roster WHERE team_id=? AND agent=?')
        .get(this.teamId, actor);
      this.db.prepare(`INSERT INTO ledger_roster(team_id,agent,active,joined_at) VALUES (?,?,?,?)
        ON CONFLICT(team_id,agent) DO UPDATE SET active=1`).run(this.teamId, actor, 1, Date.now());
      if (!existing || existing.active !== 1) {
        this.writeStream({kind: 'agent_added', refId: actor, source: 'user',
          summary: `用户把 ${actor} 加入队伍`, indexText: ['agent', actor, 'added'].join('\n'),
          payload: {agent: actor}});
      }
      return {agent: actor, active: true};
    });
  }

  agentState(agent) {
    const row = this.db.prepare('SELECT * FROM ledger_agent_state WHERE team_id=? AND agent=?')
      .get(this.teamId, agent);
    return row || {team_id: this.teamId, agent, chat_cursor: 0, inbox_cursor: 0,
      state: 'idle', updated_at: 0};
  }

  putAgentState(agent, patch = {}) {
    ensure(typeof agent === 'string' && agent.trim(), 'agent', 'Agent不能为空');
    const previous = this.agentState(agent);
    const next = {...previous, ...patch, team_id: this.teamId, agent,
      updated_at: Date.now()};
    ensure(Number.isInteger(next.chat_cursor) && next.chat_cursor >= 0, 'agent', 'chat_cursor非法');
    ensure(Number.isInteger(next.inbox_cursor) && next.inbox_cursor >= 0, 'agent', 'inbox_cursor非法');
    this.db.prepare(`INSERT INTO ledger_agent_state
      (team_id,agent,chat_cursor,inbox_cursor,state,updated_at) VALUES (?,?,?,?,?,?)
      ON CONFLICT(team_id,agent) DO UPDATE SET chat_cursor=excluded.chat_cursor,
      inbox_cursor=excluded.inbox_cursor,state=excluded.state,updated_at=excluded.updated_at`)
      .run(this.teamId, agent, next.chat_cursor, next.inbox_cursor, next.state, next.updated_at);
    if (next.state !== previous.state) this.writeStream({kind: 'agent_status_changed', source: 'harness',
      refId: agent, summary: `Agent ${agent} 运行状态：${previous.state} → ${next.state}`,
      payload: {agent, previous: previous.state, state: next.state}});
    return next;
  }

  inbox(agent, {since = 0, limit = 100, withStreamSeq = false} = {}) {
    ensure(Number.isInteger(limit) && limit > 0 && limit <= 200, 'inbox', 'limit须为1–200');
    const streamSeq = withStreamSeq ? `, (SELECT MIN(s.seq) FROM stream s WHERE
      s.team_id = m.team_id AND s.kind = 'direct_exchange' AND s.ref_id = m.id) AS stream_seq` : '';
    const rows = this.db.prepare(`SELECT m.*${streamSeq} FROM ledger_message m
      WHERE m.team_id=? AND m.seq>? AND m.kind IN ('direct','reply') AND instr(m.targets, ?)>0
      ORDER BY m.seq LIMIT ?`).all(this.teamId, Number(since) || 0, JSON.stringify(agent), limit);
    return rows.map(row => ({...row, targets: parse(row.targets, []),
      points: parse(row.points, [])}));
  }

  renderInbox(message) {
    const lines = [`[点对点 ${message.id}] ${message.source} -> ${message.targets.join('、')}｜你是收件人，用户可展开全文`];
    if (message.reply_to) lines.push(`这是对你发出的 ${message.reply_to} 的回复`);
    if (message.points.length) {
      lines.push('信息点:');
      for (const point of message.points) lines.push(`- ${point.id} ${point.text}`);
    }
    lines.push(`正文: ${message.body}`);
    return lines.join('\n');
  }

  broadcastEntries(agent, cursor) {
    const rows = this.db.prepare(`SELECT s.seq, s.at, s.kind, m.id, m.source, m.body, m.external_id FROM stream s
      JOIN ledger_message m ON m.id = s.ref_id
      WHERE s.seq > ? AND s.kind IN ('team_broadcast', 'speech') AND m.team_id = ? AND m.source != ?
      AND EXISTS (SELECT 1 FROM json_each(m.targets) WHERE value = ?)
      ORDER BY s.seq`).all(cursor, this.teamId, agent, agent);
    return rows.map(row => {
      const isSpeech = row.kind === 'speech';
      const action = row.external_id?.startsWith('stop:') ? '结束本轮工作，公开停工理由' : '向用户回复';
      const label = isSpeech ? `Agent ${row.source} ${action}｜延迟同步给你` : `${row.source} 向全队广播｜用户可见`;
      const text = `[${row.kind} #${row.seq}｜${row.id}] ${label}\n${row.body}`;
      return {seq: row.seq, source: row.source, message: {role: 'user', timestamp: row.at,
        delivery: isSpeech ? 'deferred' : 'preload',
        teamBroadcastSeq: row.seq, teamMessageId: row.id, streamKind: row.kind, streamSource: row.source,
        content: [{type: 'text', text}]}};
    });
  }

  interAgentEntries(agent, inboxCursor, broadcastCursor) {
    const unread = this.inbox(agent, {since: inboxCursor, withStreamSeq: true});
    const direct = unread.filter(message => message.stream_seq !== null).map(message => ({
      seq: message.stream_seq, message: {role: 'user', timestamp: message.created_at,
        delivery: 'preload', teamMessageId: message.id, streamKind: 'direct', streamSource: message.source,
        content: [{type: 'text', text: this.renderInbox(message)}]}
    }));
    return {entries: [...direct, ...this.broadcastEntries(agent, broadcastCursor)],
      inboxCursor: unread.at(-1)?.seq ?? inboxCursor};
  }

  isAgentBlocked(agent) {
    return this.store.get(`agent-reception:${agent}`)?.blocked === true;
  }

  preload(agent, {chatCursor = 0, inboxCursor = 0, broadcastCursor = 0, wake = true, conflictSeq, chatLimit = 50} = {}) {
    if (this.isAgentBlocked(agent)) return {messages: [], chatCursor, inboxCursor, broadcastCursor};
    const sharedKinds = ['direct_exchange', 'chat', 'user', 'question', 'question_answer', 'system', 'agent_added', 'agent_removed',
      'agent_reception_changed', 'agent_status_changed'];
    // 必须按游标升序取：DESC LIMIT 只取最新 N 条、却把游标推到最新，会把中间未投递的事件永久跳过。
    const rows = this.db.prepare(`SELECT * FROM stream
      WHERE team_id=? AND seq>? AND (source IS NULL OR source!=?)
      AND kind IN (${sharedKinds.map(() => '?').join(',')})
      AND NOT (kind='system' AND ref_id IS 'compact')
      AND (kind!='direct_exchange' OR NOT EXISTS (
        SELECT 1 FROM ledger_message original, json_each(original.targets) recipient
        WHERE original.id=stream.ref_id AND original.team_id=stream.team_id AND recipient.value=?))
      ORDER BY seq ASC LIMIT ?`).all(this.teamId, Number(chatCursor) || 0, agent, ...sharedKinds, agent, chatLimit);
    const entries = rows.map(row => {
      const payload = parse(row.payload, {});
      let body = row.summary;
      const addressed = payload.interruptedAgents ?? [];
      const named = addressed.includes(agent);
      const observer = addressed.length > 0 && !named;
      let label = `${row.kind} #${row.seq}`;
      if (row.kind === 'direct_exchange') {
        label += `｜${row.ref_id}｜旁观通知，你未参与此消息`;
        body = `${row.source} → ${(payload.targets ?? []).join('、') || '其他成员'}（仅通知联络关系）`;
      }
      if (row.kind === 'chat') label += `｜群聊发言人：${row.source}`;
      if (row.kind === 'question' || row.kind === 'question_answer') {
        const question = this.store.get(`question:${row.ref_id}`);
        if (question) body += row.kind === 'question'
          ? `：${question.background}\n${question.question}\n选项：${JSON.stringify(question.options)}`
          : `（${question.automatic ? '系统策略' : '用户'}回复 ${row.source}）：${question.answer}`;
      }
      if (row.kind === 'chat' || row.kind === 'user') {
        body = payload.message?.body || payload.message?.text || payload.text || row.summary;
        if (row.kind === 'user' && !body.startsWith('/')) {
          label += '｜全体共享';
          if (addressed.length) label += `｜点名：${addressed.join('、')}｜${named ? '你是被点名成员' : '你是知悉成员，无需转达'}`;
          else if (payload.deferred) label += '｜仅记录，不触发派发';
        }
      }
      if (['agent_status_changed', 'agent_reception_changed', 'agent_added', 'agent_removed'].includes(row.kind)) {
        body = `[Harness 队友状态通知；非用户指令] ${body}`;
      }
      const delivery = named ? 'interrupt' :
        row.kind === 'user' && !payload.deferred && !body.startsWith('/goal') &&
          (!observer || payload.busyAgents?.includes(agent)) ? 'preload' : 'deferred';
      return {seq: row.seq, message: {role: 'user', timestamp: row.at, teamChatSeq: row.seq, delivery,
        ...(['user', 'chat'].includes(row.kind) && row.ref_id ? {teamMessageId: row.ref_id} : {}),
        streamKind: row.kind, streamSource: row.source,
        content: [{type: 'text', text: `[${label}] ${body}`}]}};
    });
    const interAgent = this.interAgentEntries(agent, inboxCursor, broadcastCursor);
    entries.push(...interAgent.entries);
    entries.sort((left, right) => left.seq - right.seq);
    const boundary = wake ? Infinity : entries.findLast(entry => entry.message.delivery !== 'deferred' ||
      (conflictSeq && entry.message.teamBroadcastSeq === conflictSeq))?.seq ?? 0;
    const messages = entries.filter(entry => entry.message.delivery !== 'deferred' || entry.seq <= boundary)
      .map(entry => entry.message);
    const chatCursorNext = messages.findLast(message => message.teamChatSeq)?.teamChatSeq ?? chatCursor;
    return {messages, chatCursor: chatCursorNext, inboxCursor: interAgent.inboxCursor,
      broadcastCursor: messages.findLast(message => message.teamBroadcastSeq)?.teamBroadcastSeq ?? broadcastCursor};
  }

  listMessages({limit = 200} = {}) {
    ensure(Number.isInteger(limit) && limit > 0 && limit <= 1000, 'message', 'limit须为1–1000');
    return this.db.prepare(`SELECT * FROM ledger_message
      ORDER BY seq DESC LIMIT ?`).all(limit).reverse()
      .map(row => ({...row, targets: parse(row.targets, []), points: parse(row.points, [])}));
  }

  recentStream({limit = 200} = {}) {
    ensure(Number.isInteger(limit) && limit > 0 && limit <= 1000, 'stream', 'limit须为1–1000');
    return this.db.prepare('SELECT * FROM stream ORDER BY seq DESC LIMIT ?').all(limit)
      .reverse().map(row => ({...row, payload: parse(row.payload, {})}));
  }

}
