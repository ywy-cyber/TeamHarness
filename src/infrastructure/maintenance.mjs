import {createHash} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {ensure} from './config.mjs';
import {auditCutover} from './cutover-audit.mjs';

const sha256 = value => typeof value === 'string' ? createHash('sha256').update(value, 'utf8').digest('hex') : null;

export function maintenance(args) {
  const [operation, flag, filename] = args;
  if (operation === 'discard-dispatch') return discardDispatch(args.slice(1));
  if (operation === 'cutover-audit') {
    ensure(flag === '--db' && filename && args.length === 3, 'maintenance_usage',
      '用法：maintenance cutover-audit --db MAIN_DB');
    return auditCutover(filename);
  }
  ensure(false, 'maintenance_usage', '用法：maintenance cutover-audit|discard-dispatch');
}

// Operator must stop the service before applying. Never replay a dispatch.
function discardDispatch(args) {
  const [dbFlag, file, idFlag, rawId, ...rest] = args;
  const apply = rest.length === 2 && rest[0] === '--apply' && /^[a-f0-9]{64}$/.test(rest[1]);
  const id = Number(rawId);
  ensure(dbFlag === '--db' && file && idFlag === '--id' && /^[1-9][0-9]*$/.test(rawId ?? '') &&
    Number.isSafeInteger(id) && (apply || rest.length === 0), 'maintenance_usage',
  '用法：maintenance discard-dispatch --db SESSION_DB --id ID [--apply PREVIEW_TOKEN]（应用前停服）');
  const target = path.resolve(file);
  ensure(fs.lstatSync(target).isFile() && fs.realpathSync(target) === target,
    'maintenance_mismatch', '会话库须为普通文件，不接受符号链接');
  const database = new DatabaseSync(target, {readOnly: !apply});
  try {
    database.exec(apply ? 'BEGIN IMMEDIATE' : 'BEGIN');
    const row = database.prepare('SELECT * FROM team_dispatch WHERE id=?').get(id);
    ensure(row?.status === 'needs_check', 'maintenance_mismatch', '指定派发不在待核对状态');
    const current = database.prepare("SELECT value FROM records WHERE key='control:run-generation'").get()?.value ?? null;
    const stat = fs.statSync(target);
    const token = sha256(JSON.stringify([target, stat.dev, stat.ino, current, row]));
    if (apply) {
      ensure(token === rest[1], 'maintenance_mismatch', '预览已过期，未修改派发');
      ensure(!database.prepare("SELECT 1 FROM team_dispatch WHERE status='claimed' LIMIT 1").get(),
        'maintenance_mismatch', '仍有认领派发，未修改数据库');
      ensure(database.prepare("UPDATE team_dispatch SET status='discarded' WHERE id=? AND status='needs_check' AND generation=?").run(id,row.generation).changes === 1,
        'maintenance_mismatch', '派发已改变');
      database.prepare(`UPDATE ledger_agent_state SET state=CASE WHEN EXISTS (
          SELECT 1 FROM ledger_agent_wait w WHERE w.team_id=ledger_agent_state.team_id
          AND w.agent=ledger_agent_state.agent AND w.kind='review' AND w.deadline>?
        ) THEN 'waiting' ELSE 'idle' END, updated_at=? WHERE agent=? AND state='error'
        AND NOT EXISTS (SELECT 1 FROM team_dispatch d WHERE d.agent=? AND d.status='needs_check')`)
        .run(Date.now(),Date.now(),row.agent,row.agent);
    }
    database.exec('COMMIT');
    return {mode: apply ? 'applied' : 'preview', operation: 'discard-dispatch', database: target,
      id, agent: row.agent, generation: row.generation, status: apply ? 'discarded' : 'needs_check', ...(apply ? {} : {token})};
  } finally { database.close(); }
}
