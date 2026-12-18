import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {dispatchRustHttp} from './rust-http.mjs';
import {isProviderApi} from '../../infrastructure/config.mjs';

const caseAgents = {'1.1': 2, '1.2': 2, '1.3': 3, '2.1': 2, '2.2': 3, '2.3': 5, '3.1': 2};
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const validRound = value => typeof value === 'string' && /^[1-9][0-9]{0,5}$/.test(value);
const safeCode = value => typeof value === 'string' && /^[a-z][a-z0-9_]{0,63}$/.test(value) ? value : null;
function check(ok, message) {
  if (!ok) throw Object.assign(new Error(message), {code: 'acceptance_campaign'});
}

function directory(file, create = false) {
  if (create) {
    try { fs.mkdirSync(file, {mode: 0o700}); }
    catch (error) { if (error.code !== 'EEXIST') throw error; }
  }
  check(fs.lstatSync(file).isDirectory() && fs.realpathSync(file) === file,
    '验收目录必须是真实目录，不允许使用符号链接');
  return file;
}

function readJson(file) {
  check(fs.lstatSync(file).isFile() && fs.realpathSync(file) === file,
    '验收记录必须为普通文件且不能通过符号链接访问');
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function deployment(lane) {
  const file = path.join(lane, 'runtime', 'deployment.json');
  if (!fs.existsSync(file)) return null;
  const record = readJson(file);
  const fields = ['release_manifest_sha256', 'worker_runtime_sha256', 'web_sha256'];
  check(fields.every(key => typeof record?.[key] === 'string' && /^[a-f0-9]{64}$/.test(record[key])),
    '实战制品指纹无效');
  const result = Object.fromEntries(fields.map(key => [key, record[key]]));
  if (Object.hasOwn(record, 'startup_provider_protocols')) {
    const protocols = record.startup_provider_protocols;
    check(Array.isArray(protocols) && protocols.every(item => typeof item?.provider === 'string' &&
      item.provider.length > 0 && isProviderApi(item.api)) &&
      new Set(protocols.map(({provider}) => provider)).size === protocols.length,
    '实战启动协议记录无效');
    result.startup_provider_protocols = protocols.map(({provider, api}) => ({provider, api}));
  }
  return result;
}

// Stage in the same lane and publish exclusively; an existing receipt is never replaced.
function writeJson(file, value) {
  const staging = fs.mkdtempSync(path.join(path.dirname(file), '.write-'));
  const temporary = path.join(staging, 'record.json');
  try {
    fs.writeFileSync(temporary, JSON.stringify(value, null, 2) + '\n', {flag: 'wx', mode: 0o600});
    fs.linkSync(temporary, file);
  } finally {
    if (fs.existsSync(temporary)) fs.unlinkSync(temporary);
    fs.rmdirSync(staging);
  }
}

function identity(campaign, testCase, round) {
  return {schema: 1, campaign, case: testCase, round: Number(round)};
}

function loadBound(lane, wanted) {
  const record = readJson(path.join(lane, 'session.json'));
  for (const [key, value] of Object.entries(wanted)) check(record[key] === value, '验收会话记录不属于本轮');
  check(typeof record.session === 'string' && uuid.test(record.session), '验收会话编号无效（不允许 default）');
  return record;
}

async function verifySession(get, session, workspace, expectedAgents) {
  const catalog = await get('/api/v2/conversations');
  check(Array.isArray(catalog?.sessions), '无法核验验收会话清单');
  const entries = catalog.sessions.filter(entry => entry?.id === session);
  check(entries.length === 1 && entries[0].workspace === workspace,
    '仅允许绑定工作区精确等于本轮隔离目录的已保存会话');
  const agents = entries[0].agents;
  check(Array.isArray(agents) && agents.length === expectedAgents && new Set(agents).size === expectedAgents &&
    agents.every(agent => typeof agent === 'string' && agent.length > 0), '会话成员数量不符合 Case');
  check(!catalog.sessions.some(entry => entry?.id !== session && entry?.workspace === workspace),
    '本轮工作区不可在多个会话之间复用');
  return agents;
}

async function latestTraceCursor(get, route) {
  const trace = await get(`${route}/trace?recent=1&limit=1`);
  const {events, next_cursor: cursor} = trace ?? {};
  check(Number.isSafeInteger(cursor) && cursor >= 0 && Array.isArray(events) &&
    (cursor === 0 ? events.length === 0 : events.length === 1 && events[0]?.seq === cursor),
  '运行轨迹游标无效，未生成快照');
  return cursor;
}

function queueSummary(queued, agents) {
  const counts = new Map(agents.map(agent => [agent, {}]));
  let queued_unattributed = 0;
  for (const entry of queued) {
    const member = Array.isArray(entry) ? counts.get(entry[0]) : undefined;
    if (!member) {
      queued_unattributed++;
      continue;
    }
    const context = entry[1];
    const goal = typeof context?.goalId === 'string' && /^G-\d+$/.test(context.goalId);
    const resumed = Boolean(context?.backgroundResult && typeof context.backgroundResult === 'object' &&
      !Array.isArray(context.backgroundResult));
    const kind = goal ? (resumed ? 'goal_resume' : 'goal')
      : context?.asyncWake === true ? 'async_result'
      : resumed ? 'background_resume'
      : context?.replyMode === 'peer_message' ? 'peer_message' : 'other';
    member[kind] = (member[kind] ?? 0) + 1;
  }
  const queued_by_member = [...counts].filter(([, counts]) => Object.keys(counts).length)
    .map(([agent, counts]) => ({agent, counts}));
  return {queued_by_member, queued_unattributed};
}

function summary(state, agents) {
  check(state && ['participants','running','queued','dispatch_needs_check','goals','stream'].every(k => Array.isArray(state[k])),
    '会话状态不完整，无法核对是否空闲');
  check(state.participants.length === agents.length && new Set(state.participants).size === agents.length &&
    agents.every(agent => state.participants.includes(agent)), '当前会话成员与 Case 绑定不一致');
  const goals = state.goals.map(({id, status, round, member_status, non_blocking}) =>
    ({id, status, round, ...(typeof non_blocking === 'boolean' ? {non_blocking} : {}), ...(member_status ? {member_status} : {})}));
  const {pending_async_tools: pendingTools} = state;
  const active = state.running_dispatches;
  const running_dispatches = Array.isArray(active) && active.length === state.running.length &&
    active.every((entry, index) => entry?.agent === state.running[index] && agents.includes(entry.agent) &&
      Number.isSafeInteger(entry.dispatch) && entry.dispatch > 0 &&
      ['goal', 'goal_resume', 'async_result', 'background_resume', 'peer_message', 'other'].includes(entry.kind)) &&
    new Set(active.map(entry => entry.dispatch)).size === active.length
    ? active.map(({agent, dispatch, kind}) => ({agent, dispatch, kind})) : null;
  check(pendingTools === undefined || (Number.isSafeInteger(pendingTools) && pendingTools >= 0),
    '后台活动状态无效，无法核对是否空闲');
  const phase = state.running.length ? 'running' : state.dispatch_needs_check.length ? 'needs_check'
    : pendingTools > 0 ? 'background' : state.queued.length ? 'queued'
    : pendingTools === undefined ? 'unknown' : 'idle';
  return {participants: state.participants, running: state.running, running_dispatches,
    phase, acceptance_verdict: 'not_assessed',
    queued: state.queued.length, ...queueSummary(state.queued, agents),
    pending_async_tools: pendingTools ?? null,
    needs_check: state.dispatch_needs_check.map(d => ({id: d.id, agent: d.agent, reason: safeCode(d.context?.needsCheckReason)})),
    goals, recent_stream_count: state.stream.length,
    recent_failures: state.stream.filter(entry => entry.kind === 'system' && safeCode(entry.payload?.error))
      .map(entry => ({seq: entry.seq, agent: entry.source, code: entry.payload.error})),
    last_stream_seq: state.stream.at(-1)?.seq ?? null,
    run_status: safeCode(state.run_status)};
}

function collectFiles(root) {
  const files = [];
  let budget = 64 * 1024 * 1024;
  let entries = 0;
  function walk(dir) {
    for (const name of fs.readdirSync(directory(dir)).sort()) {
      const file = path.join(dir, name);
      const relative = path.relative(root, file).split(path.sep).join('/');
      const entry = fs.lstatSync(file);
      if (relative === '.teamharness/bash-runtime' && entry.isDirectory()) continue;
      check(++entries <= 2000, '产物清单超过 2000 项，未生成快照');
      if (entry.isDirectory()) { walk(file); continue; }
      if (entry.isSymbolicLink()) { files.push({path: relative, type: 'symlink'}); continue; }
      if (!entry.isFile() || entry.nlink !== 1) { files.push({path: relative, type: 'non_regular_or_shared'}); continue; }
      check(fs.realpathSync(file) === file, '产物路径发生变化，未生成快照');
      check(entry.size <= budget, '可计算哈希的产物总量超过 64 MiB，未生成快照');
      let fd;
      try {
        fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
        const same = stat => stat.isFile() && stat.nlink === 1 && stat.dev === entry.dev && stat.ino === entry.ino &&
          stat.size === entry.size && stat.mtimeMs === entry.mtimeMs && stat.ctimeMs === entry.ctimeMs;
        check(same(fs.fstatSync(fd)), '产物在读取前已变化，未生成快照');
        const hash = createHash('sha256');
        const buffer = Buffer.alloc(64 * 1024);
        let bytes = 0;
        for (let read; (read = fs.readSync(fd, buffer, 0, buffer.length, null));) {
          bytes += read;
          check(bytes <= entry.size, '产物在读取期间增大，未生成快照');
          hash.update(buffer.subarray(0, read));
        }
        check(bytes === entry.size && same(fs.fstatSync(fd)) && same(fs.lstatSync(file)),
          '产物在读取期间已变化，未生成快照');
        budget -= bytes;
        files.push({path: relative, type: 'file', bytes, sha256: hash.digest('hex')});
      } finally { if (fd !== undefined) fs.closeSync(fd); }
    }
  }
  walk(root);
  return files.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
}

function diffFiles(before, after) {
  const first = new Map(before.map(file => [file.path, file]));
  const second = new Map(after.map(file => [file.path, file]));
  return {added: after.filter(file => !first.has(file.path)).map(f => f.path),
    removed: before.filter(file => !second.has(file.path)).map(f => f.path),
    changed: after.filter(file => first.has(file.path) && JSON.stringify(first.get(file.path)) !== JSON.stringify(file)).map(f => f.path)};
}

export async function acceptance(args, {projectRoot, origin = process.env.HARNESS_RUST_HTTP_ORIGIN,
  get = endpoint => dispatchRustHttp(['--path', endpoint], origin), observation = false}) {
  const [verb, campaign, testCase, round, extra, ...rest] = args;
  check(['prepare','bind','status','snapshot','compare'].includes(verb) && /^[a-z0-9][a-z0-9-]{0,39}$/.test(campaign ?? '') &&
    Object.hasOwn(caseAgents, testCase) && validRound(round) && !rest.length &&
    (verb === 'bind' ? uuid.test(extra ?? '') : verb === 'compare' ? validRound(extra) && Number(extra) > Number(round) : extra === undefined),
    '用法：acceptance prepare|status|snapshot CAMPAIGN CASE ROUND；bind CAMPAIGN CASE ROUND SESSION_UUID；compare CAMPAIGN CASE OLD_ROUND NEW_ROUND');
  const create = verb === 'prepare';
  const tmp = directory(path.join(fs.realpathSync(projectRoot), 'tmp'), create);
  const container = directory(path.join(tmp, 'acceptance-campaigns'), create);
  const campaignDir = directory(path.join(container, campaign), create);
  const laneRoot = directory(path.join(campaignDir, testCase), create);
  const lane = path.join(laneRoot, round);
  const wanted = identity(campaign, testCase, round);
  const workspace = path.join(lane, 'work');
  const snapshotPath = path.join(lane, 'snapshot.json');
  if (create) {
    if (Number(round) > 1) {
      const previous = path.join(laneRoot, String(Number(round) - 1));
      const receipt = path.join(previous, 'snapshot.json');
      check(fs.existsSync(receipt), '须先保存上一轮本 Case 的对比快照');
      directory(previous);
      const old = readJson(receipt);
      check(old.schema === 1 && old.campaign === campaign && old.case === testCase && old.round === Number(round) - 1,
        '须先保存上一轮本 Case 的对比快照');
    }
    check(!fs.readdirSync(laneRoot).includes(round), '该轮已存在；不会重用或覆盖目录');
    fs.mkdirSync(lane, {mode: 0o700});
    fs.mkdirSync(workspace, {mode: 0o700});
    return {...wanted, workspace, required_agents: caseAgents[testCase]};
  }
  directory(lane);
  directory(workspace);
  if (verb === 'compare') {
    const before = readJson(snapshotPath);
    const after = readJson(path.join(directory(path.join(laneRoot, extra)), 'snapshot.json'));
    for (const [record, n] of [[before, Number(round)], [after, Number(extra)]]) {
      check(record.schema === 1 && record.campaign === campaign && record.case === testCase && record.round === n,
        '快照与本 Case/轮次不一致');
    }
    return {...wanted, to_round: Number(extra), before: before.state, after: after.state,
      deployments: {before: before.deployment ?? null, after: after.deployment ?? null},
      artifacts: diffFiles(before.files, after.files)};
  }
  if (verb === 'bind') {
    const agents = await verifySession(get, extra, workspace, caseAgents[testCase]);
    const state = summary(await get(`/api/v2/conversations/${extra}/state`), agents);
    check(state.phase === 'idle' && !state.goals.length && !state.recent_stream_count,
      '仅允许在任务发送前绑定空历史、无在途派发的会话');
    const record = {...wanted, session: extra};
    writeJson(path.join(lane, 'session.json'), record);
    return {...record, workspace};
  }
  const {session} = loadBound(lane, wanted);
  const agents = await verifySession(get, session, workspace, caseAgents[testCase]);
  const route = `/api/v2/conversations/${session}`;
  const endpoint = `${route}/state`;
  if (verb === 'status' && observation) {
    try {
      const chat = await get(endpoint);
      return {...wanted, session, workspace, state: summary(chat, agents), chat};
    } catch (error) {
      const code = error?.code ?? error?.name;
      return {...wanted, session, workspace, participants: agents, state: null,
        state_error: safeCode(typeof code === 'string' ? code.toLowerCase() : null) ?? 'state_unavailable'};
    }
  }
  const cursor = verb === 'snapshot' ? await latestTraceCursor(get, route) : null;
  const state = summary(await get(endpoint), agents);
  if (verb === 'status') return {...wanted, session, workspace, state};
  check(state.running.length === 0, '成员仍在执行，请待本轮静止再保存快照');
  check(!(state.pending_async_tools > 0), '仍有异步工具未结束，请待本轮静止再保存快照');
  check(state.pending_async_tools === 0, '后台活动状态未知，未生成快照；缺少异步工具计数');
  const files = collectFiles(workspace);
  const again = summary(await get(endpoint), agents);
  check(cursor === await latestTraceCursor(get, route), '运行轨迹已变化，未生成快照');
  check(JSON.stringify(state) === JSON.stringify(again), '会话状态已变化，未生成快照');
  const record = {...wanted, session, workspace, captured_at: new Date().toISOString(), state, files,
    trace_cursor: cursor, deployment: deployment(lane)};
  writeJson(snapshotPath, record);
  return {...record, snapshot: snapshotPath};
}
