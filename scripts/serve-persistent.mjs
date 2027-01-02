import fs from 'node:fs';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {parseArgs} from 'node:util';
import {loadAcceptanceRelease} from './cutover-runtime.mjs';

const root = path.resolve(import.meta.dirname, '..');
if (process.env.TEAMHARNESS_SESSION_LIMIT !== undefined && !/^(?:[1-9]|1[0-6])$/.test(process.env.TEAMHARNESS_SESSION_LIMIT)) {
  throw new Error('TEAMHARNESS_SESSION_LIMIT 必须是 1–16 的整数');
}
const {values, positionals} = parseArgs({allowPositionals: true, options: {
  memory_limit: {type: 'string'}, 'reset-work-history': {type: 'boolean'},
}});
if (positionals.length !== 1) throw new Error('用法：serve-persistent.mjs RELEASE [--memory_limit 3072]');
const memory = values.memory_limit ?? process.env.TEAMHARNESS_MEMORY_LIMIT;
const memoryArgs = [];
if (memory !== undefined) {
  const match = /^([1-9]\d*)(MiB|GiB)?$/i.exec(memory);
  const mib = match && Number(match[1]) * (match[2]?.toLowerCase() === 'gib' ? 1024 : 1);
  if (!mib || mib > 65536) throw new Error('memory_limit 必须为 1–65536 MiB，例如 3072 或 3GiB');
  memoryArgs.push('--memory_limit', String(mib));
}
const bundle = fs.realpathSync(positionals[0]);
const {bin, runtime} = loadAcceptanceRelease(path.join(bundle, 'package'));
const database = path.join(root, 'var/data/harness.sqlite');
const settings = path.join(root, 'configs/teamharness.json');
const web = path.join(bundle, 'web');
for (const file of [database, settings, path.join(web, 'index.html')]) fs.accessSync(file);
const directory = `${database}.conversations`;
const sessions = fs.existsSync(directory) ? fs.readdirSync(directory)
  .filter(name => /^[0-9a-f-]{36}\.sqlite$/.test(name)).map(name => path.join(directory, name)) : [];
for (const file of [database, ...sessions]) {
  for (const suffix of ['', '-wal', '-shm', '-journal']) {
    const target = file + suffix;
    const stat = fs.lstatSync(target, {throwIfNoEntry: false});
    if (!stat && suffix) continue;
    if (!stat?.isFile() || stat.nlink !== 1 || fs.realpathSync(target) !== target) throw new Error(`数据库路径异常：${target}`);
  }
  const db = new DatabaseSync(file);
  try {
    if (db.prepare('PRAGMA journal_mode=WAL').get().journal_mode !== 'wal' ||
        db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get().busy) throw new Error(`请先停止旧服务：${file}`);
  } finally {
    db.close();
  }
}
if (values['reset-work-history']) {
  const id = 'a6cd296f-da0c-44aa-a287-ee9de8156484';
  const file = path.join(directory, `${id}.sqlite`);
  if (!sessions.includes(file)) throw new Error('未找到指定的 work 分库');
  const catalog = new DatabaseSync(database);
  const record = catalog.prepare('SELECT value FROM records WHERE key=?').get(`conversation:${id}`);
  catalog.close();
  const session = JSON.parse(record.value);
  if (session.title !== 'work' || session.archived_at) throw new Error('work 会话不匹配');
  const archive = path.join(root, 'tmp/acceptance-campaigns/work-debug', String(Date.now()));
  fs.mkdirSync(archive, {recursive: true, mode: 0o700});
  const db = new DatabaseSync(file);
  try {
    db.prepare('VACUUM INTO ?').run(path.join(archive, `${id}.sqlite`));
    db.exec('BEGIN IMMEDIATE');
    if (db.prepare(`SELECT 1 FROM team_dispatch WHERE status NOT IN ('finished','discarded')`).get() ||
        db.prepare(`SELECT 1 FROM records WHERE key GLOB 'async-tool:*'
          OR (key GLOB 'goal:G-*' AND coalesce(json_extract(value,'$.status'),'') NOT IN ('completed','cancelled'))
          OR (key GLOB 'question:Q-*' AND coalesce(json_extract(value,'$.answer'),'')='')`).get() ||
        db.prepare('SELECT 1 FROM ledger_agent_wait').get()) throw new Error('work 仍有任务或决策记录，请先核对');
    for (const table of ['context_log_entry', 'context_log_meta']) {
      if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table)) db.exec(`DELETE FROM ${table}`);
    }
    db.exec(`DELETE FROM ledger_search; DELETE FROM stream; DELETE FROM ledger_message;
      DELETE FROM team_dispatch; DELETE FROM runtime_trace;
      UPDATE ledger_agent_state SET chat_cursor=0, inbox_cursor=0;
      DELETE FROM records WHERE key GLOB 'agent-transcript:*' OR key GLOB 'agent-activity:*' OR key GLOB 'team-broadcast-seen:*'
        OR key GLOB 'context-usage:*' OR key GLOB 'context-history:*' OR key GLOB 'session:*'
        OR key GLOB 'goal:G-*' OR key GLOB 'question:Q-*' OR key GLOB 'message-goals:*';
      COMMIT`);
  } finally {
    db.close();
  }
}
process.chdir(path.join(root, 'var/workspaces/default'));
delete process.env.TEAMHARNESS_ACCEPTANCE;
process.env.TEAMHARNESS_ENABLE_FULL_ACCESS ??= '1';
const server = bin['r5-sealed-api'];
process.execve(server, [server, 'serve-operations', '--approve-write-root', database, settings,
  web, '8765', bin['team-runtime-host'], bin['sqlite-manual-dispatch'], '--pi-node', fs.realpathSync(process.execPath), ...memoryArgs],
{...process.env, TEAMHARNESS_FROZEN_RUNTIME: runtime, NODE_OPTIONS: '', NODE_PATH: ''});
