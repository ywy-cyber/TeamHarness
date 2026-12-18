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

  finish(id, status = 'finished') {
    this.database.prepare(`
      UPDATE team_dispatch SET status = ? WHERE id = ? AND status = 'claimed'
    `).run(status, id);
  }
}
