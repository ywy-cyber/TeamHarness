import {createHash} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {ensure} from './config.mjs';
import {auditCutover} from './cutover-audit.mjs';

const conversation = 'ba745b17-a614-4c1c-a3f8-33e379d93cbe';
const run = '6294426f-08c7-4d58-a30c-c6a857c3906d';
const messageIds = ['M-0001', 'M-0002'];
const runKey = `session:${run}`;
const bodyDigests = [
  'e427ae0f8aa8507dbe01b609786a29c9493f9d6be2c7d816114c09e93fbe0795',
  '8711c7d9be87b9ed64e2aab31be51b593c526c2df936a4c578c38f3341802ade',
];
const indexDigests = [
  '9297735e83e63858693a9910b3a98dc4a04881b37cc8db57c59485fd6a634a13',
  '38f72d6107cd79b4bacf33e133da7a181be630643e6d5a7a6fbecd3c0b138436',
];
const payloadDigests = [
  '7f1464066003651e022dfbd967e32656c50cfa6a6798ad184feb79ea57165c28',
  '6056b5acda0acb6eeded62adc1bb2ab8105b98e32f986ad01e19134367fb9a95',
];
const runDigest = '6acee42920e8c7c0eb078b1c81d9c0dc25a02a5fdef9f79cb34377efca56de20';
const sha256 = value => typeof value === 'string' ? createHash('sha256').update(value, 'utf8').digest('hex') : null;

function inspect(database) {
  database.function('maintenance_sha256', {deterministic: true}, sha256);
  const messages = database.prepare(`SELECT seq, id, kind, source FROM ledger_message
    WHERE team_id='default' AND task_id IS NULL AND event_id IS NULL AND reply_to IS NULL
    AND ((id=? AND seq=1 AND kind='user' AND source='user' AND maintenance_sha256(body)=?)
      OR (id=? AND seq=2 AND kind='speech' AND source='DeepSeek-A' AND maintenance_sha256(body)=?))
    ORDER BY seq`).all(messageIds[0], bodyDigests[0], messageIds[1], bodyDigests[1]);
  ensure(messages.length === 2, 'maintenance_mismatch', '验收消息身份、完整正文指纹或数量不符');
  const stream = database.prepare(`SELECT seq, kind, ref_id, source, team_id,
      task_id, event_id, maintenance_sha256(payload) AS payload_digest,
      maintenance_sha256(index_text) AS index_digest
    FROM stream WHERE ref_id IN (?,?) ORDER BY seq`).all(...messageIds);
  const index = database.prepare(`SELECT rowid AS seq, kind, ref_id, task_id, event_id,
      maintenance_sha256(index_text) AS index_digest
    FROM ledger_search WHERE rowid IN (1,2) OR ref_id IN (?,?) ORDER BY rowid`).all(...messageIds);
  ensure([stream, index].every(rows => rows.length === 2 && rows.every((row, offset) =>
    row.seq === messages[offset].seq && row.ref_id === messages[offset].id &&
    row.kind === messages[offset].kind && row.task_id === null && row.event_id === null &&
    row.index_digest === indexDigests[offset])) &&
    stream.every((row, offset) => row.team_id === 'default' && row.payload_digest === payloadDigests[offset] &&
      row.source === messages[offset].source), 'maintenance_mismatch', '验收流或索引的身份或数量不符');
  const record = database.prepare(`SELECT 1 FROM records
    WHERE key=? AND maintenance_sha256(value)=?`).get(runKey, runDigest);
  const trace = database.prepare(`SELECT seq, json_extract(event,'$.kind') AS kind FROM runtime_trace
    WHERE json_extract(event,'$.run_id')=? ORDER BY seq`).all(run);
  ensure(record && trace.length === 2 && trace[0].seq === 1 && trace[0].kind === 'run_started' &&
    trace[1].seq === 2 && trace[1].kind === 'run_finished', 'maintenance_mismatch', '独占验收运行或轨迹不符');
  ensure(!database.prepare('SELECT 1 FROM ledger_message WHERE reply_to IN (?,?) LIMIT 1').get(...messageIds) &&
    !database.prepare('SELECT 1 FROM team_dispatch WHERE session_id=? LIMIT 1').get(run),
  'maintenance_mismatch', '验收消息或运行存在关联记录');
}

export function maintenance(args) {
  const [operation, flag, filename, apply, ...rest] = args;
  if (operation === 'cutover-audit') {
    ensure(flag === '--db' && filename && args.length === 3, 'maintenance_usage',
      '用法：maintenance cutover-audit --db MAIN_DB');
    return auditCutover(filename);
  }
  ensure(operation === 'remove-baizhi-browser-smoke' && flag === '--db' && filename &&
    (apply === undefined || apply === '--apply') && rest.length === 0,
  'maintenance_usage', '用法：maintenance remove-baizhi-browser-smoke --db MAIN_DB [--apply]');
  const mainPath = fs.realpathSync(filename);
  ensure(fs.statSync(mainPath).isFile(), 'maintenance_usage', '主库路径须为普通文件');
  const main = new DatabaseSync(mainPath, {readOnly: true});
  try {
    const entry = main.prepare(`SELECT 1 FROM records WHERE key=?
      AND json_extract(value,'$.id')=? AND json_extract(value,'$.title')='验收 · 百智云浏览器'`)
      .get(`conversation:${conversation}`, conversation);
    ensure(entry, 'maintenance_mismatch', '主库缺少指定验收会话');
  } finally {
    main.close();
  }
  const target = path.join(`${mainPath}.conversations`, `${conversation}.sqlite`);
  ensure(fs.lstatSync(target).isFile() && fs.realpathSync(target) === target,
    'maintenance_mismatch', '会话库须为指定路径下的普通文件');
  const database = new DatabaseSync(target, {readOnly: !apply});
  try {
    database.exec(apply ? 'PRAGMA locking_mode=EXCLUSIVE; BEGIN EXCLUSIVE' : 'BEGIN');
    try {
      inspect(database);
      if (apply) {
        ensure(!database.prepare(`SELECT 1 FROM team_dispatch
          WHERE status IN ('pending','claimed','needs_check') LIMIT 1`).get(),
        'maintenance_busy', '会话仍有开放派发');
        const deletes = [
          ['DELETE FROM ledger_search WHERE rowid IN (1,2)', [], 2],
          ['DELETE FROM stream WHERE seq IN (1,2)', [], 2],
          ['DELETE FROM ledger_message WHERE id IN (?,?)', messageIds, 2],
          ['DELETE FROM runtime_trace WHERE seq IN (1,2)', [], 2],
          ['DELETE FROM records WHERE key=?', [runKey], 1],
        ];
        for (const [sql, bindings, expected] of deletes) {
          ensure(database.prepare(sql).run(...bindings).changes === expected,
            'maintenance_mismatch', '删除数量与预览不符');
        }
      }
      database.exec('COMMIT');
    } catch (error) {
      if (database.isTransaction) database.exec('ROLLBACK');
      throw error;
    }
  } finally {
    database.close();
  }
  return {mode: apply ? 'applied' : 'preview', conversation, messages: messageIds,
    stream: [1, 2], index: [1, 2], run, trace: [1, 2]};
}
