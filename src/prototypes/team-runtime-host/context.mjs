import {lstatSync, realpathSync} from 'node:fs';
import {basename, dirname, extname, resolve} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {Ledger} from '../../infrastructure/ledger.mjs';
import {ContextLog} from '../../infrastructure/context-log.mjs';

const savedName = /^([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\.sqlite$/;

function defaultPrompt(agent, replyMode) {
  if (replyMode === 'greeting') return `你是 Agent ${agent}。每位 Agent 都要单独回应用户刚发出的问候，队友的答复不能代替你的。调用 broadcast（audience=user，type=chat，subject 写简短标题，text 用用户的语言简短回应），成功后调用 stop_working。`;
  return [
    `你是Agent ${agent}。请根据当前上下文推进工作。`,
    replyMode === 'user_chat' ? '用户直接向你提问时，用 broadcast（audience=user）显式作答，再结束本轮。' : '',
    '需要队友核对或补充时，用 send_message(targets) 点对点发送；',
    '需要用户裁决时调用 ask_for_confirmation，禁止提问时在现有权限内自行推进。无事可做时调用 stop_working。',
    'broadcast 必填 audience、type、subject（简短标题）、text（正文）。非任务交流用 chat，任务进展、决定、反馈和结论用 update。audience=user 延迟同步队友，私信用户用 private，仅限 user 且不同步。需要唤醒团队时用 audience=team。问题只用 ask_for_confirmation，问答延迟同步队友。还有独立工作时异步提问。'
  ].join('');
}

export function goalPreload(message) {
  const content = message.content?.[0]?.text;
  if (message.streamKind !== 'user' || typeof content !== 'string' ||
      !/^\[user #\d+\]\s*\/goal(?:\s|$)/i.test(content)) return message;
  return {...message, content: [{type: 'text',
    text: '[Harness] 用户更新了目标队列。此条仅供知悉，继续当前派发指定的目标。'}]};
}

// 与 Rust 访问层同一 5s 有界等待口径。worker 是同步 `node:sqlite`，读到瞬时写锁时
// 在连接层等；等满仍忙则抛 `runtime_busy`（暂不可判定），绝不混成 `tool_permission`。
const BUSY_TIMEOUT_MS = 5_000;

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

  function asyncWakeOrigin(agent, dispatch, chatCursor) {
    if (dispatch.asyncWake !== true || typeof dispatch.asyncJob !== 'string' ||
        !/^async-tool:\d{1,20}-\d{1,10}$/.test(dispatch.asyncJob)) return undefined;
    const job = get(dispatch.asyncJob);
    if (!job || job.agent !== agent || job.generation !== generation ||
        !Number.isSafeInteger(job.origin)) return undefined;
    return db.prepare(`SELECT m.body FROM team_dispatch d
      JOIN stream s ON s.seq=json_extract(d.context,'$.chatSeq') AND s.team_id=? AND s.kind='user'
      JOIN ledger_message m ON m.team_id=s.team_id AND m.id=s.ref_id AND m.kind='user'
      WHERE d.id=? AND d.agent=? AND d.generation=? AND s.seq<=?`)
      .get(teamId, job.origin, agent, generation, chatCursor)?.body;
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
      const history = ContextLog.active(db, agent);
      const cursors = {chatCursor: state.chat_cursor, inboxCursor: state.inbox_cursor,
        broadcastCursor: get(`team-broadcast-seen:${agent}`) ?? 0};
      for (const field of Object.keys(cursors)) cursors[field] = Math.max(cursors[field], history.cursors?.[field] ?? 0);
      return {prompt: dispatch.prompt || defaultPrompt(agent, dispatch.replyMode), cursors, history,
        toolScope: toolScope(agent), replyMode: dispatch.replyMode,
        asyncOrigin: history.messages.length ? undefined : asyncWakeOrigin(agent, dispatch, cursors.chatCursor)};
    }),
    readAgentView: options => read(actor => {
      const {agent = null, limit = 20, cursor = null, query = '', kinds = null} = options;
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100 ||
          (cursor !== null && !Number.isSafeInteger(cursor)) || (agent && !activeMember.get(teamId, agent))) {
        throw Object.assign(new Error('请指定当前成员、有效游标和 1–100 条上限'), {code: 'arguments'});
      }
      const page = rows => ({hits: rows.slice(0, limit), next_cursor: rows.length > limit ? rows[limit - 1].seq : null});
      if (options.action !== 'history') {
        return page(db.prepare(`SELECT seq,id,kind,source,json(targets) AS targets,reply_to,created_at,
          substr(body,1,4096) AS body,points FROM ledger_message
          WHERE team_id=? AND seq<? AND (? IS NULL OR source=?)
            AND (? IS NULL OR kind IN (SELECT value FROM json_each(?)))
            AND (kind IN ('user','team_broadcast','speech','chat') OR source=? OR
              EXISTS(SELECT 1 FROM json_each(targets) WHERE value=?))
            AND instr(lower(printf('%s %s %s %s %s',id,source,reply_to,body,points)),lower(?))>0
          ORDER BY seq DESC LIMIT ?`).all(teamId, cursor ?? Number.MAX_SAFE_INTEGER, agent, agent,
          kinds && 1, JSON.stringify(kinds), actor, actor, query, limit + 1)
          .map(row => ({...row, targets: JSON.parse(row.targets), points: JSON.parse(row.points)})));
      }
      const rows = db.prepare(`WITH history AS (
        SELECT record.rowid*256+entry.key AS seq, dispatch.id AS dispatch_id, dispatch.agent,
          json_extract(dispatch.context,'$.goalId') AS goal_id,
          json_extract(entry.value,'$.kind') AS kind, json_extract(entry.value,'$.name') AS tool,
          json_extract(entry.value,'$.status') AS status, json_extract(entry.value,'$.call_ref') AS call_ref,
          json_extract(entry.value,'$.job_id') AS job_id,
          CASE WHEN dispatch.agent=? THEN substr(json_extract(entry.value,'$.text'),1,1024) END AS excerpt
        FROM records record JOIN team_dispatch dispatch ON dispatch.id=json_extract(record.value,'$.dispatch')
        JOIN json_each(record.value,'$.entries') entry
        WHERE record.key GLOB 'agent-transcript:*' AND dispatch.agent=?
          AND dispatch.session_id IS (SELECT session_id FROM team_dispatch WHERE id=?)
          AND record.key='agent-transcript:'||dispatch.agent||':'||dispatch.id||':'||json_extract(record.value,'$.sequence')
      ) SELECT * FROM history WHERE seq<? AND (? IS NULL OR kind IN (SELECT value FROM json_each(?)))
        AND (agent=? OR kind IN ('tool','tool_result')) AND kind!='thinking'
        AND coalesce(tool,'')!='ask_for_confirmation'
        AND instr(lower(printf('%s %s %s %s %s',tool,status,call_ref,job_id,excerpt)),lower(?))>0
        ORDER BY seq DESC LIMIT ?`).all(actor, agent ?? actor, id, cursor ?? Number.MAX_SAFE_INTEGER,
        kinds && 1, JSON.stringify(kinds), actor, query, limit + 1);
      return page(rows);
    }),
    readToolScope: () => read(toolScope),
    readModelScope: () => read(modelScope),
    readAsyncResults: () => read(agent => db.prepare(`SELECT value FROM records
      WHERE key GLOB 'async-tool:*' AND json_extract(value,'$.agent')=?
      AND json_extract(value,'$.generation')=? AND json_type(value,'$.result')='object'
      ORDER BY json_extract(value,'$.completed_at'), key`).all(agent, generation)
      .map(row => JSON.parse(row.value))),
    readPreload: cursors => read((agent, dispatch) => {
      const batch = ledger.preload(agent, cursors);
      if (batch.broadcastCursor > cursors.broadcastCursor) {
        const conflicts = db.prepare(`SELECT json_extract(context,'$.deferredConflict.seq') AS seq,
            json_extract(context,'$.deferredConflict.call') AS call
          FROM team_dispatch WHERE agent=? AND id<>?
            AND json_extract(context,'$.deferredConflict.seq') BETWEEN ? AND ? ORDER BY id`)
          .all(agent, id, cursors.broadcastCursor + 1, batch.broadcastCursor);
        for (const {seq, call} of conflicts) {
          const publication = batch.messages.find(message => message.teamBroadcastSeq === seq);
          if (publication) publication.content.push({type: 'text',
            text: `channel_conflict：此前 broadcast 调用 ${call} 未发送。请结合上述广播判断是否需要重发，以及重发时应发送什么内容。`});
        }
      }
      if (!dispatch.goalId) return batch;
      return {...batch, messages: batch.messages.map(goalPreload)};
    }),
    close: () => db.close(),
  };
}
