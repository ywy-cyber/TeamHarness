import {ensure, redact} from './config.mjs';

const TASK_STATUS = new Set(['active', 'done', 'cancelled']);
const EVENT_STATUS = new Set(['proposed', 'working', 'review_pending', 'done', 'rejected']);
const EVENT_KIND = new Set(['item', 'plan']);
const MESSAGE_KIND = new Set(['direct', 'reply', 'chat', 'user', 'speech', 'team_broadcast', 'system', 'handoff']);
const DIRECT_KIND = new Set(['direct', 'reply']);

const text = value => redact(String(value ?? '')).trim();
const json = value => JSON.stringify(value ?? null);
const parse = (value, fallback) => {
  if (value === null || value === undefined) return fallback;
  try { return JSON.parse(value); } catch { return fallback; }
};
const pad = number => String(number).padStart(4, '0');

function normalizePoints(points) {
  if (points === undefined) return [];
  ensure(Array.isArray(points), 'points', '信息点须为数组');
  return points.map((point, index) => {
    if (typeof point === 'string') return {id: `P${index + 1}`, text: text(point)};
    ensure(point && typeof point === 'object' && !Array.isArray(point), 'points', '信息点须为字符串或对象');
    const body = text(point.text);
    ensure(body, 'points', '信息点正文不能为空');
    return {id: text(point.id || `P${index + 1}`), text: body};
  });
}

function normalizeTargets(targets) {
  ensure(Array.isArray(targets) && targets.length, 'targets', '至少需要一个目标Agent');
  const values = targets.map(target => text(target));
  ensure(values.every(Boolean), 'targets', '目标Agent不能为空');
  ensure(new Set(values).size === values.length, 'targets', '目标Agent不能重复');
  return values;
}

export class Ledger {
  constructor(store, {teamId = 'default', participants = []} = {}) {
    ensure(store && store.database, 'store', 'Ledger需要已打开的Store');
    ensure(typeof teamId === 'string' && teamId.trim(), 'team', 'teamId不能为空');
    this.store = store;
    this.db = store.database;
    this.teamId = teamId;
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS ledger_counter (name TEXT PRIMARY KEY, value INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS ledger_task (
        id TEXT PRIMARY KEY, team_id TEXT NOT NULL, title TEXT NOT NULL, goal TEXT NOT NULL,
        acceptance TEXT NOT NULL, status TEXT NOT NULL, owner TEXT NOT NULL, participants TEXT NOT NULL,
        priority INTEGER NOT NULL, revision INTEGER NOT NULL, created_by TEXT NOT NULL,
        created_at INTEGER NOT NULL, closed_at INTEGER, close_evidence TEXT
      );
      CREATE TABLE IF NOT EXISTS ledger_event (
        id TEXT PRIMARY KEY, team_id TEXT NOT NULL, kind TEXT NOT NULL, task_id TEXT,
        parent_event_id TEXT, title TEXT NOT NULL, spec TEXT NOT NULL, status TEXT NOT NULL,
        assignee TEXT NOT NULL, revision INTEGER NOT NULL, created_by TEXT NOT NULL,
        created_at INTEGER NOT NULL, closed_at INTEGER, close_evidence TEXT
      );
      CREATE TABLE IF NOT EXISTS ledger_message (
        seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, team_id TEXT NOT NULL,
        kind TEXT NOT NULL, source TEXT NOT NULL, targets TEXT NOT NULL, task_id TEXT, event_id TEXT,
        reply_to TEXT, points TEXT NOT NULL, body TEXT NOT NULL, created_at INTEGER NOT NULL,
        external_id TEXT
      );
      CREATE TABLE IF NOT EXISTS ledger_review (
        id TEXT PRIMARY KEY, team_id TEXT NOT NULL, event_id TEXT NOT NULL, requester TEXT NOT NULL,
        reviewer TEXT NOT NULL, evidence TEXT NOT NULL, verdict TEXT NOT NULL, note TEXT,
        created_at INTEGER NOT NULL, decided_at INTEGER
      );
      CREATE TABLE IF NOT EXISTS ledger_grant (
        id TEXT PRIMARY KEY, team_id TEXT NOT NULL, kind TEXT NOT NULL, task_id TEXT,
        message TEXT NOT NULL, created_by TEXT NOT NULL, created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL, used_at INTEGER, used_by TEXT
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
      CREATE INDEX IF NOT EXISTS ledger_event_task ON ledger_event(task_id);
      CREATE INDEX IF NOT EXISTS ledger_event_parent ON ledger_event(parent_event_id);
      CREATE INDEX IF NOT EXISTS ledger_message_task ON ledger_message(task_id);
      CREATE INDEX IF NOT EXISTS ledger_message_event ON ledger_message(event_id);
      CREATE INDEX IF NOT EXISTS ledger_grant_pick ON ledger_grant(kind, task_id, used_at);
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

  issueGrant({kind, taskId = null, message, by = 'user', ttlMs = 30 * 60 * 1000}) {
    ensure(['new_task', 'satisfy_task'].includes(kind), 'grant', '授权类型须为new_task或satisfy_task');
    ensure(by === 'user', 'grant', '授权只能由用户消息发起');
    const evidence = text(message);
    ensure(evidence, 'grant', '授权必须来自用户消息');
    ensure(Number.isInteger(ttlMs) && ttlMs > 0, 'grant', '授权有效期须为正整数');
    return this.store.transaction(() => {
      if (kind === 'satisfy_task') {
        ensure(taskId && this.getTask(taskId), 'grant', '结项授权必须指向已有任务');
      }
      const id = this.nextId('G');
      const at = Date.now();
      this.db.prepare(`INSERT INTO ledger_grant
        (id,team_id,kind,task_id,message,created_by,created_at,expires_at)
        VALUES (?,?,?,?,?,?,?,?)`).run(id, this.teamId, kind, taskId, evidence, by, at, at + ttlMs);
      return this.getGrant(id);
    });
  }

  getGrant(id) {
    const row = this.db.prepare('SELECT * FROM ledger_grant WHERE id=?').get(id);
    if (!row) return undefined;
    return {...row, created_at: Number(row.created_at), expires_at: Number(row.expires_at),
      used_at: row.used_at ? Number(row.used_at) : null};
  }

  consumeGrant(id, {kind, taskId = null, by}) {
    const grant = this.getGrant(id);
    ensure(grant, 'not_found', `授权不存在: ${id}`);
    ensure(!grant.used_at, 'grant_used', `授权已使用: ${id}`);
    ensure(grant.expires_at > Date.now(), 'grant_expired', `授权已过期: ${id}`);
    ensure(grant.kind === kind, 'grant_kind', `授权类型不匹配: ${grant.kind} != ${kind}`);
    if (kind === 'satisfy_task') ensure(grant.task_id === taskId, 'grant_target', '结项授权与任务不匹配');
    const at = Date.now();
    this.db.prepare('UPDATE ledger_grant SET used_at=?,used_by=? WHERE id=?').run(at, text(by), id);
    return {...grant, used_at: at, used_by: text(by)};
  }

  claimGrant({kind, taskId = null, by}) {
    const filters = ['kind=?', 'used_at IS NULL', 'expires_at>?'];
    const params = [kind, Date.now()];
    if (kind === 'satisfy_task') { filters.push('task_id=?'); params.push(taskId); }
    const row = this.db.prepare(`SELECT id FROM ledger_grant WHERE ${filters.join(' AND ')}
      ORDER BY created_at LIMIT 1`).get(...params);
    ensure(row, 'grant', '缺少用户授权：请先由用户消息发起');
    return this.consumeGrant(row.id, {kind, taskId, by});
  }

  createTask({title, goal, acceptance, owner, participants = [], createdBy, priority = 5, grantId = null}) {
    const values = {
      title: text(title), goal: text(goal), acceptance: text(acceptance),
      owner: text(owner), createdBy: text(createdBy || owner)
    };
    for (const field of ['title', 'goal', 'acceptance', 'owner', 'createdBy']) {
      ensure(values[field], 'task', `任务${field}不能为空`);
    }
    ensure(Array.isArray(participants), 'task', 'participants须为数组');
    const members = [...new Set([values.owner, ...participants.map(text).filter(Boolean)])];
    ensure(Number.isInteger(priority) && priority >= 0 && priority <= 9, 'task', '优先级须为0–9');
    return this.store.transaction(() => {
      if (grantId) this.consumeGrant(grantId, {kind: 'new_task', by: values.createdBy});
      else this.claimGrant({kind: 'new_task', by: values.createdBy});
      const id = this.nextId('T');
      const at = Date.now();
      this.db.prepare(`INSERT INTO ledger_task
        (id,team_id,title,goal,acceptance,status,owner,participants,priority,revision,created_by,created_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`).run(id, this.teamId, values.title, values.goal,
        values.acceptance, 'active', values.owner, json(members), priority, 1, values.createdBy, at);
      const task = this.getTask(id);
      this.writeStream({kind: 'task_created', refId: id, taskId: id, source: values.createdBy,
        summary: `${values.createdBy} 新建了任务 ${id} ${values.title}`,
        indexText: this.taskText(task), payload: {task}});
      return task;
    });
  }

  getTask(id) {
    const row = this.db.prepare('SELECT * FROM ledger_task WHERE id=?').get(id);
    if (!row) return undefined;
    return {...row, participants: parse(row.participants, []),
      created_at: Number(row.created_at), closed_at: row.closed_at ? Number(row.closed_at) : null};
  }

  listTasks({status, limit = 200} = {}) {
    ensure(Number.isInteger(limit) && limit > 0 && limit <= 1000, 'config', 'limit 须为 1–1000');
    const rows = status
      ? this.db.prepare('SELECT * FROM ledger_task WHERE status=? ORDER BY created_at DESC LIMIT ?').all(status, limit)
      : this.db.prepare('SELECT * FROM ledger_task ORDER BY created_at DESC LIMIT ?').all(limit);
    return rows.map(row => ({...row, participants: parse(row.participants, [])}));
  }

  updateTask(id, patch = {}) {
    const allowed = new Set(['title', 'goal', 'acceptance', 'owner', 'participants', 'priority']);
    ensure(patch && typeof patch === 'object' && !Array.isArray(patch), 'task', '任务更新须为对象');
    ensure(Object.keys(patch).every(key => allowed.has(key)), 'task', '任务更新字段不合法');
    for (const field of ['title', 'goal', 'acceptance', 'owner']) {
      ensure(patch[field] === undefined || typeof patch[field] === 'string', 'task', `${field} 须为字符串`);
    }
    ensure(patch.participants === undefined || (Array.isArray(patch.participants) &&
      patch.participants.every(member => typeof member === 'string' && member.trim())),
    'task', 'participants 须为非空成员名数组');
    ensure(patch.priority === undefined || (Number.isInteger(patch.priority) && patch.priority >= 0 &&
      patch.priority <= 9), 'task', '优先级须为0–9的整数');
    return this.store.transaction(() => {
      const task = this.getTask(id);
      ensure(task, 'not_found', `任务不存在: ${id}`);
      ensure(task.status === 'active', 'task', '已结束任务不可更新');
      const next = {...task};
      const required = ['title', 'goal', 'acceptance', 'owner'];
      // 与 createTask 同一套约束：必填字段不得清空，participants/assignee 必须是数组。
      for (const field of allowed) {
        if (patch[field] === undefined) continue;
        if (field === 'participants') {
          ensure(Array.isArray(patch[field]), 'task', 'participants 须为数组');
          next.participants = patch[field].map(text).filter(Boolean);
          ensure(next.participants.length, 'task', 'participants 不能为空');
        } else if (required.includes(field)) {
          const value = text(patch[field]);
          ensure(value, 'task', `${field} 不能为空`);
          next[field] = value;
        } else {
          next[field] = text(patch[field]);
        }
      }
      if (typeof patch.priority === 'number') next.priority = patch.priority;
      ensure(Number.isInteger(next.priority) && next.priority >= 0 && next.priority <= 9,
        'task', '优先级须为0–9');
      this.db.prepare(`UPDATE ledger_task SET title=?,goal=?,acceptance=?,owner=?,participants=?,
        priority=?,revision=? WHERE id=?`).run(next.title, next.goal, next.acceptance, next.owner,
        json(next.participants), next.priority, task.revision + 1, id);
      const updated = this.getTask(id);
      this.writeStream({kind: 'task_updated', refId: id, taskId: id, source: updated.owner,
        summary: `${updated.owner} 更新了任务 ${id}`, indexText: this.taskText(updated),
        payload: {task: updated}});
      return updated;
    });
  }

  closeTask(id, {outcome = 'done', evidence, by, grantId = null}) {
    ensure(TASK_STATUS.has(outcome) && outcome !== 'active', 'task', '结项结果须为done或cancelled');
    const evidenceText = text(evidence);
    ensure(evidenceText, 'evidence', '结项须提供证据');
    const actor = text(by);
    ensure(actor, 'task', '结项人不能为空');
    return this.store.transaction(() => {
      const task = this.getTask(id);
      ensure(task, 'not_found', `任务不存在: ${id}`);
      ensure(task.status === 'active', 'task', '任务已结束');
      if (grantId) this.consumeGrant(grantId, {kind: 'satisfy_task', taskId: id, by: actor});
      else this.claimGrant({kind: 'satisfy_task', taskId: id, by: actor});
      this.db.prepare('UPDATE ledger_task SET status=?,closed_at=?,close_evidence=?,revision=? WHERE id=?')
        .run(outcome, Date.now(), evidenceText, task.revision + 1, id);
      const closed = this.getTask(id);
      this.writeStream({kind: 'task_closed', refId: id, taskId: id, source: actor,
        summary: `${actor} 将任务 ${id} 结项为 ${outcome}`,
        indexText: this.taskText(closed), payload: {task: closed, evidence: evidenceText, by: actor}});
      return closed;
    });
  }

  createEvent({kind = 'item', taskId = null, parentEventId = null, title, spec = '',
    assignee = [], createdBy}) {
    ensure(EVENT_KIND.has(kind), 'event', '事件类型须为item或plan');
    const actor = text(createdBy);
    ensure(actor, 'event', '创建人不能为空');
    const titleText = text(title);
    ensure(titleText, 'event', '事件标题不能为空');
    ensure(Array.isArray(assignee), 'event', 'assignee须为数组');
    const members = assignee.map(text).filter(Boolean);
    return this.store.transaction(() => {
      let task = null;
      if (kind === 'plan') {
        ensure(parentEventId, 'event', '计划必须挂在事项下');
      }
      if (parentEventId) {
        const parent = this.getEvent(parentEventId);
        ensure(parent, 'not_found', `父事项不存在: ${parentEventId}`);
        ensure(kind === 'plan', 'event', '只有计划可以挂在事项下');
        ensure(parent.kind === 'item', 'event', '计划的父级必须是事项');
        ensure(!taskId || !parent.task_id || parent.task_id === taskId, 'event', '计划与父事项不属于同一任务');
        if (!taskId) taskId = parent.task_id;
      }
      if (taskId) {
        task = this.getTask(taskId);
        ensure(task, 'not_found', `任务不存在: ${taskId}`);
      }
      const id = this.nextId('E');
      const at = Date.now();
      this.db.prepare(`INSERT INTO ledger_event
        (id,team_id,kind,task_id,parent_event_id,title,spec,status,assignee,revision,created_by,created_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`).run(id, this.teamId, kind, taskId, parentEventId,
        titleText, text(spec), kind === 'plan' ? 'proposed' : 'proposed', json(members), 1, actor, at);
      const event = this.getEvent(id);
      const mount = task ? `，从属于任务 ${task.id}` : '';
      this.writeStream({kind: 'event_created', refId: id, taskId, eventId: id, source: actor,
        summary: `${actor} 新建了${kind === 'plan' ? '计划' : '事项'} ${id} ${titleText}${mount}`,
        indexText: this.eventText(event, task), payload: {event, task}});
      return event;
    });
  }

  getEvent(id) {
    const row = this.db.prepare('SELECT * FROM ledger_event WHERE id=?').get(id);
    if (!row) return undefined;
    return {...row, assignee: parse(row.assignee, []),
      created_at: Number(row.created_at), closed_at: row.closed_at ? Number(row.closed_at) : null};
  }

  listEvents({taskId, parentEventId, status, kind, limit = 200} = {}) {
    ensure(Number.isInteger(limit) && limit > 0 && limit <= 1000, 'config', 'limit 须为 1–1000');
    const filters = [];
    const params = [];
    if (taskId !== undefined) { filters.push('task_id=?'); params.push(taskId); }
    if (parentEventId !== undefined) { filters.push('parent_event_id=?'); params.push(parentEventId); }
    if (status) { filters.push('status=?'); params.push(status); }
    if (kind) { filters.push('kind=?'); params.push(kind); }
    const where = filters.length ? `WHERE ${filters.join(' AND ')}` : '';
    return this.db.prepare(`SELECT * FROM ledger_event ${where} ORDER BY created_at DESC LIMIT ?`)
      .all(...params, limit).map(row => ({...row, assignee: parse(row.assignee, [])}));
  }

  updateEvent(id, patch = {}) {
    const allowed = new Set(['title', 'spec', 'assignee']);
    ensure(patch && typeof patch === 'object' && !Array.isArray(patch), 'event', '事件更新须为对象');
    ensure(Object.keys(patch).every(key => allowed.has(key)), 'event', '事件更新字段不合法');
    for (const field of ['title', 'spec']) {
      ensure(patch[field] === undefined || typeof patch[field] === 'string', 'event', `${field} 须为字符串`);
    }
    ensure(patch.assignee === undefined || (Array.isArray(patch.assignee) &&
      patch.assignee.every(member => typeof member === 'string' && member.trim())),
    'event', 'assignee 须为成员名数组');
    return this.store.transaction(() => {
      const event = this.getEvent(id);
      ensure(event, 'not_found', `事件不存在: ${id}`);
      ensure(!['done', 'rejected'].includes(event.status), 'event', '已结束事件不可更新');
      const title = patch.title === undefined ? event.title : text(patch.title);
      const spec = patch.spec === undefined ? event.spec : text(patch.spec);
      ensure(patch.assignee === undefined || Array.isArray(patch.assignee), 'event', 'assignee 须为数组');
      const assignee = patch.assignee === undefined ? event.assignee : patch.assignee.map(text).filter(Boolean);
      // 创建允许暂未指派；更新同样允许空名单，不阻止先编辑后分工。
      ensure(title, 'event', '事件标题不能为空');
      this.db.prepare('UPDATE ledger_event SET title=?,spec=?,assignee=?,revision=? WHERE id=?')
        .run(title, spec, json(assignee), event.revision + 1, id);
      const updated = this.getEvent(id);
      const task = updated.task_id ? this.getTask(updated.task_id) : null;
      this.writeStream({kind: 'event_updated', refId: id, taskId: updated.task_id, eventId: id,
        source: updated.created_by, summary: `${updated.created_by} 更新了事件 ${id}`,
        indexText: this.eventText(updated, task), payload: {event: updated, task}});
      return updated;
    });
  }

  closeEvent(id, {status = 'done', evidence, by} = {}) {
    ensure(['done', 'rejected'].includes(status), 'event', '事件结项须为done或rejected');
    const evidenceText = text(evidence);
    ensure(evidenceText, 'evidence', '事件结项须提供证据');
    const actor = text(by);
    ensure(actor, 'event', '结项人不能为空');
    return this.store.transaction(() => {
      const event = this.getEvent(id);
      ensure(event, 'not_found', `事件不存在: ${id}`);
      ensure(!['done', 'rejected'].includes(event.status), 'event', '事件已结束');
      this.db.prepare('UPDATE ledger_event SET status=?,closed_at=?,close_evidence=?,revision=? WHERE id=?')
        .run(status, Date.now(), evidenceText, event.revision + 1, id);
      const closed = this.getEvent(id);
      const task = closed.task_id ? this.getTask(closed.task_id) : null;
      this.writeStream({kind: 'event_closed', refId: id, taskId: closed.task_id, eventId: id,
        source: actor, summary: `${actor} 将事件 ${id} 结项为 ${status}`,
        indexText: this.eventText(closed, task), payload: {event: closed, evidence: evidenceText, by: actor}});
      return closed;
    });
  }

  requestReview(eventId, {requester, reviewer, evidence}) {
    const actor = text(requester);
    const target = text(reviewer);
    const proof = text(evidence);
    ensure(actor && target, 'review', '申请人与核查者不能为空');
    ensure(actor !== target, 'self_review', '申请人不能核查自己');
    ensure(proof, 'evidence', '申请结项须提供证据');
    return this.store.transaction(() => {
      const event = this.getEvent(eventId);
      ensure(event, 'not_found', `事件不存在: ${eventId}`);
      const pending = this.db.prepare(`SELECT id FROM ledger_review
        WHERE event_id=? AND verdict='pending'`).get(eventId);
      ensure(!pending, 'review_pending', '该事件已有待核查申请');
      ensure(['proposed', 'working'].includes(event.status), 'event', '当前事件不能申请结项');
      const id = this.nextId('R');
      const at = Date.now();
      this.db.prepare(`INSERT INTO ledger_review
        (id,team_id,event_id,requester,reviewer,evidence,verdict,created_at)
        VALUES (?,?,?,?,?,?,?,?)`).run(id, this.teamId, eventId, actor, target, proof,
        'pending', at);
      this.db.prepare('UPDATE ledger_event SET status=?,revision=? WHERE id=?')
        .run('review_pending', event.revision + 1, eventId);
      const review = this.getReview(id);
      const updated = this.getEvent(eventId);
      const task = updated.task_id ? this.getTask(updated.task_id) : null;
      this.writeStream({kind: 'review_requested', refId: id, taskId: updated.task_id,
        eventId, source: actor, summary: `${actor} 申请对 ${eventId} 结项，核查者 ${target}`,
        indexText: ['review', id, eventId, actor, target, updated.title, task?.title, proof]
          .filter(Boolean).join('\n'), payload: {review, event: updated, task}});
      return {review, event: updated};
    });
  }

  getReview(id) {
    const row = this.db.prepare('SELECT * FROM ledger_review WHERE id=?').get(id);
    if (!row) return undefined;
    return {...row, created_at: Number(row.created_at),
      decided_at: row.decided_at ? Number(row.decided_at) : null};
  }

  listReviews({eventId, verdict, limit = 200} = {}) {
    const filters = [];
    const params = [];
    if (eventId) { filters.push('event_id=?'); params.push(eventId); }
    if (verdict) { filters.push('verdict=?'); params.push(verdict); }
    ensure(Number.isInteger(limit) && limit > 0 && limit <= 1000, 'config', 'limit 须为 1–1000');
    const where = filters.length ? `WHERE ${filters.join(' AND ')}` : '';
    return this.db.prepare(`SELECT * FROM ledger_review ${where} ORDER BY created_at DESC LIMIT ?`)
      .all(...params, limit);
  }

  decideReview(id, {reviewer, passed, evidence}) {
    const actor = text(reviewer);
    const proof = text(evidence);
    ensure(actor, 'review', '核查者不能为空');
    ensure(proof, 'evidence', '核查结论须提供证据');
    ensure(typeof passed === 'boolean', 'evidence', 'passed须为布尔值');
    return this.store.transaction(() => {
      const review = this.getReview(id);
      ensure(review, 'not_found', `核查不存在: ${id}`);
      ensure(review.verdict === 'pending', 'review', '该核查已结束');
      ensure(review.reviewer === actor, 'permission', '只有指定核查者可以裁决');
      const event = this.getEvent(review.event_id);
      ensure(event, 'not_found', `事件不存在: ${review.event_id}`);
      const at = Date.now();
      this.db.prepare('UPDATE ledger_review SET verdict=?,note=?,decided_at=? WHERE id=?')
        .run(passed ? 'passed' : 'rejected', proof, at, id);
      const status = passed ? 'done' : 'working';
      this.db.prepare(`UPDATE ledger_event SET status=?,revision=?,closed_at=?,
        close_evidence=? WHERE id=?`).run(status, event.revision + 1,
        passed ? at : null, passed ? proof : null, event.id);
      const decided = this.getReview(id);
      const updated = this.getEvent(event.id);
      const task = updated.task_id ? this.getTask(updated.task_id) : null;
      this.writeStream({kind: 'review_result', refId: id, taskId: updated.task_id,
        eventId: updated.id, source: actor,
        summary: `${actor} ${passed ? '通过' : '驳回'}了 ${updated.id} 的结项核查`,
        indexText: ['review', id, updated.id, actor, passed ? 'passed' : 'rejected',
          updated.title, task?.title, proof].filter(Boolean).join('\n'),
        payload: {review: decided, event: updated, task}});
      this.resolveWait(review.requester, 'review', id);
      return {review: decided, event: updated};
    });
  }

  stopWorking(agent, reason) {
    const actor = text(agent);
    const why = text(reason);
    ensure(actor && why, 'agent', '停止工作须说明Agent与原因');
    return this.store.transaction(() => {
      this.clearAgentWait(actor);
      return this.putAgentState(actor, {state: 'idle'});
    });
  }

  beginWait(agent, kind, refId, deadline) {
    this.db.prepare(`INSERT INTO ledger_agent_wait (team_id,agent,kind,ref_id,deadline) VALUES (?,?,?,?,?)
      ON CONFLICT(team_id,agent) DO UPDATE SET kind=excluded.kind,ref_id=excluded.ref_id,
      deadline=excluded.deadline`).run(this.teamId, agent, kind, refId, deadline);
    return {kind, ref_id: refId, deadline};
  }

  agentWait(agent) {
    return this.db.prepare(`SELECT kind,ref_id,deadline FROM ledger_agent_wait
      WHERE team_id=? AND agent=? AND kind='review'`).get(this.teamId, agent);
  }

  resolveWait(agent, kind, refId) {
    const wait = this.agentWait(agent);
    if (wait?.kind === kind && wait.ref_id === refId) this.clearAgentWait(agent);
  }

  clearAgentWait(agent) {
    this.db.prepare('DELETE FROM ledger_agent_wait WHERE team_id=? AND agent=?').run(this.teamId, agent);
    if (this.agentState(agent).state === 'waiting') this.putAgentState(agent, {state: 'idle'});
  }

  expireWaits(now = Date.now()) {
    return this.store.transaction(() => {
      const due = this.db.prepare(`SELECT agent FROM ledger_agent_wait
        WHERE team_id=? AND (kind!='review' OR deadline<=?)
        UNION SELECT s.agent FROM ledger_agent_state s
        LEFT JOIN ledger_agent_wait w ON w.team_id=s.team_id AND w.agent=s.agent
        WHERE s.team_id=? AND s.state='waiting' AND w.agent IS NULL`)
        .all(this.teamId, now, this.teamId);
      for (const {agent} of due) this.clearAgentWait(agent);
      return due.length;
    });
  }

  nextWaitDeadline() {
    return this.db.prepare("SELECT min(deadline) AS deadline FROM ledger_agent_wait WHERE team_id=? AND kind='review'")
      .get(this.teamId).deadline;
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

  removeAgent(agent) {
    const actor = text(agent);
    ensure(actor, 'agent', 'Agent不能为空');
    return this.store.transaction(() => {
      const existing = this.db.prepare('SELECT active FROM ledger_roster WHERE team_id=? AND agent=?')
        .get(this.teamId, actor);
      ensure(existing && existing.active === 1, 'not_found', `队伍中没有 ${actor}`);
      const remaining = this.db.prepare(`SELECT count(*) AS n FROM ledger_roster
        WHERE team_id=? AND active=1`).get(this.teamId).n;
      ensure(remaining > 1, 'agent', '不能移除队伍的最后一名Agent');
      this.db.prepare('UPDATE ledger_roster SET active=0 WHERE team_id=? AND agent=?')
        .run(this.teamId, actor);
      this.writeStream({kind: 'agent_removed', refId: actor, source: 'user',
        summary: `用户把 ${actor} 移出队伍`, indexText: ['agent', actor, 'removed'].join('\n'),
        payload: {agent: actor}});
      return {agent: actor, active: false};
    });
  }

  /** 对账用：把一批不在 Agent 库里的成员停用（不要求保留最后一名），并写 agent_removed 流。 */
  deactivateAgents(agents, reason = '不在 Agent 库') {
    const names = (Array.isArray(agents) ? agents : [agents]).map(text).filter(Boolean);
    if (!names.length) return [];
    return this.store.transaction(() => names.filter(actor => {
      const existing = this.db.prepare('SELECT active FROM ledger_roster WHERE team_id=? AND agent=?')
        .get(this.teamId, actor);
      if (!existing || existing.active !== 1) return false;
      this.db.prepare('UPDATE ledger_roster SET active=0 WHERE team_id=? AND agent=?')
        .run(this.teamId, actor);
      this.writeStream({kind: 'agent_removed', refId: actor, source: 'harness',
        summary: `${actor} 已从本会话移除（${reason}）`,
        indexText: ['agent', actor, 'removed', reason].join('\n'),
        payload: {agent: actor, reason}});
      return true;
    }));
  }

  appendMessage({kind, source, targets = [], taskId = null, eventId = null, replyTo = null,
    points = [], text: body, externalId = null}) {
    ensure(MESSAGE_KIND.has(kind), 'message', '消息类型不合法');
    const actor = text(source);
    ensure(actor, 'message', '发送者不能为空');
    const bodyText = text(body);
    ensure(bodyText, 'message', '消息正文不能为空');
    ensure(bodyText.length <= 20000, 'message', '消息正文不能超过20000字符');
    const info = normalizePoints(points);
    const to = DIRECT_KIND.has(kind) ? normalizeTargets(targets) : targets.map(text).filter(Boolean);
    if (DIRECT_KIND.has(kind)) {
      ensure(!to.includes(actor), 'targets', '不能向自己发送点对点消息');
      for (const target of to) ensure(!this.isAgentBlocked(target), 'agent_blocked', `Agent ${target} 已暂停活动，消息未投递`);
    }
    if (replyTo) ensure(this.getMessage(replyTo), 'not_found', `被回复消息不存在: ${replyTo}`);
    let task = null;
    let event = null;
    if (eventId) {
      event = this.getEvent(eventId);
      ensure(event, 'not_found', `事件不存在: ${eventId}`);
      ensure(!taskId || !event.task_id || event.task_id === taskId, 'message', '事件与任务不匹配');
      if (!taskId) taskId = event.task_id;
    }
    if (taskId) {
      task = this.getTask(taskId);
      ensure(task, 'not_found', `任务不存在: ${taskId}`);
    }
    return this.store.transaction(() => {
      if (externalId) {
        const existing = this.db.prepare('SELECT id FROM ledger_message WHERE team_id=? AND external_id=?')
          .get(this.teamId, text(externalId));
        if (existing) return this.getMessage(existing.id);
      }
      const id = this.nextId('M');
      const at = Date.now();
      this.db.prepare(`INSERT INTO ledger_message
        (id,team_id,kind,source,targets,task_id,event_id,reply_to,points,body,created_at,external_id)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`).run(id, this.teamId, kind, actor, json(to), taskId,
        eventId, replyTo, json(info), bodyText, at, externalId ? text(externalId) : null);
      const message = this.getMessage(id);
      const mount = event ? `（事件 ${event.id}${task ? ` / 任务 ${task.id}` : ''}）` : task ? `（任务 ${task.id}）` : '';
      const summary = kind === 'direct'
        ? `${actor} 向 ${to.join('、')} 发送消息${mount}`
        : kind === 'reply'
          ? `${actor} 回复 ${to.join('、')}${mount}`
          : kind === 'speech' ? `${actor} 向用户回复` : `${actor} 在群聊发言`;
      const shared = !DIRECT_KIND.has(kind);
      const indexText = [kind, id, actor, to.join(' '), task?.title, event?.title,
        shared ? info.map(point => point.text).join(' ') : '', shared ? bodyText : '']
        .filter(Boolean).join('\n');
      this.writeStream({kind: DIRECT_KIND.has(kind) ? 'direct_exchange' : kind,
        refId: id, taskId, eventId, source: actor, summary, indexText,
        payload: shared ? {message, task, event} : {message_id: message.id, source: actor,
          targets: to, task, event}});
      return message;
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
    const task = message.task_id ? this.getTask(message.task_id) : null;
    const event = message.event_id ? this.getEvent(message.event_id) : null;
    const lines = [`[点对点 ${message.id}] ${message.source} -> ${message.targets.join('、')}`];
    if (task) lines.push(`任务 ${task.id} ${task.title}（${task.status}）`);
    if (event) lines.push(`事项 ${event.id} ${event.title}（${event.status}）`);
    if (message.reply_to) lines.push(`回复自 ${message.reply_to}`);
    if (message.points.length) {
      lines.push('信息点:');
      for (const point of message.points) lines.push(`- ${point.id} ${point.text}`);
    }
    lines.push(`自由信息: ${message.body}`);
    return lines.join('\n');
  }

  broadcastEntries(agent, cursor, publicOnly = false) {
    const rows = this.db.prepare(`SELECT s.seq, s.at, s.kind, m.source, m.body FROM stream s
      JOIN ledger_message m ON m.id = s.ref_id
      WHERE s.seq > ? AND s.kind IN ('team_broadcast', 'speech') AND m.team_id = ? AND m.source != ?
      AND (? = 0 OR s.kind = 'speech')
      AND EXISTS (SELECT 1 FROM json_each(m.targets) WHERE value = ?)
      ORDER BY s.seq`).all(cursor, this.teamId, agent, publicOnly ? 1 : 0, agent);
    return rows.map(row => {
      const isSpeech = row.kind === 'speech';
      const label = isSpeech ? `Agent ${row.source} 向用户回复` : `team_broadcast #${row.seq} ${row.source}`;
      const text = isSpeech ? `[speech #${row.seq}] ${label}\n${row.body}` : `[${label}] ${row.body}`;
      return {seq: row.seq, source: row.source, message: {role: 'user', timestamp: row.at,
        teamBroadcastSeq: row.seq, streamKind: row.kind, streamSource: row.source,
        content: [{type: 'text', text}]}};
    });
  }

  preloadBroadcasts(agent, cursor = 0) {
    const entries = this.broadcastEntries(agent, cursor);
    return {cursor: entries.at(-1)?.seq ?? cursor, messages: entries.map(entry => entry.message)};
  }

  interAgentEntries(agent, inboxCursor, broadcastCursor) {
    const unread = this.inbox(agent, {since: inboxCursor, withStreamSeq: true});
    const direct = unread.filter(message => message.stream_seq !== null).map(message => ({
      seq: message.stream_seq, message: {role: 'user', timestamp: message.created_at,
        streamKind: 'direct', streamSource: message.source,
        content: [{type: 'text', text: this.renderInbox(message)}]}
    }));
    const broadcasts = this.broadcastEntries(agent, broadcastCursor);
    return {entries: [...direct, ...broadcasts].sort((left, right) => left.seq - right.seq),
      inboxCursor: unread.at(-1)?.seq ?? inboxCursor,
      broadcastCursor: broadcasts.at(-1)?.seq ?? broadcastCursor};
  }

  preloadInterAgent(agent, inboxCursor, broadcastCursor) {
    const {entries, ...cursors} = this.interAgentEntries(agent, inboxCursor, broadcastCursor);
    return {...cursors, messages: entries.map(entry => entry.message)};
  }

  isAgentBlocked(agent) {
    return this.store.get(`agent-reception:${agent}`)?.blocked === true;
  }

  preload(agent, {chatCursor = 0, inboxCursor = 0, broadcastCursor = 0, chatLimit = 50} = {}) {
    if (this.isAgentBlocked(agent)) return {messages: [], chatCursor, inboxCursor, broadcastCursor};
    const sharedKinds = ['task_created', 'task_updated', 'task_closed', 'event_created',
      'event_updated', 'event_closed', 'direct_exchange', 'chat', 'user', 'system',
      'handoff', 'agent_waiting', 'agent_added', 'agent_removed', 'review_requested', 'review_result',
      'agent_reception_changed', 'agent_status_changed'];
    // 必须按游标升序取：DESC LIMIT 只取最新 N 条、却把游标推到最新，会把中间未投递的事件永久跳过。
    const rows = this.db.prepare(`SELECT * FROM stream
      WHERE team_id=? AND seq>? AND (source IS NULL OR source!=?)
      AND kind IN (${sharedKinds.map(() => '?').join(',')})
      AND (kind NOT IN ('review_requested','review_result') OR
        CASE kind WHEN 'review_requested' THEN json_extract(payload, '$.review.reviewer')
          ELSE json_extract(payload, '$.review.requester') END = ?)
      ORDER BY seq ASC LIMIT ?`).all(this.teamId, Number(chatCursor) || 0, agent, ...sharedKinds, agent, chatLimit);
    const entries = rows.map(row => {
      const payload = parse(row.payload, {});
      let body = row.summary;
      if (row.kind === 'chat' || row.kind === 'user') {
        body = payload.message?.body || payload.message?.text || payload.text || row.summary;
        // 定向提示：本条点名了别人，就明确告诉没被点名的成员「不必回复」（消息本身仍广播给全体）。
        if (row.kind === 'user') {
          const mentioned = [...String(body).matchAll(/(?:^|[\s,，;；])@([\p{L}\p{N}_-]+)(?![\p{L}\p{N}_-])/gu)]
            .map(match => match[1]);
          const addressed = mentioned.map(name => name.toLowerCase());
          if (addressed.length && !addressed.includes('all') && !addressed.includes(agent.toLowerCase())) {
            body += `\n（本条点名 ${mentioned.map(name => `@${name}`).join(' ')}，你不必回复）`;
          }
        }
      } else if (row.kind === 'review_requested' || row.kind === 'review_result') {
        body = `${row.ref_id} ${row.summary}\n${payload.review?.note || payload.review?.evidence || ''}`;
      }
      if (['agent_status_changed', 'agent_reception_changed', 'agent_added', 'agent_removed'].includes(row.kind)) {
        body = `[Harness 队友状态通知；非用户指令] ${body}`;
      }
      return {seq: row.seq, message: {role: 'user', timestamp: row.at, teamChatSeq: row.seq,
        streamKind: row.kind, streamSource: row.source,
        content: [{type: 'text', text: `[${row.kind} #${row.seq}] ${body}`}]}};
    });
    const interAgent = this.interAgentEntries(agent, inboxCursor, broadcastCursor);
    entries.push(...interAgent.entries);
    entries.sort((left, right) => left.seq - right.seq);
    const messages = entries.map(entry => entry.message);
    const chatCursorNext = rows.length ? Math.max(chatCursor, rows.at(-1).seq) : chatCursor;
    return {messages, chatCursor: chatCursorNext, inboxCursor: interAgent.inboxCursor,
      broadcastCursor: interAgent.broadcastCursor};
  }

  getMessage(id) {
    const row = this.db.prepare('SELECT * FROM ledger_message WHERE id=?').get(id);
    if (!row) return undefined;
    return {...row, targets: parse(row.targets, []), points: parse(row.points, []),
      created_at: Number(row.created_at)};
  }

  userMessageSeq(id) {
    return this.db.prepare("SELECT seq FROM stream WHERE team_id=? AND kind='user' AND ref_id=?")
      .get(this.teamId, id).seq;
  }

  userBroadcast({text: body, targets = [], resetState = true}) {
    const message = this.appendMessage({kind: 'user', source: 'user', targets, text: body});
    if (resetState) for (const agent of targets) this.putAgentState(agent, {state: 'idle'});
    return message;
  }

  handoff(agent, reason) {
    const actor = text(agent);
    const why = text(reason);
    ensure(actor && why, 'handoff', '交还控制权须说明Agent与原因');
    return this.appendMessage({kind: 'handoff', source: actor, targets: ['user'], text: why});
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

  streamSince(seq = 0, {kinds = null, limit = 100} = {}) {
    ensure(Number.isInteger(limit) && limit > 0 && limit <= 500, 'stream', 'limit须为1–500');
    const filters = ['seq > ?'];
    const params = [Number(seq) || 0];
    if (kinds) {
      ensure(Array.isArray(kinds) && kinds.length, 'stream', 'kinds须为非空数组');
      filters.push(`kind IN (${kinds.map(() => '?').join(',')})`);
      params.push(...kinds);
    }
    return this.db.prepare(`SELECT * FROM stream WHERE ${filters.join(' AND ')}
      ORDER BY seq LIMIT ?`).all(...params, limit)
      .map(row => ({...row, payload: parse(row.payload, {})}));
  }

  getStream(seq) {
    const row = this.db.prepare('SELECT * FROM stream WHERE seq=?').get(seq);
    return row ? {...row, payload: parse(row.payload, {})} : undefined;
  }

  view({query = '', kinds = null, taskId = null, eventId = null, agent = null,
    limit = 20, cursor = null, agentContext = false} = {}) {
    ensure(Number.isInteger(limit) && limit > 0 && limit <= 100, 'view', 'limit须为1–100');
    const needle = text(query);
    const filters = [];
    const params = [];
    if (agentContext) filters.push("ledger_search.kind != 'speech'");
    if (kinds) {
      ensure(Array.isArray(kinds) && kinds.length, 'view', 'kinds须为非空数组');
      const groups = {task: ['task_created', 'task_updated', 'task_closed'],
        item: ['event_created', 'event_updated', 'event_closed', 'review_requested', 'review_result'],
        event: ['event_created', 'event_updated', 'event_closed', 'review_requested', 'review_result'],
        chat: ['user', 'speech', 'chat', 'team_broadcast'], message: ['direct_exchange'],
        agent: ['agent_added', 'agent_removed', 'agent_waiting'],
        system: ['system', 'help']};
      const expanded = [...new Set(kinds.flatMap(kind => groups[kind] || [kind]))];
      filters.push(`ledger_search.kind IN (${expanded.map(() => '?').join(',')})`);
      params.push(...expanded);
    }
    if (taskId) { filters.push('ledger_search.task_id=?'); params.push(taskId); }
    if (eventId) { filters.push('ledger_search.event_id=?'); params.push(eventId); }
    if (agent) {
      filters.push('(s.source=? OR instr(s.index_text, ?) > 0)');
      params.push(agent, agent);
    }
    if (cursor !== null) { filters.push('ledger_search.rowid < ?'); params.push(Number(cursor)); }
    const where = filters.length ? ` AND ${filters.join(' AND ')}` : '';
    let rows;
    if (!needle) {
      rows = this.db.prepare(`SELECT ledger_search.rowid AS seq, ledger_search.kind AS kind,
        ledger_search.ref_id AS ref_id, ledger_search.task_id AS task_id,
        ledger_search.event_id AS event_id, s.source AS source, s.summary AS summary,
        s.at AS at, 0 AS score FROM ledger_search JOIN stream s ON s.seq=ledger_search.rowid
        WHERE 1=1 ${where} ORDER BY ledger_search.rowid DESC LIMIT ?`).all(...params, limit);
    } else if (needle.length >= 3) {
      const match = needle.split(/\s+/).filter(Boolean)
        .map(term => `"${term.replace(/"/g, '""')}"`).join(' AND ');
      rows = this.db.prepare(`SELECT ledger_search.rowid AS seq, ledger_search.kind AS kind,
        ledger_search.ref_id AS ref_id, ledger_search.task_id AS task_id,
        ledger_search.event_id AS event_id, s.source AS source, s.summary AS summary,
        s.at AS at, bm25(ledger_search) AS score
        FROM ledger_search JOIN stream s ON s.seq=ledger_search.rowid
        WHERE ledger_search MATCH ? ${where} ORDER BY score LIMIT ?`).all(match, ...params, limit);
    } else {
      const escaped = needle.replace(/[\\%_]/g, value => `\\${value}`);
      rows = this.db.prepare(`SELECT ledger_search.rowid AS seq, ledger_search.kind AS kind,
        ledger_search.ref_id AS ref_id, ledger_search.task_id AS task_id,
        ledger_search.event_id AS event_id, s.source AS source, s.summary AS summary,
        s.at AS at, 0 AS score FROM ledger_search JOIN stream s ON s.seq=ledger_search.rowid
        WHERE s.index_text LIKE ? ESCAPE '\\' ${where} ORDER BY ledger_search.rowid DESC LIMIT ?`)
        .all(`%${escaped}%`, ...params, limit);
    }
    return {query: needle, hits: rows, next_cursor: rows.at(-1)?.seq ?? null};
  }

  rebuildIndex() {
    return this.store.transaction(() => {
      this.db.exec('DELETE FROM ledger_search');
      const rows = this.db.prepare(`SELECT seq,kind,ref_id,task_id,event_id,index_text
        FROM stream ORDER BY seq`).all();
      const insert = this.db.prepare(`INSERT INTO ledger_search
        (rowid,index_text,kind,ref_id,task_id,event_id) VALUES (?,?,?,?,?,?)`);
      for (const row of rows) insert.run(row.seq, row.index_text, row.kind, row.ref_id,
        row.task_id, row.event_id);
      return {stream: rows.length, index: this.db.prepare('SELECT count(*) AS n FROM ledger_search').get().n};
    });
  }

  taskText(task) {
    return ['task', task.id, task.title, task.status, task.owner, task.participants.join(' '),
      task.goal, task.acceptance].filter(Boolean).join('\n');
  }

  eventText(event, task) {
    return ['event', event.id, event.kind, event.title, event.status, event.assignee.join(' '),
      task?.title, event.spec].filter(Boolean).join('\n');
  }
}
