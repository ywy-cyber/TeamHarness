import {config, ensure, effectiveConfig, redact, redactValue} from '../infrastructure/config.mjs';
import {Runtime, loadInstructions} from './runtime.mjs';
import {Tasks} from '../domain/tasks.mjs';
import {Teams} from '../domain/team.mjs';
import {Ledger} from '../infrastructure/ledger.mjs';
import {TeamService} from './team-service.mjs';
import {newTaskFingerprint, validateRequestId} from './new-task-command.mjs';

const commandRequest = Symbol('command request');

/** 读 query 里的正整数（GET 过滤用）；缺省或非法时回落。 */
function queryNumber(query, name, fallback) {
  const raw = query?.get(name);
  if (raw === null || raw === undefined || raw === '') return fallback;
  const value = Number(raw);
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback;
}

export class Application {
  constructor(store, settings, {transport, maxConcurrency = 2, profiles, activeProfile, defaultProfile,
    participants = [], settingsForAgent, kernel} = {}) {
    this.store = store;
    this.profiles = Object.fromEntries(Object.entries(profiles || {default: settings})
      .map(([name, value]) => [name, config(value)]));
    const saved = store.get('active-profile');
    const selected = activeProfile || (saved && Object.hasOwn(this.profiles, saved) ? saved : undefined) ||
      defaultProfile || Object.keys(this.profiles)[0];
    this.selectProfile(selected, false);
    this.transport = transport;
    this.runtime = new Runtime(store, {kernel});
    this.tasks = new Tasks(store);
    this.teams = new Teams(store, this.tasks);
    ensure(Number.isInteger(maxConcurrency) && maxConcurrency > 0 && maxConcurrency <= 8, 'config', '并发须为1–8');
    this.ledger = new Ledger(store, {participants});
    this.teamService = new TeamService({store, ledger: this.ledger, runtime: this.runtime,
      settingsOf: () => this.settings, settingsForAgent, participants, maxConcurrency,
      transport, kernelInjected: Boolean(kernel)});
    this.maxConcurrency = maxConcurrency;
  }
  get participants() {
    return this.ledger.listRoster().map(entry => entry.agent);
  }
  selectProfile(name, persist = true) {
    ensure(typeof name === 'string' && Object.hasOwn(this.profiles, name), 'config', 'profile不存在');
    this.settings = config(this.profiles[name]);
    this.activeProfile = name;
    if (persist) this.store.put('active-profile', name);
    return this.configuration();
  }
  configuration() {
    return {...effectiveConfig(this.settings), active_profile: this.activeProfile,
      profiles: Object.entries(this.profiles).map(([name, value]) => ({name, provider_id: value.provider_id,
        model: value.model, network: value.network, tools: value.tools}))};
  }
  async runTask(id, body) {
    ensure(this.runtime.active.size < this.maxConcurrency, 'capacity', '已达明示并发上限');
    let task = this.tasks.get(id);
    ensure(!task.items.length || task.teamId, 'not_agreed', 'Team条目须先经原生讨论达成一致，不能当单Agent整任务直接执行');
    if (task.teamId && !body.item_id) ensure(!this.teams.routingState(task.teamId).awaiting_user,
      'awaiting_user', '控制权已交还用户；请通过群聊消息恢复，不能直接唤醒Agent');
    if (task.teamId) {
      ensure(typeof body.item_id === 'string' && this.teams.executable(task.teamId).includes(body.item_id),
        'not_agreed', '仅用户授权内、独立且依赖已同意的条目可执行；不能绕过未决项');
      ensure(!task.itemResults?.[body.item_id], 'already_executed', '本条已执行；返工须另行核对，不能自动重放');
    }
    const item = body.item_id ? task.items.find(value => value.id === body.item_id) : undefined;
    const basis = item ? structuredClone(this.teams.get(task.teamId).current[item.id]) : undefined;
    if (item) ensure((item.deps || []).every(dependency => this.tasks.itemCurrent(task, dependency) &&
      task.itemResults[dependency].validation?.passed === true),
    'dependency', '依赖虽已同意但尚未独立验收，或版本已变；不能运行');
    if (task.sessionId && !item) {
      const previous = this.runtime.get(task.sessionId);
      ensure(!previous.pendingTools.length && ['paused', 'idle', 'error'].includes(previous.status),
        'reconcile', '上次执行结果不确定或仍在运行；先停止并核对，不自动重放');
      if (previous.status === 'paused') this.runtime.control(previous.id, 'resume');
    }
    const routing = task.teamId ? this.teams.routingState(task.teamId) : undefined;
    const actor = item ? task.owner : routing?.next_actor || task.owner;
    if (task.teamId) ensure(this.teams.get(task.teamId).participants.includes(actor),
      'permission', '调度目标不是Team参与者');
    const peer = task.teamId ? this.teams.get(task.teamId).participants.find(member => member !== actor) : undefined;
    task = this.tasks.claim(id);
    const session = task.sessionId && !item ? this.runtime.get(task.sessionId) : this.runtime.session(this.settings);
    session.taskId = id;
    session.actor = actor;
    if (item) session.itemBasis = {id: item.id, info: basis.info, revision: basis.revision};
    this.store.put(`session:${session.id}`, session);
    task.sessionId = session.id;
    this.store.put(`task:${id}`, task);
    let result;
    try {
      const context = task.teamId ? this.teams.chatContext(task.teamId, actor, session.chatCursor || 0) : {messages: [], cursor: 0};
      result = await this.runtime.prompt(session.id, item ?
        `${task.goal}\n仅执行已授权条目 ${item.id}: ${basis.info}\n验收:${task.acceptance}` :
        `${task.goal}\n验收:${task.acceptance}`, {transport: this.transport,
        preloaded: context.messages, chatCursor: context.cursor,
        extraTools: this.settings.tools.some(name => name.startsWith('team.')) && task.teamId ?
          this.teams.tools(id, actor, peer) : []});
      if (task.teamId) this.teams.consumeNextActor(task.teamId, actor);
      const current = this.tasks.get(id);
      if (current.status === 'cancel_requested' || result.status === 'cancelled') this.tasks.stopped(id, 'cancelled');
      else if (current.status === 'pause_requested' || result.status === 'paused') this.tasks.stopped(id, 'paused');
      else if (result.status !== 'ended') this.tasks.stopped(id, 'blocked');
      else if (item) {
        current.itemResults ??= {};
        current.itemResults[item.id] = {session: session.id, status: result.status, review: '待独立验收',
          info: basis.info, revision: basis.revision, executor: task.owner};
        current.status = 'todo';
        this.store.put(`task:${id}`, current);
      } else {
        this.tasks.submit(id, 'Agent执行已结束；等待依据标准验收', [`session:${session.id} 实际消息与工具结果`]);
      }
      return {task: this.tasks.get(id), session: result};
    } catch (error) {
      this.tasks.stopped(id, 'blocked');
      throw error;
    }
  }
  async dispatch(method, pathname, body = {}) {
    const queryIndex = pathname.indexOf('?');
    const query = queryIndex < 0 ? undefined : new URLSearchParams(pathname.slice(queryIndex + 1));
    const route = queryIndex < 0 ? pathname : pathname.slice(0, queryIndex);
    try {
      const requestId = body?.request_id;
      const chatRoute = method === 'POST' && /^api\/v2\/(?:conversations\/[^/]+\/)?chat(?:\/|$)/
        .test(route.split('/').filter(Boolean).join('/'));
      if (chatRoute && requestId !== undefined) validateRequestId(requestId);
      // 入站不脱敏：只对出口（响应/错误/日志）脱敏，避免把用户正文里的 sk-/Bearer 字样误改成 [REDACTED]。
      const safeBody = body;
      if (chatRoute && requestId !== undefined && typeof body.text === 'string') {
        safeBody[commandRequest] = {requestId, fingerprint: newTaskFingerprint(body.text, body.run !== false)};
      }
      return redactValue(await this.route(method, route, safeBody, query));
    }
    catch (error) { error.message = redact(error.message); throw error; }
  }
  async route(method, pathname, body = {}, query) {
    const parts = pathname.split('/').filter(Boolean);
    ensure(parts[0] === 'api', 'not_found', 'API路径不存在');
    const [, resource, id, action, itemId, itemAction] = parts;
    if (resource === 'v2') {
      return this.routeV2(method, [id, action, itemId, itemAction].filter(Boolean), body, query);
    }
    if (method === 'GET' && resource === 'config') return this.configuration();
    if (method === 'POST' && resource === 'config') {
      ensure(Object.keys(body).length === 1 && Object.hasOwn(body, 'profile'), 'config',
        '只允许选择启动配置中已存在的profile，不能经API写入凭据或扩大配置');
      return this.selectProfile(body.profile);
    }
    if (resource === 'tasks') {
      if (method === 'GET') return id ? this.tasks.get(id) : this.tasks.list();
      if (method === 'POST' && !id) return this.tasks.create(body);
      if (method === 'PATCH' && id) return this.tasks.update(id, body);
      if (method === 'DELETE' && id) return this.tasks.control(id, 'delete');
      if (method === 'POST' && action === 'run') return this.runTask(id, body);
      if (method === 'POST' && action === 'items' && itemAction === 'accept') return this.tasks.reviewItem(id, itemId, body);
      if (method === 'POST' && action === 'items' && itemAction === 'rework') return this.tasks.reworkItem(id, itemId, body.reason);
      if (method === 'POST' && action === 'discuss') {
        ensure(this.runtime.active.size < this.maxConcurrency, 'capacity', '讨论同样受明示并发上限约束');
        const task = this.tasks.get(id);
        ensure(typeof body.actor === 'string' && body.actor && typeof body.peer === 'string' &&
          body.peer && body.actor !== body.peer, 'self_review', '须为两个不同Agent的临时角色');
        if (task.teamId) ensure(this.teams.get(task.teamId).participants.includes(body.actor) &&
          this.teams.get(task.teamId).participants.includes(body.peer), 'permission', '不能替换既定参与者');
        const allowed = body.allowed_tools || this.settings.tools.filter(name => name.startsWith('team.') || name === 'read');
        const settings = config(this.settings, {}, {tools: allowed});
        ensure(typeof body.prompt === 'string' && body.prompt.trim(), 'prompt', '讨论输入不能为空');
        const session = this.runtime.session(settings);
        session.teamTaskId = id;
        session.actor = body.actor;
        this.store.put(`session:${session.id}`, session);
        const context = task.teamId ? this.teams.chatContext(task.teamId, body.actor, 0) : {messages: [], cursor: 0};
        const prompt = `原任务:${task.goal}\n验收标准:${task.acceptance}\n本次角色:${body.actor}；对等参与者:${body.peer}。
先根据原任务和材料独立核验，再用原生team工具读取前表并逐项回应。自由文字不替代结构同意、验证或用户授权。
每条消息为观点表、新任务信息表、自由信息；首条观点表[]，后续覆盖前表全部编号。最多三轮，由Harness计数。
本次请求:${body.prompt}`;
        const result = await this.runtime.prompt(session.id, prompt, {transport: this.transport,
          preloaded: context.messages, chatCursor: context.cursor,
          extraTools: this.teams.tools(id, body.actor, body.peer)});
        if (task.teamId) this.teams.consumeNextActor(task.teamId, body.actor);
        return result;
      }
      if (method === 'POST' && action === 'submit') {
        const task = this.tasks.get(id);
        const session = task.sessionId && this.runtime.get(task.sessionId);
        ensure(!session || session.status === 'ended' && !session.pendingTools.length, 'session_busy', '实际执行尚未结束，不能提前提交');
        return this.tasks.submit(id, body.result, body.evidence);
      }
      if (method === 'POST' && action === 'accept') return this.tasks.accept(id, body);
      if (method === 'POST' && action === 'control') {
        const task = this.tasks.control(id, body.action);
        const execution = task.sessionId && ['pause', 'cancel'].includes(body.action) ?
          this.runtime.control(task.sessionId, body.action) : undefined;
        return {...task, ...(execution ? {execution} : {})};
      }
    }
    if (method === 'GET' && resource === 'ready') return this.tasks.ready();
    if (resource === 'sessions') {
      if (method === 'GET') return id ? this.runtime.view(id) :
        this.store.list('session:').map(session => this.runtime.view(session.id));
      if (method === 'POST' && !id) {
        ensure(!body.profile || Object.hasOwn(this.profiles, body.profile), 'config', 'profile不存在');
        let settings = config(body.profile ? this.profiles[body.profile] : this.settings);
        if (body.allowed_tools !== undefined) settings = config(settings, {}, {tools: body.allowed_tools});
        ensure(!body.instructions || Array.isArray(body.instructions), 'instructions', 'instructions须为数组');
        for (const filename of body.instructions || []) {
          ensure(filename !== 'MEMORY.md' || body.confirmed_memory === true, 'instructions', '加载经验须有用户确认');
          settings = await loadInstructions(settings, filename);
        }
        return this.runtime.view(this.runtime.session(settings).id);
      }
      if (method === 'POST' && action === 'prompt') {
        ensure(this.runtime.active.size < this.maxConcurrency, 'capacity', '并发达到上限');
        return this.runtime.prompt(id, body.prompt, {transport: this.transport});
      }
      if (method === 'POST' && action === 'control') return this.runtime.control(id, body.action);
      if (method === 'POST' && action === 'reconcile') {
        const result = this.runtime.reconcile(id, body.evidence);
        if (result.taskId) {
          const task = this.tasks.get(result.taskId);
          if (task.sessionId === id && ['running', 'pause_requested', 'cancel_requested'].includes(task.status)) {
            this.tasks.stopped(task.id, 'blocked');
          }
        }
        return result;
      }
    }
    if (resource === 'team') {
      if (method === 'GET' && id) {
        const team = this.teams.get(id);
        return {...team, routing: this.teams.routing(team), executable: this.teams.executable(id)};
      }
      if (method === 'POST' && id === 'open') return this.teams.open(body.task_id, body.actor, body.peer, body.submission_id, body.payload);
      if (method === 'POST' && id && action === 'reply') return this.teams.reply(id, body.actor,
        body.previous_version, body.submission_id, body.payload, body.deletion_confirmations);
      if (method === 'POST' && id && action === 'decisions') return this.teams.userDecision(id, body);
      if (method === 'POST' && id && action === 'chat') {
        ensure(Object.keys(body).every(key => ['text', 'target'].includes(key)), 'chat', '用户消息字段不合法');
        return this.teams.userChat(id, body.text, body.target);
      }
    }
    ensure(false, 'not_found', '未实现的API方法或路径');
  }

  routeV2(method, parts, body = {}, query) {
    const [resource, id, action] = parts;
    if (resource === 'trace' && parts.length === 1 && method === 'GET') return this.runtime.trace.read(query);
    if (resource === 'state' && method === 'GET') return this.teamService.state();
    if (resource === 'chat' && method === 'POST') {
      ensure(Object.keys(body).every(key => ['text', 'targets', 'run', 'request_id'].includes(key)),
        'chat', '用户消息字段不合法');
      if (typeof body.text === 'string' && body.text.trim().startsWith('/')) {
        ensure(!(body.targets || []).length, 'chat', '原语目标写在命令的@提及里');
        return this.teamService.command(body.text, {run: body.run !== false, requestId: body.request_id,
          ...body[commandRequest]});
      }
      ensure(body.request_id === undefined, 'request_id', 'request_id 仅支持 /new_task');
      return this.teamService.chat(body.text, {targets: body.targets || [], run: body.run !== false});
    }
    if (resource === 'roster' && method === 'GET') return this.ledger.listRoster();
    if (resource === 'run' && method === 'POST') {
      ensure(typeof body.agent === 'string' && body.agent, 'agent', '缺少agent');
      return this.teamService.run(body.agent, {prompt: body.prompt, taskId: body.task_id,
        eventId: body.event_id});
    }
    if (resource === 'stop' && method === 'POST') {
      return {stopped: this.teamService.stop()};
    }
    if (resource === 'view' && method === 'POST') {
      return this.teamService.search({query: body.query || '', kinds: body.kinds || null,
        taskId: body.task_id || null, eventId: body.event_id || null, agent: body.agent || null,
        includeSession: body.include_session || [], limit: body.limit || 20,
        cursor: body.cursor === undefined ? null : body.cursor});
    }
    if (resource === 'tasks') {
      if (method === 'GET') {
        return id ? this.ledger.getTask(id)
          : this.ledger.listTasks({status: query?.get('status') || undefined,
            limit: queryNumber(query, 'limit', 200)});
      }
      if (method === 'PATCH' && id) return this.ledger.updateTask(id, body);
    }
    if (resource === 'events') {
      if (method === 'GET') {
        // GET 的过滤只能来自 query（body 在 GET 里通常为空）。
        return id ? this.ledger.getEvent(id) : this.ledger.listEvents({
          taskId: query?.get('task_id') ?? undefined, kind: query?.get('kind') ?? undefined,
          status: query?.get('status') ?? undefined,
          parentEventId: query?.get('parent_event_id') ?? undefined,
          limit: queryNumber(query, 'limit', 200)});
      }
      if (method === 'POST' && !id) {
        return this.ledger.createEvent({kind: body.kind || 'item',
          taskId: body.task_id || null, parentEventId: body.parent_event_id || null,
          title: body.title, spec: body.spec || '', assignee: body.assignee || [],
          createdBy: body.by || 'user'});
      }
      if (method === 'PATCH' && id) return this.ledger.updateEvent(id, body);
    }
    if (resource === 'messages' && method === 'GET') {
      return id ? this.ledger.getMessage(id) : this.ledger.listMessages({limit: queryNumber(query, 'limit', 200)});
    }
    ensure(false, 'not_found', 'V2 API路径不存在');
  }
}
