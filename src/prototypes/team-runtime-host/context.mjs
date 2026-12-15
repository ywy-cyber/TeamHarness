import {lstatSync, realpathSync} from 'node:fs';
import {basename, dirname, extname, resolve} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {TeamService} from '../../application/team-service.mjs';
import {Ledger} from '../../infrastructure/ledger.mjs';

const savedName = /^([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\.sqlite$/;

// 与 Rust 访问层同一 5s 有界等待口径。worker 是同步 `node:sqlite`，读到瞬时写锁时
// 在连接层等；等满仍忙则抛 `runtime_busy`（暂不可判定），绝不混成 `tool_permission`。
export const BUSY_TIMEOUT_MS = 5_000;

export function isBusyError(error) {
  if (error?.errcode === 5 || error?.code === 'SQLITE_BUSY' || error?.code === 'runtime_busy') return true;
  return /database(?: table)? is locked|SQLITE_BUSY/i.test(String(error?.message ?? ''));
}

function busyError(error) {
  if (!isBusyError(error)) return error;
  const busy = new Error('SQLITE_BUSY: database is locked');
  busy.code = 'runtime_busy';
  busy.cause = error;
  return busy;
}

function openReadOnly(file) {
  const db = new DatabaseSync(file, {readOnly: true});
  db.exec(`PRAGMA busy_timeout=${BUSY_TIMEOUT_MS}`);
  return db;
}

function canonicalIdentity(file) {
  const stat = lstatSync(file, {bigint: true});
  if (realpathSync(file) !== file || !stat.isFile() || stat.nlink !== 1n) throw new Error('provider_config');
  return `${stat.dev}:${stat.ino}`;
}

export function openContextReader(file, {id, generation, owner, operation}) {
  const stripVerbose = value => typeof value === 'string' && value.startsWith('\\\\?\\') ? value.slice(4) : value;
  file = stripVerbose(file);
  if (operation) operation = {...operation, root: stripVerbose(operation.root)};
  const directory = dirname(file);
  const savedId = operation ? operation.session === 'default' ? undefined : savedName.exec(basename(file))?.[1]
    : extname(directory) === '.conversations' && extname(dirname(directory)) === '.r5-runtime' &&
      savedName.exec(basename(file))?.[1];
  const catalogFile = savedId ? directory.slice(0, -'.conversations'.length) : file;
  if (operation) {
    if (operation.session !== (savedId ?? 'default') || (savedId && !directory.endsWith('.conversations')) ||
      operation.root !== catalogFile || canonicalIdentity(file) !== operation.identity ||
      canonicalIdentity(catalogFile) !== operation.rootIdentity) throw new Error('provider_config');
  } else if (savedId ? realpathSync(file) !== resolve(file) : !file.endsWith('.manual-dispatch-fixture.sqlite')) {
    throw new Error('Expected isolated fixture');
  }
  const db = openReadOnly(file);
  const get = key => {
    const row = db.prepare('SELECT value FROM records WHERE key=?').get(key);
    return row ? JSON.parse(row.value) : undefined;
  };
  let teamId;
  try {
    if (operation) {
      if (get('fixture:r5-sealed') !== undefined || canonicalIdentity(file) !== operation.identity) {
        throw new Error('provider_config');
      }
      if (savedId) {
        const catalog = openReadOnly(catalogFile);
        try {
          const record = catalog.prepare('SELECT value FROM records WHERE key=?');
          if (canonicalIdentity(catalogFile) !== operation.rootIdentity || record.get('fixture:r5-sealed') ||
            !record.get(`conversation:${savedId}`)) throw new Error('provider_config');
        } finally {
          catalog.close();
        }
      }
      teamId = 'default';
    } else {
      if (savedId && (get('fixture:r5-runtime-writer') !== true ||
      get('fixture:r5-runtime-conversation') !== savedId ||
      db.prepare("SELECT 1 FROM records WHERE key='fixture:r5-sealed'").get())) {
        throw new Error('Unexpected saved fixture writer or identity marker');
      }
      teamId = get('fixture:rust-r4-recovery-team');
      if (teamId !== 'fixture') throw new Error('Unexpected fixture team');
    }
  } catch (error) {
    db.close();
    throw busyError(error);
  }
  const ledger = Object.assign(Object.create(Ledger.prototype), {db, teamId,
    store: {get, database: db}});
  const activeMember = db.prepare('SELECT 1 FROM ledger_roster WHERE team_id=? AND agent=? AND active=1');

  function read(project) {
    let began = false;
    try {
      db.exec('BEGIN');
      began = true;
      const dispatch = db.prepare(`SELECT agent,context FROM team_dispatch
        WHERE id=? AND generation=? AND claimant_pid=? AND status='claimed'`).get(id, generation, owner);
      if (!dispatch || (get('control:run-generation') ?? 0) !== generation) {
        throw new Error('control_stop');
      }
      if (!activeMember.get(teamId, dispatch.agent)) throw new Error('tool_permission');
      return project(dispatch.agent, JSON.parse(dispatch.context));
    } catch (error) {
      throw busyError(error);
    } finally {
      if (began) db.exec('ROLLBACK');
    }
  }

  function toolScope(agent) {
    const policy = get(`fixture:rust-r4-tool-policy:${agent}`);
    return {
      agent,
      policy,
      memberSettings: get(`agent-settings:${agent}`),
    };
  }

  // catalog 里每个 Agent id 的最新版本；未绑定的库内 Agent 用它解析模型。
  function latestLibrary(query) {
    const latest = new Map();
    for (const row of query()) {
      let record;
      try { record = JSON.parse(row.value); } catch { continue; }
      if (typeof record.id !== 'string' || !Number.isSafeInteger(record.version)) continue;
      const prior = latest.get(record.id);
      if (!prior || record.version > prior.version) latest.set(record.id, record);
    }
    return latest;
  }

  // 会话层不再读取 `agent-role`：个人提示词与模型一律取 Agent 库里该 id 的最新版本
  // （版本属于 harness 层）。旧绑定记录保留作历史，不进入模型/提示词解析。
  function modelScope(agent) {
    let library;
    if (!savedId) {
      library = latestLibrary(() => db.prepare(
        "SELECT value FROM records WHERE substr(key,1,14)='agent-library:'").all());
    } else {
      if (operation ? canonicalIdentity(catalogFile) !== operation.rootIdentity : realpathSync(catalogFile) !== catalogFile) {
        throw new Error('provider_config');
      }
      const catalog = openReadOnly(catalogFile);
      try {
        const record = catalog.prepare('SELECT value FROM records WHERE key=?');
        if ((!operation && record.get('fixture:r5-runtime-writer')?.value !== 'true') ||
          record.get('fixture:r5-sealed') || (operation && !record.get(`conversation:${savedId}`))) {
          throw new Error('provider_config');
        }
        library = latestLibrary(() => catalog.prepare(
          "SELECT value FROM records WHERE substr(key,1,14)='agent-library:'").all());
      } finally {
        catalog.close();
      }
    }
    const baseRole = library?.get(agent);
    const overrides = get(`agent-settings:${agent}`);
    const role = baseRole && typeof baseRole === 'object' ? {...baseRole} : baseRole;
    if (role && overrides && typeof overrides === 'object') {
      if (typeof overrides.personal_prompt === 'string') role.personal_prompt = overrides.personal_prompt;
      if (typeof overrides.reasoning_effort === 'string') role.reasoning_effort = overrides.reasoning_effort;
    }
    return {agent, saved: Boolean(savedId), activeProfile: get('active-profile'), role,
      libraryIds: library ? [...library.keys()] : []};
  }

  return {
    readRunContext: () => read((agent, dispatch) => {
      const state = ledger.agentState(agent);
      const cursors = {chatCursor: state.chat_cursor, inboxCursor: state.inbox_cursor,
        broadcastCursor: get(`team-broadcast-seen:${agent}`) ?? 0};
      return {prompt: dispatch.prompt || TeamService.prototype.defaultPrompt(agent, dispatch.replyMode), cursors,
        toolScope: toolScope(agent), replyMode: dispatch.replyMode};
    }),
    readAgentView: options => read(() => ledger.view(options)),
    readToolScope: () => read(toolScope),
    readModelScope: () => read(modelScope),
    readPreload: cursors => read(agent => ledger.preload(agent, cursors)),
    close: () => db.close(),
  };
}
