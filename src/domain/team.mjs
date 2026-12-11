import {randomUUID, createHash} from 'node:crypto';
import {ensure} from '../infrastructure/config.mjs';
import {objectSchema} from '../infrastructure/tools.mjs';

const keysEqual = (value, keys) => value && typeof value === 'object' && !Array.isArray(value) &&
  Object.keys(value).sort().join('|') === [...keys].sort().join('|');
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const unique = values => new Set(values).size === values.length;
const idValid = value => typeof value === 'string' && /^I[0-9]{3,}$/.test(value);
const nativeTools = new WeakSet();
export const isNativeTeamTool = tool => nativeTools.has(tool);
export const itemAuthorized = (team, itemId) => Boolean(team &&
  !Object.values(team.decisions || {}).some(value => value.action !== 'accept' && value.affected.includes(itemId)) &&
  (team.accepted.includes(itemId) || team.decisions?.[itemId]?.action === 'accept' && !team.decisions[itemId].superseded));

function validatePayload(payload, previous) {
  ensure(keysEqual(payload, ['观点表', '新任务信息表', '自由信息']), 'structure', '消息精确包含观点表/新任务信息表/自由信息');
  ensure(Array.isArray(payload.观点表) && Array.isArray(payload.新任务信息表) &&
    typeof payload.自由信息 === 'string', 'structure', '观点表/信息表须为数组，自由信息须为string');
  const opinions = payload.观点表;
  for (const opinion of opinions) {
    ensure(keysEqual(opinion, ['编号', '态度', '观点']) && idValid(opinion.编号) &&
      typeof opinion.观点 === 'string' && opinion.观点.trim(), 'structure', '观点元素精确为{编号,态度,观点}且观点非空');
    ensure(['agree', 'disagree'].includes(opinion.态度), 'attitude', `非法态度 ${opinion.态度}，只允许agree/disagree`);
  }
  const expected = previous?.payload.新任务信息表.map(row => row.编号) || [];
  const actual = opinions.map(row => row.编号);
  const missing = expected.filter(id => !actual.includes(id));
  const unknown = actual.filter(id => !expected.includes(id));
  const duplicates = [...new Set(actual.filter((id, index) => actual.indexOf(id) !== index))];
  ensure(!duplicates.length, 'duplicate_id',
    `重复观点ID；预期${expected.length}实际${actual.length}；重复ID:${duplicates.join(',')}；缺失ID:${missing.join(',') || '无'}；未知ID:${unknown.join(',') || '无'}`);
  ensure(expected.length === actual.length && !missing.length && !unknown.length, 'opinion_ids',
    `预期${expected.length}实际${actual.length}；缺失ID:${missing.join(',') || '无'}；未知ID:${unknown.join(',') || '无'}；首条观点必须[]`);
  for (const row of payload.新任务信息表) ensure(keysEqual(row, ['编号', '信息']) && idValid(row.编号) &&
    typeof row.信息 === 'string' && row.信息.trim(), 'structure', '信息元素为{编号,信息}且信息非空');
  ensure(unique(payload.新任务信息表.map(row => row.编号)), 'duplicate_id', '新表ID重复');
}

export class Teams {
  constructor(store, tasks) { this.store = store; this.tasks = tasks; }
  get(id) {
    const team = this.store.get(`team:${id}`);
    ensure(team, 'not_found', '交互不存在');
    return team;
  }
  typed(team, message) {
    team.stream ??= [];
    const record = {seq: (team.stream.at(-1)?.seq || 0) + 1, at: Date.now(), ...message};
    team.stream.push(record);
    return record;
  }
  routing(team) {
    return {next_actor: team.routing?.nextActor ?? null, last_agent: team.routing?.lastAgent ?? null,
      awaiting_user: team.routing?.awaitingUser === true,
      suspended_by: team.routing?.suspendedBy ?? null};
  }
  routingState(id) {
    return this.routing(this.get(id));
  }
  chat(id, actor, text) {
    ensure(typeof actor === 'string' && actor.trim(), 'identity', '发言者不能为空');
    ensure(typeof text === 'string' && text.trim() && text.length <= 4000, 'chat', '聊天内容须为1–4000字符');
    return this.store.transaction(() => {
      const team = this.get(id);
      ensure(team.participants.includes(actor), 'permission', '只有Team参与者可发言');
      const message = this.typed(team, {type: 'chat', source: actor, text: text.trim()});
      this.store.put(`team:${id}`, team);
      return {message, routing: this.routing(team)};
    });
  }
  handoff(id, actor, target, reason) {
    ensure(typeof target === 'string' && target.trim(), 'handoff', '移交目标不能为空');
    ensure(typeof reason === 'string' && reason.trim() && reason.length <= 2000, 'handoff', '移交须说明理由（1–2000字符）');
    return this.store.transaction(() => {
      const team = this.get(id);
      ensure(team.participants.includes(actor), 'permission', '只有Team参与者可移交');
      ensure(target === 'user' || team.participants.includes(target), 'handoff', '只能移交给Team参与者或user');
      ensure(target !== actor, 'self_handoff', '不能把控制权移交给自己');
      ensure(!team.routing?.awaitingUser, 'awaiting_user', '控制权已在用户；须由用户消息恢复');
      const message = this.typed(team, {type: 'handoff', source: actor, target, reason: reason.trim()});
      team.routing ??= {};
      team.routing.lastAgent = actor;
      team.routing.suspendedBy = target === 'user' ? actor : null;
      team.routing.awaitingUser = target === 'user';
      team.routing.nextActor = target === 'user' ? null : target;
      this.store.put(`team:${id}`, team);
      return {message, routing: this.routing(team)};
    });
  }
  userChat(id, text, target) {
    ensure(typeof text === 'string' && text.trim() && text.length <= 4000, 'chat', '用户消息须为1–4000字符');
    ensure(target === undefined || typeof target === 'string' && target.trim() && target !== 'user',
      'handoff', '用户目标须为参与者或all');
    return this.store.transaction(() => {
      const team = this.get(id);
      const message = this.typed(team, {type: 'chat', source: 'user', text: text.trim()});
      team.routing ??= {};
      const destination = target ?? (team.routing.awaitingUser ? team.routing.lastAgent :
        team.routing.nextActor || team.routing.lastAgent || team.participants[0]);
      ensure(target !== 'all' || !destination || destination === 'all', 'handoff', '未知用户路由目标');
      let handoff;
      if (destination && destination !== 'all') {
        ensure(team.participants.includes(destination), 'handoff', '用户只能唤醒Team参与者');
        handoff = this.typed(team, {type: 'handoff', source: 'user', target: destination,
          reason: team.routing.awaitingUser ? '用户消息恢复执行' : '用户消息指派'});
        team.routing.nextActor = destination;
        team.routing.lastAgent = destination;
      } else team.routing.nextActor = null;
      team.routing.awaitingUser = false;
      team.routing.suspendedBy = null;
      this.store.put(`team:${id}`, team);
      return {message, ...(handoff ? {handoff} : {}), routing: this.routing(team)};
    });
  }
  chatContext(id, actor, since = 0) {
    const team = this.get(id);
    const stream = team.stream || [];
    const messages = stream.filter(message => message.seq > since && message.source !== actor &&
      (message.type === 'chat' || message.type === 'handoff')).map(message => ({
      role: 'user', timestamp: message.at, content: [{type: 'text', text: message.type === 'chat' ?
        `[群聊 #${message.seq}] ${message.source}: ${message.text}` :
        `[移交 #${message.seq}] ${message.source} -> ${message.target}: ${message.reason || ''}`}]
    }));
    return {cursor: stream.at(-1)?.seq || 0, messages};
  }
  consumeNextActor(id, actor) {
    return this.store.transaction(() => {
      const team = this.get(id);
      team.routing ??= {};
      if (!team.routing.awaitingUser && team.routing.nextActor === actor) team.routing.nextActor = null;
      if (!team.routing.awaitingUser) team.routing.lastAgent = actor;
      this.store.put(`team:${id}`, team);
      return this.routing(team);
    });
  }
  open(taskId, actor, peer, submissionId, payload) {
    return this.store.transaction(() => {
      const task = this.tasks.get(taskId);
      if (task.teamId) {
        const existing = this.get(task.teamId);
        const attempt = existing.submissions[submissionId];
        ensure(attempt && attempt.fingerprint === hash({actor, version: 0, payload}),
          'already_open', '任务已有交互；不能重开重置三轮');
        return attempt.response;
      }
      ensure(typeof actor === 'string' && actor && typeof peer === 'string' && peer && actor !== peer,
        'self_review', 'A/B须为不同参与者；角色对等、权限仍最小授权');
      const team = {id: randomUUID(), taskId, participants: [actor, peer], messages: [], stream: [],
        routing: {nextActor: peer, lastAgent: actor, awaitingUser: false, suspendedBy: null},
        version: 0, rounds: 0,
        state: 'active', phase: 'proposal', proposer: actor, seen: [], current: {}, deletions: {},
        submissions: {}, escalation: null, accepted: [], unresolved: []};
      const response = this.apply(team, actor, 0, submissionId, payload);
      task.teamId = team.id;
      this.store.put(`task:${taskId}`, task);
      return response;
    });
  }
  reply(id, actor, version, submissionId, payload, deletionConfirmations = []) {
    try {
      return this.store.transaction(() => this.apply(this.get(id), actor, version, submissionId, payload, deletionConfirmations));
    } catch (error) {
      if (['structure', 'attitude', 'duplicate_id', 'opinion_ids', 'stale_version', 'submission',
        'retired_id', 'identity', 'idempotency', 'deletion_confirmation', 'scope_changed'].includes(error.code)) {
        const current = this.get(id);
        if (current.participants.includes(actor)) error.message += `\n当前前表:${JSON.stringify({
          version: current.version, previous: current.messages.at(-1)
        })}`;
      }
      throw error;
    }
  }
  apply(team, actor, version, submissionId, payload, deletionConfirmations = []) {
    ensure(typeof submissionId === 'string' && submissionId.trim(), 'submission', '必须提供稳定提交ID');
    ensure(Array.isArray(deletionConfirmations) && deletionConfirmations.every(idValid) &&
      unique(deletionConfirmations), 'deletion_confirmation', '删除确认须为唯一编号数组');
    const fingerprint = hash({actor, version, payload, ...(deletionConfirmations.length ? {deletionConfirmations} : {})});
    const prior = team.submissions[submissionId];
    if (prior) {
      ensure(prior.fingerprint === fingerprint, 'idempotency', '同一提交ID的内容发生变化');
      return prior.response;
    }
    ensure(team.participants.includes(actor), 'permission', '非参与者不能提交');
    ensure(team.state === 'active' && team.rounds < 3, 'round_limit', '交互已收敛/已升级；禁止第4轮或重置计数');
    ensure(version === team.version, 'stale_version', `过期前表；预期${team.version}实际${version}`);
    ensure(team.phase !== 'response' || actor !== team.proposer, 'self_review', '本轮提案者不可自审');
    if (team.version === 0) ensure(actor === team.proposer, 'sender', '首条提交者不匹配');
    const previous = team.messages.at(-1);
    validatePayload(payload, previous);
    ensure(team.version !== 0 || payload.新任务信息表.length, 'empty_proposal', '首条信息表不能为空');
    const old = structuredClone(team.current);
    const nextRows = payload.新任务信息表;
    const nextIds = nextRows.map(row => row.编号);
    for (const id of deletionConfirmations) {
      const deletion = team.deletions[id];
      ensure(deletion && !deletion.confirmed && deletion.by !== actor && !nextIds.includes(id),
        'deletion_confirmation', `编号${id}不是可由本参与者确认的待删除项`);
      ensure(deletion.wasAgreed, 'scope_changed', '争议项不能靠删除绕过三轮升级；范围变更须用户决定');
      deletion.confirmed = true;
      deletion.confirmedBy = actor;
      deletion.confirmedAtVersion = team.version + 1;
    }
    const opinions = new Map(payload.观点表.map(row => [row.编号, row]));
    for (const row of nextRows) {
      ensure(!team.seen.includes(row.编号) || Object.hasOwn(old, row.编号), 'retired_id',
        `编号${row.编号}已删除或待删除，禁止复用；新增信息需新编号`);
      const existing = Object.entries(old).find(([id, record]) => record.info === row.信息 && id !== row.编号);
      ensure(!existing, 'identity', `相同信息须沿用${existing?.[0]}，不得因排序/换号改变身份`);
    }
    for (const [id, record] of Object.entries(old)) {
      const opinion = opinions.get(id);
      if (opinion) {
        record.reasons[actor] = opinion;
        if (opinion.态度 === 'agree') record.support = [...new Set([...record.support, actor])];
        else record.support = record.support.filter(member => member !== actor);
      }
    }
    const changed = [];
    const next = {};
    for (const row of nextRows) {
      const record = old[row.编号];
      const edited = !record || record.info !== row.信息;
      if (edited) changed.push(row.编号);
      next[row.编号] = edited ? {info: row.信息, support: [actor],
        reasons: {...record?.reasons, [actor]: {编号: row.编号, 态度: 'agree', 观点: '提交本版本信息；仍需对方确认'}},
        revision: team.version + 1} : record;
      if (!team.seen.includes(row.编号)) team.seen.push(row.编号);
    }
    for (const [id, record] of Object.entries(old)) {
      if (!nextIds.includes(id)) team.deletions[id] = {info: record.info, by: actor,
        wasAgreed: team.participants.every(member => record.support.includes(member)),
        confirmed: false, reasons: record.reasons};
    }
    const task = this.tasks.get(team.taskId);
    const affected = new Set(changed);
    let expanded = true;
    while (expanded) {
      expanded = false;
      for (const item of task.items) if (!affected.has(item.id) &&
        (item.deps || []).some(id => affected.has(id) || team.deletions[id] && !team.deletions[id].confirmed)) {
        affected.add(item.id); expanded = true;
      }
    }
    for (const id of affected) if (next[id] && !changed.includes(id)) {
      next[id].support = [actor];
      next[id].affected = '依赖变更；待对方重确认';
      next[id].revision = team.version + 1;
    }
    team.current = next;
    team.version++;
    team.messages.push({version: team.version, actor, payload: structuredClone(payload),
      ...(deletionConfirmations.length ? {deletionConfirmations: [...deletionConfirmations]} : {})});
    if (team.phase === 'response') {
      team.rounds++;
      team.phase = 'proposal';
    } else {
      team.proposer = actor;
      team.phase = 'response';
    }
    team.accepted = Object.keys(next).filter(id => team.participants.every(member => next[id].support.includes(member)));
    team.unresolved = [...Object.keys(next).filter(id => !team.accepted.includes(id)),
      ...Object.keys(team.deletions).filter(id => !team.deletions[id].confirmed)];
    if (!team.unresolved.length && team.phase === 'proposal') team.state = 'agreed';
    if (team.rounds === 3 && team.unresolved.length) {
      team.state = 'escalated';
      team.escalation = {count: 1, agreed: team.accepted, unresolved: team.unresolved,
        reasonsAndEvidence: team.messages, deletions: team.deletions,
        blockedDependencies: task.items.filter(item => (item.deps || []).some(id => team.unresolved.includes(id))),
        decision: '请用户决定补证、缩小范围或接受风险；无证据事实不标已证实'};
    }
    const response = {id: team.id, version: team.version, rounds: team.rounds, phase: team.phase, state: team.state,
      agreed: team.accepted, unresolved: team.unresolved, escalation: team.escalation,
      pending_deletions: Object.entries(team.deletions).filter(([, deletion]) => !deletion.confirmed)
        .map(([id, deletion]) => ({id, proposed_by: deletion.by, info: deletion.info}))};
    team.submissions[submissionId] = {fingerprint, response};
    this.store.put(`team:${team.id}`, team);
    return response;
  }
  userDecision(id, input) {
    return this.store.transaction(() => {
      const team = this.get(id);
      const task = this.tasks.get(team.taskId);
      ensure(keysEqual(input, ['submission_id', 'previous_version', 'actor', 'item_id', 'action', 'reason', 'evidence',
        ...(input.successor === undefined ? [] : ['successor'])]), 'decision', '用户决策字段不合法');
      for (const field of ['submission_id', 'actor', 'item_id', 'reason', 'evidence'])
        ensure(typeof input[field] === 'string' && input[field].trim(), 'decision', `用户决策缺少${field}`);
      team.decisionSubmissions ??= {};
      const fingerprint = hash(input);
      const prior = team.decisionSubmissions[input.submission_id];
      if (prior) {
        ensure(prior.fingerprint === fingerprint, 'idempotency', '同一用户决策ID不能改内容');
        return prior.response;
      }
      ensure(team.state === 'escalated' && team.rounds === 3, 'decision', '仅处理三轮升级，不能重置或增加协商轮次');
      ensure(input.previous_version === team.version, 'stale_version', '用户决策须指向升级的当前版本');
      ensure(team.unresolved.includes(input.item_id), 'decision', '只能决定明确未决项');
      ensure(['accept', 'revise', 'stop'].includes(input.action), 'decision', '选择accept/revise/stop');
      team.decisions ??= {};
      ensure(!team.decisions[input.item_id], 'decision', '本项已有用户决策；续办从已关联任务进入');
      ensure(['todo', 'paused', 'blocked'].includes(task.status), 'task_busy', '先等待旧任务停止，再决定范围');
      const sessions = this.store.list('session:').filter(session => session.taskId === task.id || session.teamTaskId === task.id);
      ensure(sessions.every(session => !session.pendingTools.length &&
        !['running', 'pause_requested', 'cancel_requested', 'unknown'].includes(session.status)),
      'reconcile', '旧执行或副作用尚未核对；不能变更标准');
      const current = team.current[input.item_id];
      ensure(input.action !== 'accept' || current && !team.deletions[input.item_id],
        'decision', '接受须指向现存提案，删除争议请停止或缩范围');
      ensure(input.action === 'revise' || input.successor === undefined, 'decision', '仅revise可给后继标准');
      const affected = new Set([input.item_id]);
      let expanded = true;
      while (expanded) {
        expanded = false;
        for (const item of task.items) if (!affected.has(item.id) && (item.deps || []).some(dep => affected.has(dep))) {
          affected.add(item.id); expanded = true;
        }
      }
      const record = {id: input.submission_id, actor: input.actor, source: 'trusted-local-user',
        action: input.action, itemId: input.item_id, version: team.version,
        proposal: current || team.deletions[input.item_id], reason: input.reason, evidence: input.evidence,
        factStatus: '未证实；用户决定不替代事实证据', created: Date.now(), affected: [...affected]};
      if (input.action === 'revise') {
        ensure(keysEqual(input.successor, ['goal', 'acceptance', 'items']), 'decision', '后继须明确goal/acceptance/items新标准');
        const items = input.successor.items;
        ensure(Array.isArray(items) && items.length && items.every(item => affected.has(item.id)),
          'decision', '后继只可包含本项和受影响下游；缩范围可省略');
        const retained = new Set(items.map(item => item.id));
        const waitFor = [...new Set(task.items.filter(item => retained.has(item.id))
          .flatMap(item => item.deps || []).filter(dep => !retained.has(dep)))];
        ensure(items.every(item => (item.deps || []).every(dep => items.some(other => other.id === dep) || waitFor.includes(dep))),
          'dependency', '不能解除未受本决策影响的依赖');
        for (const item of items) {
          const original = task.items.find(value => value.id === item.id);
          ensure(original && (original.deps || []).filter(dep => items.some(value => value.id === dep))
            .every(dep => (item.deps || []).includes(dep)), 'dependency', '不能静默移除范围内原有依赖');
        }
        const successor = this.tasks.createRecord({goal: input.successor.goal, acceptance: input.successor.acceptance,
          items: items.map(item => ({...item, deps: (item.deps || []).filter(dep => items.some(value => value.id === dep))})),
          owner: task.owner, authorized: task.authorized, priority: task.priority, resources: task.resources, deps: task.deps});
        successor.continuation = {taskId: task.id, teamId: team.id, decisionId: record.id,
          version: team.version, waitFor, factStatus: record.factStatus};
        this.store.put(`task:${successor.id}`, successor);
        record.successorTaskId = successor.id;
        record.newStandard = input.successor;
      }
      if (input.action !== 'accept') {
        for (const itemId of affected) {
          if (task.itemResults?.[itemId]) task.itemResults[itemId].stale = true;
          if (team.decisions[itemId]) team.decisions[itemId].superseded = true;
        }
      }
      team.decisions[input.item_id] = record;
      const response = {decision: record, rounds: team.rounds, version: team.version,
        remaining: team.unresolved.filter(itemId => !team.decisions[itemId]), originalStatus: task.status};
      team.decisionSubmissions[input.submission_id] = {fingerprint, response};
      this.store.put(`task:${task.id}`, task);
      this.store.put(`team:${id}`, team);
      return response;
    });
  }
  executable(id) {
    const team = this.get(id);
    const task = this.tasks.get(team.taskId);
    if (!task.authorized || !task.deps.every(dependency => this.tasks.get(dependency).status === 'done')) return [];
    const resolved = team.unresolved.every(itemId => team.decisions?.[itemId]?.action === 'accept' &&
      !team.decisions[itemId].superseded);
    return task.items.filter(item => itemAuthorized(team, item.id) &&
      (team.state === 'agreed' || item.independent === true || resolved) &&
      (item.deps || []).every(dependency => itemAuthorized(team, dependency))).map(item => item.id);
  }
  tools(taskId, actor, peer) {
    const string = {type: 'string'};
    const opinion = objectSchema({编号: string, 态度: {type: 'string', enum: ['agree', 'disagree']}, 观点: string});
    const information = objectSchema({编号: string, 信息: string});
    const payload = objectSchema({
      观点表: {type: 'array', items: opinion, description: '首条为空；之后编号唯一且集合恰等于前表全部编号。反对须理由和返修要求'},
      新任务信息表: {type: 'array', items: information, description: '沿用稳定编号如I001；新增新号；省略仅提议删除，不绕过未决'},
      自由信息: {type: 'string', description: '补充交流，不替代结构字段、同意或用户授权'}
    });
    const definition = (name, parameters, execute) => {
      const tool = {name, label: name, description: 'Harness原生三段三轮Team协议；自由信息不授权',
      parameters, execute: async (id, args) => {
        try { const result = execute(args); return {content: [{type: 'text', text: JSON.stringify(result)}], details: {ok: true}}; }
        catch (error) { return {content: [{type: 'text', text: `${error.code}: ${error.message}`}],
          details: {ok: false, code: error.code, recoverable: ['structure', 'attitude', 'duplicate_id',
            'opinion_ids', 'stale_version', 'submission', 'empty_proposal', 'deletion_confirmation',
            'chat', 'handoff', 'self_handoff'].includes(error.code)}}; }
      }};
      nativeTools.add(tool);
      return tool;
    };
    return [
      definition('team.open', objectSchema({submission_id: string, payload}),
        args => this.open(taskId, actor, peer, args.submission_id, args.payload)),
      definition('team.reply', {...objectSchema({interaction_id: string, previous_version: {type: 'number'}, submission_id: string, payload}),
        properties: {interaction_id: string, previous_version: {type: 'number'}, submission_id: string, payload,
          deletion_confirmations: {type: 'array', items: string,
            description: '显式确认对方提议的待删除编号；默认空。继续省略/自由信息/旧内容agree均不确认删除；争议项不靠删除绕过升级'}}},
        args => {
          ensure(this.get(args.interaction_id).taskId === taskId, 'permission', '交互不属于当前授权任务');
          return this.reply(args.interaction_id, actor, args.previous_version, args.submission_id, args.payload,
            args.deletion_confirmations);
        }),
      definition('team.read', objectSchema({interaction_id: string}), args => {
        const team = this.get(args.interaction_id);
        ensure(team.taskId === taskId && team.participants.includes(actor), 'permission', '不能读取其他任务交互');
        return {previous: team.messages.at(-1), version: team.version, rounds: team.rounds, state: team.state,
          routing: this.routing(team), stream: (team.stream || []).slice(-20),
          pending_deletions: Object.entries(team.deletions).filter(([, deletion]) => !deletion.confirmed)
            .map(([id, deletion]) => ({id, proposed_by: deletion.by, info: deletion.info}))};
      }),
      definition('team.chat', objectSchema({text: string}),
        args => this.chat(this.tasks.get(taskId).teamId, actor, args.text)),
      definition('team.handoff', objectSchema({target: string, reason: string}),
        args => this.handoff(this.tasks.get(taskId).teamId, actor, args.target, args.reason))
    ];
  }
}
