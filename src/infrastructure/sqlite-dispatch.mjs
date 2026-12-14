import {ensure} from './config.mjs';

export class SqliteDispatch {
  constructor(store) {
    this.database = store.database;
    this.database.exec(`
      CREATE TABLE IF NOT EXISTS team_dispatch (
        id INTEGER PRIMARY KEY,
        generation INTEGER NOT NULL,
        agent TEXT NOT NULL,
        context TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('pending','claimed','finished','needs_check','discarded')),
        claimant_pid INTEGER,
        session_id TEXT
      );
      DROP INDEX IF EXISTS team_dispatch_pending;
      CREATE INDEX IF NOT EXISTS team_dispatch_status ON team_dispatch(status, generation, id);
    `);
  }

  enqueue(generation, agent, context) {
    return Number(this.database.prepare(`
      INSERT INTO team_dispatch(generation, agent, context, status) VALUES (?, ?, ?, 'pending')
    `).run(generation, agent, JSON.stringify(context)).lastInsertRowid);
  }

  pending(generation) {
    return this.database.prepare(`
      SELECT id, agent, context FROM team_dispatch WHERE generation = ? AND status = 'pending' ORDER BY id
    `).all(generation).map(row => ({...row, context: JSON.parse(row.context)}));
  }

  claim(id, generation) {
    return Boolean(this.database.prepare(`
      UPDATE team_dispatch AS candidate SET status = 'claimed', claimant_pid = ?
      WHERE id = ? AND generation = ? AND status = 'pending' AND NOT EXISTS (
        SELECT 1 FROM team_dispatch AS prior WHERE prior.generation = candidate.generation
        AND prior.agent = candidate.agent AND
        (prior.status IN ('claimed', 'needs_check') OR (prior.status = 'pending' AND prior.id < candidate.id))
      )
    `).run(process.pid, id, generation).changes);
  }

  hasOutstanding(generation, agent) {
    return Boolean(this.database.prepare(`
      SELECT 1 FROM team_dispatch WHERE generation = ? AND agent = ?
      AND status IN ('pending', 'claimed', 'needs_check') LIMIT 1
    `).get(generation, agent));
  }

  isClaimed(id) {
    return Boolean(this.database.prepare("SELECT 1 FROM team_dispatch WHERE id = ? AND status = 'claimed'").get(id));
  }

  interruptActor(generation, agent, chatSeq) {
    this.database.prepare(`
      UPDATE team_dispatch SET status = 'discarded'
      WHERE generation = ? AND agent = ? AND status IN ('pending', 'claimed')
        AND COALESCE(json_extract(context, '$.chatSeq'), 0) != ?
    `).run(generation, agent, chatSeq);
  }

  finish(id, status = 'finished') {
    this.database.prepare(`
      UPDATE team_dispatch SET status = ? WHERE id = ? AND status = 'claimed'
    `).run(status, id);
  }

  finishDelivered(id, generation) {
    this.database.prepare(`
      UPDATE team_dispatch SET status = 'finished' WHERE id = ? AND generation = ? AND status = 'pending'
    `).run(id, generation);
  }

  bindSession(id, sessionId) {
    this.database.prepare(`
      UPDATE team_dispatch SET session_id = ? WHERE id = ? AND status = 'claimed'
    `).run(sessionId, id);
  }

  discardBefore(generation) {
    this.database.prepare(`
      UPDATE team_dispatch SET status = 'discarded'
      WHERE generation < ? AND status IN ('pending', 'claimed')
    `).run(generation);
  }

  /** 对账用：把一个成员的未完成派发全部作废（任意 generation），避免幽灵成员残留。 */
  discardAgent(agent) {
    return Number(this.database.prepare(`
      UPDATE team_dispatch SET status = 'discarded'
      WHERE agent = ? AND status IN ('pending', 'claimed', 'needs_check')
    `).run(agent).changes);
  }

  /** 核对入口：把 needs_check 的记录裁决为 finished 或 discarded（解除对该 Agent 的阻塞）。 */
  resolve(id, status) {
    ensure(['finished', 'discarded'].includes(status), 'config', '只能裁决为 finished 或 discarded');
    return Number(this.database.prepare(`
      UPDATE team_dispatch SET status = ? WHERE id = ? AND status = 'needs_check'
    `).run(status, id).changes);
  }

  recover(isAlive) {
    const claimed = this.database.prepare(`
      SELECT id, claimant_pid FROM team_dispatch WHERE status = 'claimed'
    `).all();
    for (const {id, claimant_pid: pid} of claimed) {
      if (!isAlive(pid)) this.finish(id, 'needs_check');
    }
  }

  hasUnfinished() {
    return Boolean(this.database.prepare(`SELECT 1 FROM team_dispatch
      WHERE status IN ('pending', 'claimed', 'needs_check') LIMIT 1`).get());
  }

  needsCheck() {
    return this.database.prepare(`
      SELECT id, generation, agent, context, session_id
      FROM team_dispatch WHERE status = 'needs_check' ORDER BY id
    `).all().map(row => ({...row, context: JSON.parse(row.context)}));
  }
}
