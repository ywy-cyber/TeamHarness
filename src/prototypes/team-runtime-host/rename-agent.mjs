import {ensure} from '../../infrastructure/config.mjs';

function moveReferences(record, previous, id) {
  const replace = name => name === previous ? id : name;
  for (const field of ['source', 'agent', 'actor']) {
    if (record[field] === previous) record[field] = id;
  }
  for (const field of ['agents', 'targets', 'commanders', 'interruptedAgents', 'busyAgents']) {
    if (Array.isArray(record[field])) record[field] = record[field].map(replace);
  }
  for (const field of ['workspace_prompt', 'dispatches', 'reports', 'member_status', 'stagnation']) {
    const map = record[field];
    if (!map || typeof map !== 'object' || !Object.hasOwn(map, previous)) continue;
    ensure(!Object.hasOwn(map, id), 'conflict', '新 ID 在历史记录中已被占用');
    map[id] = map[previous];
    delete map[previous];
  }
  if (record.message && typeof record.message === 'object') moveReferences(record.message, previous, id);
  if (record.agent_ref?.id === previous) record.agent_ref.id = id;
}

function migrateContext(db, schema, previous, id) {
  const update = db.prepare(`UPDATE ${schema}.context_log_entry SET payload=? WHERE history_key=? AND seq=?`);
  const rows = db.prepare(`SELECT history_key,seq,payload FROM ${schema}.context_log_entry
    WHERE instr(payload,?)>0 AND (json_extract(payload,'$.message.streamSource')=?
      OR json_type(payload,'$.workspaceChange.fixed')='text' OR json_type(payload,'$.teamSnapshot')='object')`)
    .all(previous, previous);
  for (const {history_key, seq, payload} of rows) {
    const entry = JSON.parse(payload);
    if (entry.message?.streamSource === previous) entry.message.streamSource = id;
    if (typeof entry.workspaceChange?.fixed === 'string') {
      entry.workspaceChange.fixed = entry.workspaceChange.fixed.replace(/@([A-Za-z0-9_-]+)/g,
        (mention, name) => name === previous ? `@${id}` : mention);
    }
    if (entry.teamSnapshot?.streamKind === 'team_snapshot') {
      const block = entry.teamSnapshot.content[0];
      const lines = block.text.split('\n');
      const peers = JSON.parse(lines[1]);
      for (const peer of peers) if (peer.agent === previous) peer.agent = id;
      lines[1] = JSON.stringify(peers);
      block.text = lines.join('\n');
    }
    const next = JSON.stringify(entry);
    if (next !== payload) update.run(next, history_key, seq);
  }
}

function migrate(db, schema, previous, id) {
  const exists = table => db.prepare(`SELECT 1 FROM ${schema}.sqlite_master WHERE type='table' AND name=?`).get(table);
  const records = `${schema}.records`;
  ensure(!db.prepare(`SELECT 1 FROM ${schema}.ledger_roster WHERE agent=? COLLATE NOCASE AND agent<>?`).get(id, previous),
    'conflict', '新 ID 已有关联会话历史');
  const teams = db.prepare(`SELECT team_id FROM ${schema}.ledger_roster WHERE agent=?`).all(previous);
  if (teams.length) {
    ensure(!db.prepare(`SELECT 1 FROM ${schema}.team_dispatch WHERE status NOT IN ('finished','discarded')`).get() &&
      !db.prepare(`SELECT 1 FROM ${schema}.ledger_agent_wait`).get() &&
      !db.prepare(`SELECT 1 FROM ${records} WHERE key GLOB 'async-tool:*'
        OR (key GLOB 'question:Q-*' AND json_extract(value,'$.answer') IS NULL)
        OR (key GLOB 'goal:G-*' AND json_extract(value,'$.status')='running')`).get(),
    'session_busy', '关联会话有执行、等待或待核对事项，请处理完再改 ID');
  }
  for (const table of ['ledger_roster', 'ledger_agent_state', 'ledger_agent_wait', 'team_dispatch', 'workspace_prompt_version']) {
    if (exists(table)) db.prepare(`UPDATE ${schema}.${table} SET agent=? WHERE agent=?`).run(id, previous);
  }
  for (const table of ['context_log_meta', 'context_log_entry']) {
    if (exists(table)) db.prepare(`UPDATE ${schema}.${table} SET history_key=? WHERE history_key=?`)
      .run(`context-history:agent:${id}`, `context-history:agent:${previous}`);
  }
  if (exists('context_log_entry')) migrateContext(db, schema, previous, id);
  for (const prefix of ['agent-library-counter', 'agent-settings', 'agent-role', 'agent-activity', 'agent-reception',
    'commander', 'context-usage', 'team-broadcast-seen', 'context-history:agent']) {
    db.prepare(`UPDATE ${records} SET key=? WHERE key=?`).run(`${prefix}:${id}`, `${prefix}:${previous}`);
  }
  for (const prefix of ['agent-transcript', 'agent-library']) {
    const start = `${prefix}:${previous}:`;
    db.prepare(`UPDATE ${records} SET key=?||substr(key,?) WHERE key GLOB ?`)
      .run(`${prefix}:${id}:`, start.length + 1, `${start}*`);
  }
  const update = db.prepare(`UPDATE ${records} SET value=? WHERE key=?`);
  for (const {key, value} of db.prepare(`SELECT key,value FROM ${records} WHERE key GLOB 'conversation:*'
    OR key GLOB 'conversation-config:*' OR key GLOB 'goal:G-*' OR key GLOB 'question:Q-*'
    OR key GLOB 'session:*' OR key=? OR key GLOB ?`).all(`agent-role:${id}`, `agent-library:${id}:*`)) {
    const record = JSON.parse(value);
    if (record.archived_at) continue;
    if (key.startsWith('agent-library:')) record.id = id;
    else moveReferences(record, previous, id);
    const next = JSON.stringify(record);
    if (next !== value) update.run(next, key);
  }
  db.prepare(`UPDATE ${schema}.ledger_message SET source=? WHERE source=?`).run(id, previous);
  db.prepare(`UPDATE ${schema}.stream SET ref_id=? WHERE ref_id=? AND kind IN
    ('agent_added','agent_removed','agent_status_changed','agent_reception_changed','context_compacted')`).run(id, previous);
  db.prepare(`UPDATE ${schema}.ledger_search SET ref_id=? WHERE ref_id=? AND kind IN
    ('agent_added','agent_removed','agent_status_changed','agent_reception_changed','context_compacted')`).run(id, previous);
  db.prepare(`UPDATE ${schema}.ledger_message SET targets=(SELECT json_group_array(CASE WHEN value=? THEN ? ELSE value END)
    FROM json_each(targets)) WHERE EXISTS(SELECT 1 FROM json_each(targets) WHERE value=?)`).run(previous, id, previous);
  const stream = db.prepare(`UPDATE ${schema}.stream SET source=?,payload=?,summary=?,index_text=? WHERE seq=?`);
  const search = db.prepare(`UPDATE ${schema}.ledger_search SET index_text=? WHERE rowid=?`);
  for (const row of db.prepare(`SELECT seq,kind,source,payload,summary,index_text FROM ${schema}.stream WHERE source=? OR instr(payload,?)>0`)
    .all(previous, JSON.stringify(previous))) {
    const payload = JSON.parse(row.payload);
    if (payload && typeof payload === 'object') moveReferences(payload, previous, id);
    const source = row.source === previous ? id : row.source;
    let summary = row.summary;
    let indexed = row.index_text;
    const message = payload?.message ?? payload;
    if (['speech','team_broadcast','private_user','direct_exchange','user'].includes(row.kind) &&
      Array.isArray(message?.targets) && message.source === source) {
      const parts = indexed.split('\n');
      if (parts.length >= 4) {
        parts[2] = source;
        parts[3] = message.targets.join(' ');
        if (row.kind === 'direct_exchange') {
          summary = `${source} ${parts[0] === 'reply' ? '回复' : '向'} ${message.targets.join('、')}${parts[0] === 'reply' ? '' : ' 发送消息'}`;
        } else if (row.source === previous && summary.startsWith(`${previous} `)) {
          summary = id + summary.slice(previous.length);
          if (parts.at(-1) === row.summary) parts[parts.length - 1] = summary;
        }
        indexed = parts.join('\n');
      }
    }
    stream.run(source, JSON.stringify(payload), summary, indexed, row.seq);
    if (indexed !== row.index_text) search.run(indexed, row.seq);
  }
  for (const {team_id} of teams) {
    const summary = `Agent @${previous} 已更名为 @${id}，仍是同一成员。历史消息中的旧称保持原样，后续请使用新 ID。`;
    const receipt = db.prepare(`INSERT INTO ${schema}.stream(team_id,kind,source,summary,index_text,payload,at)
      VALUES (?,'system','harness',?,?,?,?)`).run(team_id, summary, summary, JSON.stringify({previous, id}), Date.now());
    db.prepare(`INSERT INTO ${schema}.ledger_search(rowid,index_text,kind) VALUES (?,?,'system')`)
      .run(receipt.lastInsertRowid, summary);
  }
}

export function renameAgent(db, previous, id, files) {
  ensure([previous, id].every(name => /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(name)) &&
    previous !== id && id.length <= 32 && !/^(user|system|harness|all)$/i.test(id), 'config', 'Agent ID 无效');
  ensure(files.length <= 10, 'config', '关联会话超过 SQLite 单次迁移上限，未修改任何 ID');
  const schemas = ['main'];
  try {
    for (const file of files) {
      const schema = `session${schemas.length}`;
      db.prepare(`ATTACH DATABASE ? AS ${schema}`).run(file);
      schemas.push(schema);
    }
    db.exec('BEGIN IMMEDIATE');
    const versions = db.prepare("SELECT json_extract(value,'$.id') AS name FROM records WHERE key GLOB 'agent-library:*'").all();
    ensure(versions.some(row => row.name === previous), 'not_found', '原 Agent 不存在');
    ensure(!versions.some(row => row.name !== previous && row.name.toLowerCase() === id.toLowerCase()),
      'conflict', '新 ID 已存在');
    for (const schema of schemas) migrate(db, schema, previous, id);
    db.exec('COMMIT');
    return {previous, id};
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK');
    throw error;
  } finally {
    for (const schema of schemas.slice(1)) db.exec(`DETACH DATABASE ${schema}`);
  }
}
