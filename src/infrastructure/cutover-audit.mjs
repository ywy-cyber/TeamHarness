import fs from 'node:fs';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {pathToFileURL} from 'node:url';
import {ensure} from './config.mjs';

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const sidecars = ['-wal', '-shm', '-journal'];
const dbStamp = stat => `${stat.dev}:${stat.ino}:${stat.nlink}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
const inode = stat => `${stat.dev}:${stat.ino}`;

function exists(file) {
  return fs.lstatSync(file, {throwIfNoEntry: false}) !== undefined;
}

function inspectPhysical(file, fd) {
  ensure(sidecars.every(suffix => !exists(file + suffix)), 'cutover_sidecar',
    '存在 SQLite WAL/SHM/journal；请先停旧写者并完成一致的 checkpoint');
  const stat = fs.lstatSync(file, {bigint: true, throwIfNoEntry: false});
  ensure(stat?.isFile() && stat.nlink === 1n && fs.realpathSync(file) === file,
    'cutover_path', '数据库须为原址普通文件，不允许符号链接或硬链接');
  if (fd !== undefined) {
    ensure(dbStamp(fs.fstatSync(fd, {bigint: true})) === dbStamp(stat), 'cutover_changed', '数据库身份或内容已变化');
  }
  return stat;
}

function withDatabases(main, work) {
  const open = [];
  const identities = new Set();
  const attach = file => {
    const stat = inspectPhysical(file);
    const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    const item = {fd, file, stat};
    open.push(item);
    ensure(dbStamp(inspectPhysical(file, fd)) === dbStamp(stat) && !identities.has(inode(stat)),
      'cutover_changed', '数据库身份已变化或被多个会话共用');
    identities.add(inode(stat));
    item.db = new DatabaseSync(`${pathToFileURL(file).href}?mode=ro&immutable=1`, {readOnly: true});
    item.db.exec('PRAGMA query_only=ON; BEGIN');
    return item;
  };
  try {
    const result = work(attach(main), attach);
    for (const {file, fd, stat} of open) {
      ensure(dbStamp(inspectPhysical(file, fd)) === dbStamp(stat), 'cutover_changed', '审计期间数据库发生变化');
    }
    return result;
  } finally {
    for (const {db, fd} of open.reverse()) {
      try { db?.close(); }
      finally { fs.closeSync(fd); }
    }
  }
}

function catalogFiles(directory) {
  if (!exists(directory)) return [];
  ensure(fs.lstatSync(directory).isDirectory() && fs.realpathSync(directory) === directory,
    'cutover_path', '保存会话目录须为原址目录，不允许链接');
  return fs.readdirSync(directory).filter(name => /\.sqlite(?:$|-)/i.test(name)).sort();
}

function group(db, sql) {
  return Object.fromEntries(db.prepare(sql).all().map(row => [row.state, row.count]));
}

function inspect({db, file, stat}, id, now) {
  const dispatch = group(db, 'SELECT status AS state, count(*) AS count FROM team_dispatch GROUP BY status');
  const agents = group(db, 'SELECT state, count(*) AS count FROM ledger_agent_state GROUP BY state');
  const runs = group(db, `SELECT json_extract(value,'$.status') AS state, count(*) AS count FROM records
    WHERE substr(key,1,8)='session:' GROUP BY state`);
  const tasks = group(db, `SELECT json_extract(value,'$.status') AS state, count(*) AS count FROM records
    WHERE substr(key,1,5)='task:' AND coalesce(json_extract(value,'$.deleted'),0)=0 GROUP BY state`);
  const pendingTools = db.prepare(`SELECT count(*) AS count FROM records WHERE substr(key,1,8)='session:'
    AND (coalesce(json_type(value,'$.pendingTools'),'')!='array' OR json_array_length(value,'$.pendingTools')>0)`).get().count;
  const wait = db.prepare(`SELECT count(*) AS total, min(deadline) AS earliest,
    count(CASE WHEN typeof(deadline)='integer' AND deadline<=? THEN 1 END) AS due,
    count(CASE WHEN typeof(deadline)='integer' AND deadline>? THEN 1 END) AS future
    FROM ledger_agent_wait`).get(now, now);
  const blockers = {};
  const block = (reason, count) => { if (count) blockers[reason] = count; };
  for (const [status, count] of Object.entries(dispatch)) {
    if (['pending', 'claimed', 'needs_check'].includes(status)) block(`dispatch_${status}`, count);
    else if (!['finished', 'discarded'].includes(status)) block('dispatch_unrecognized', (blockers.dispatch_unrecognized || 0) + count);
  }
  const countStates = (states, accepted) => Object.entries(states)
    .reduce((sum, [state, count]) => sum + (accepted.includes(state) ? 0 : count), 0);
  block('agent_not_idle', countStates(agents, ['idle', 'error']));
  block('run_not_quiescent', countStates(runs, ['idle', 'ended', 'error', 'paused', 'cancelled', 'interrupted']));
  block('run_pending_tools', pendingTools);
  block('task_not_quiescent', countStates(tasks, ['todo', 'review', 'done', 'paused', 'blocked', 'cancelled']));
  block('wait_deadline', wait.total);
  const statuses = (states, known) => Object.fromEntries([...known.map(status => [status, states[status] || 0]),
    ['unrecognized', countStates(states, known)]]);
  return {id, path: file, identity: inode(stat),
    dispatch: statuses(dispatch, ['pending', 'claimed', 'needs_check', 'finished', 'discarded']),
    agents: statuses(agents, ['idle', 'running', 'waiting', 'error']),
    runs: statuses(runs, ['idle', 'running', 'pause_requested', 'cancel_requested', 'paused',
      'ended', 'error', 'cancelled', 'interrupted', 'unknown']),
    tasks: statuses(tasks, ['todo', 'running', 'pause_requested', 'cancel_requested', 'paused',
      'cancelled', 'review', 'done', 'blocked']),
    pendingTools, wait: {...wait, earliest: typeof wait.earliest === 'number' ? wait.earliest : null}, blockers};
}

export function auditCutover(filename) {
  const main = path.resolve(filename);
  const directory = `${main}.conversations`;
  const now = Date.now();
  return withDatabases(main, (root, attach) => {
    const ids = root.db.prepare(`SELECT substr(key,14) AS id, json_extract(value,'$.id') AS record_id
      FROM records WHERE substr(key,1,13)='conversation:' ORDER BY key`).all().map(({id, record_id: recordId}) => {
      ensure(uuid.test(id) && id === recordId, 'cutover_catalog', '保存会话目录记录的 ID 或键不匹配');
      return id;
    });
    const expected = ids.map(id => `${id}.sqlite`).sort();
    const files = catalogFiles(directory);
    ensure(files.every(file => expected.includes(file) || sidecars.some(suffix =>
      file.endsWith(suffix) && expected.includes(file.slice(0, -suffix.length)))),
    'cutover_catalog', '保存会话目录有未登记的 SQLite 文件');
    const sessions = [inspect(root, 'default', now), ...ids.map(id =>
      inspect(attach(path.join(directory, `${id}.sqlite`)), id, now))];
    ensure(JSON.stringify(catalogFiles(directory)) === JSON.stringify(expected),
      'cutover_catalog', '保存会话文件清单与目录记录不一致');
    return {operation: 'cutover-audit', ready: sessions.every(({blockers}) => !Object.keys(blockers).length),
      scope: 'stopped-checkpointed-snapshot-only', sessions};
  });
}
