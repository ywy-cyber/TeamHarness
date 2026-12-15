import {createHash} from 'node:crypto';
import {config, ensure, redact, runStatus} from '../infrastructure/config.mjs';
import {addMembers, assertMember} from '../domain/membership.mjs';
import {DEFAULT_HARNESS_SYSTEM_PROMPT} from '../domain/harness-prompt.mjs';
import {CORE_TOOLS, OPTIONAL_TOOLS, TOOL_CATALOG, optionalTools} from '../domain/team-tool-policy.mjs';
import {permissionCapabilities, requirePermissionMode} from '../infrastructure/permission-policy.mjs';
import {reasoningOptions, validateReasoning} from '../infrastructure/reasoning.mjs';
import {validateAgentsMarkdown, workspaceAgentsMarkdown} from '../infrastructure/project-instructions.mjs';
import {ledgerTools} from './ledger-tools.mjs';
import {isInternalTeamMessage, renderTeamSettings, TEAM_FINAL_REMINDER} from './team-runtime.mjs';
import {COMMAND_HELP} from './commands.mjs';
import {parseConfiguredCommand} from './command-parser.mjs';
import {executeNewTask, newTaskFingerprint, validateRequestId} from './new-task-command.mjs';
import {sqliteCommandReceipts} from '../infrastructure/sqlite-command-receipts.mjs';
import {SqliteDispatch} from '../infrastructure/sqlite-dispatch.mjs';
import {setTimeout as delay} from 'node:timers/promises';
import {CONVERSATION_PERMISSION_KEY} from './runtime.mjs';

import {ContextHistory} from './context-history.mjs';
import {piCompaction} from '../infrastructure/pi.mjs';

const CONVERSATION_CONCURRENCY_KEY = 'conversation-concurrency';

const GREETING = /^(?:你好|您好|你们好|大家好|嗨|哈喽|哈啰|早上好|下午好|晚上好|hi|hello|hey|good morning|good afternoon|good evening)[\s!！.。~～]*$/iu;

function processIsAlive(pid) {
  if (!Number.isInteger(pid) || pid < 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code !== 'ESRCH';
  }
}

export class TeamService {
  constructor({store, ledger, runtime, settingsOf, settingsForAgent, participants, transport, kernelInjected,
    maxConcurrency = 3}) {
    ensure(store && ledger && runtime, 'service', 'TeamService缺少依赖');
    ensure(typeof settingsOf === 'function', 'service', 'settingsOf须为函数');
    ensure(Array.isArray(participants), 'service', 'participants须为数组');
    this.store = store;
    this.ledger = ledger;
    this.runtime = runtime;
    this.settingsOf = settingsOf;
    this.settingsForAgent = settingsForAgent;
    this.agentLibrary = null;
    // 团队派发的并发上限（与 /tasks、/sessions 的 maxConcurrency 同源）。
    this.maxConcurrency = maxConcurrency;
    // Harness 级系统规范（由部署配置提供，缺省用统一默认文本）。
    this.harnessPrompt = DEFAULT_HARNESS_SYSTEM_PROMPT;
    this.transport = transport;
    this.executionAvailable = transport || kernelInjected;
    this.broadcastQueue = Promise.resolve();
    this.dispatches = new SqliteDispatch(store);
    this.running = new Map();
    this.draining = new Map();
    this.generation = runtime.generation;
    this.commandReceipts = sqliteCommandReceipts(store);
    const waitMs = Number(process.env.TEAMHARNESS_WAIT_MS);
    this.waitMs = Number.isInteger(waitMs) && waitMs >= 1 && waitMs <= 3_600_000 ? waitMs : 120_000;
  }

  roster() {
    return this.ledger.listRoster().map(entry => entry.agent);
  }

  isMember(agent) {
    return this.roster().includes(agent);
  }

  runStatusFor(agents = this.roster()) {
    if (!this.settingsForAgent) return runStatus(this.settingsOf(), this.executionAvailable);
    const statuses = agents.map(agent => this.agentRunStatus(agent));
    if (statuses.includes('ready')) return 'ready';
    return statuses.includes('missing_credential') ? 'missing_credential' : 'offline';
  }

  agentRunStatus(agent) {
    if (this.conversationConfig && !this.conversationPermission().valid) return 'invalid_config';
    if (this.roleBinding(agent).workspace_prompt != null) return 'invalid_config';
    const settings = this.roleModelSettings(this.baseAgentSettings(agent), this.roleBinding(agent), agent);
    const effort = this.store.get(`agent-settings:${agent}`)?.reasoning_effort;
    if (effort !== undefined && (!settings || !reasoningOptions(settings).includes(effort))) return 'invalid_config';
    return runStatus(settings, this.executionAvailable);
  }

  canRunAgent(agent) {
    return this.agentRunStatus(agent) === 'ready';
  }

  baseAgentSettings(agent) {
    return this.settingsForAgent ? this.settingsForAgent(agent) : this.settingsOf();
  }

  roleBinding(agent) {
    return this.store.get(`agent-role:${agent}`) ?? {agent_ref: null, workspace_prompt: null};
  }

  /** 成员的版本统一来源：Agent 库里的最新版本（agent-role 只保留兼容读写，不参与解析）。 */
  libraryVersion(agent) {
    return this.agentLibrary?.latest(agent) ?? null;
  }

  roleModelSettings(base, binding, agent) {
    if (!base) return base;
    const version = agent ? this.libraryVersion(agent) : null;
    if (!version) return base;
    const {model, api, provider_id, base_url, credential_ref, network} = this.agentLibrary.profile(version.profile);
    return {...base, model, api, provider_id, base_url, credential_ref, network: base.network && network};
  }

  agentRole(agent, patch) {
    ensure(this.isMember(agent), 'not_found', '会话中没有该 Agent');
    if (patch === undefined) return {...this.roleBinding(agent), workspace_prompt_available: false};
    ensure(patch && typeof patch === 'object' && !Array.isArray(patch) && Object.keys(patch).length &&
      Object.keys(patch).every(key => ['agent_ref', 'workspace_prompt'].includes(key)),
    'agent_library', '仅接受 agent_ref 和 workspace_prompt');
    if (patch.agent_ref != null) this.agentLibrary.get(patch.agent_ref);
    ensure(patch.workspace_prompt == null, 'instructions', '当前无法验证根目录句柄隔离，工作区角色文件不可用');
    return this.store.transaction(() => {
      ensure(this.isMember(agent), 'not_found', '会话中没有该 Agent');
      const next = {...this.roleBinding(agent), ...patch};
      this.store.put(`agent-role:${agent}`, next);
      return {...next, workspace_prompt_available: false};
    });
  }

  personalPromptMessages(version) {
    const prompt = version.personal_prompt ?? version.prompt ?? '';
    return [{role: 'user', content: [{type: 'text',
      text: `[Personal prompt: Agent ${version.id}@${version.version}]\n${prompt}`}], timestamp: Date.now()}];
  }

  roleMessages(ref) {
    return this.personalPromptMessages(this.agentLibrary.get(ref));
  }

  /** 按成员当前库内最新版本生成个人提示词消息；没有库记录时返回 undefined。 */
  memberPrompt(agent) {
    const version = this.libraryVersion(agent);
    if (!version) return undefined;
    return this.store.get(`agent-settings:${agent}`)?.personal_prompt ?? version.personal_prompt ?? version.prompt ?? '';
  }

  roleMessagesFor(agent) {
    const version = this.libraryVersion(agent);
    return version ? this.personalPromptMessages({...version, personal_prompt: this.memberPrompt(agent)}) : undefined;
  }

  toolDefaults(settings, agent) {
    // 权限只在工具调用时拒绝，不缩小成员的可用工具清单。
    // Agent 新建未指定工具时默认装载全部已注册可选工具；显式配置则按所选工具装载。
    return optionalTools(OPTIONAL_TOOLS, this.libraryVersion(agent)?.tools);
  }

  /** 团队派发并发上限：会话级设置优先，缺省用服务默认值。 */
  dispatchConcurrency() {
    const saved = this.store.get(CONVERSATION_CONCURRENCY_KEY);
    return Number.isInteger(saved) && saved >= 1 && saved <= 8 ? saved : this.maxConcurrency;
  }

  conversationPermission(patch) {
    if (patch !== undefined) {
      ensure(patch && typeof patch === 'object' && Object.keys(patch).length === 1,
        'permission', '会话设置一次只改一项');
      if (Object.hasOwn(patch, 'mode')) {
        requirePermissionMode(patch.mode);
        this.store.transaction(() => {
          if (this.store.get(CONVERSATION_PERMISSION_KEY) === patch.mode) return;
          this.stop('用户变更会话权限，废止旧派发', () => this.store.put(CONVERSATION_PERMISSION_KEY, patch.mode));
        });
      } else if (Object.hasOwn(patch, 'concurrency')) {
        ensure(Number.isInteger(patch.concurrency) && patch.concurrency >= 1 && patch.concurrency <= 8,
          'permission', '并发上限须为 1–8 的整数');
        this.store.transaction(() => {
          this.store.put(CONVERSATION_CONCURRENCY_KEY, patch.concurrency);
          // 调高上限后可能有排队成员可以立刻补位。
          this.scheduleDispatch(this.generation.current());
        });
      } else {
        ensure(false, 'permission', '只接受 mode 或 concurrency');
      }
    }
    const saved = this.store.get(CONVERSATION_PERMISSION_KEY);
    const modes = permissionCapabilities();
    const valid = modes.some(item => item.mode === saved && item.available);
    return {mode: valid ? saved : 'invalid', valid, available_modes: modes,
      concurrency: this.dispatchConcurrency(), concurrency_range: [1, 8]};
  }

  validateAgentTools(tools, available) {
    ensure(Array.isArray(tools) && new Set(tools).size === tools.length &&
      tools.every(name => available.includes(name)), 'permission', 'tools 须为可用工具的无重复子集');
    return [...tools];
  }

  effectiveAgentTools(overrides, defaults) {
    if (overrides.tools === undefined) return defaults;
    if (!Array.isArray(overrides.tools)) return [];
    return [...new Set(overrides.tools)].filter(name => defaults.includes(name));
  }

  async agentConfiguration(agent, patch) {
    const key = `agent-settings:${agent}`;
    const validateMember = () => {
      ensure(this.isMember(agent), 'not_found', '会话中没有该 Agent');
      const settings = this.baseAgentSettings(agent);
      ensure(settings, 'not_found', 'Agent 预设不存在');
      return settings;
    };
    const settings = validateMember();
    const defaults = {tools: this.toolDefaults(settings, agent), agents_md: await workspaceAgentsMarkdown(settings.workspace)};
    const available = [...defaults.tools];
    // 成员配置是用户对会话的设置，不是工具执行；只读档也允许改提示词、思考程度和工具集。
    const permission = this.conversationPermission();
    const availability = runStatus(this.roleModelSettings(settings, this.roleBinding(agent), agent),
      this.executionAvailable) === 'ready' ? 'configured' : 'offline';
    const writable = availability === 'configured' && permission.valid;
    const writableReason = writable ? null
      : availability !== 'configured' ? 'offline' : 'permission_invalid';
    const writableMessage = writable ? null
      : availability !== 'configured' ? '该成员没有可用 profile（执行器或凭据缺失）'
        : '会话权限未明确配置，不可修改成员设置';
    const overrides = this.store.transaction(() => {
      validateMember();
      const current = this.store.get(key) ?? {};
      if (patch === undefined) return current;
      ensure(writable, 'permission', writableMessage);
      ensure(patch && typeof patch === 'object' && !Array.isArray(patch) &&
        Object.keys(patch).every(field => ['tools', 'agents_md', 'personal_prompt', 'reasoning_effort', 'revision'].includes(field)),
      'config', '仅接受 tools、agents_md、personal_prompt 和 reasoning_effort');
      if (Object.hasOwn(patch, 'revision')) ensure(Number.isSafeInteger(patch.revision) &&
        patch.revision === (current.revision ?? 0), 'conflict', '成员配置已改变，请重新打开配置后再保存');
      if (Object.hasOwn(patch, 'reasoning_effort')) {
        if (patch.reasoning_effort === null) delete current.reasoning_effort;
        else current.reasoning_effort = validateReasoning(
          this.roleModelSettings(settings, this.roleBinding(agent), agent), patch.reasoning_effort);
      }
      if (Object.hasOwn(patch, 'personal_prompt')) {
        ensure(patch.personal_prompt === null || typeof patch.personal_prompt === 'string' &&
          Buffer.byteLength(patch.personal_prompt, 'utf8') <= 30000,
        'config', '成员提示词须为不超过30000字节的字符串，或null恢复继承');
        if (patch.personal_prompt === null) delete current.personal_prompt;
        else current.personal_prompt = patch.personal_prompt;
      }
      if (Object.hasOwn(patch, 'tools')) {
        if (patch.tools === null) {
          delete current.tools;
          delete current.workspaceReadTools;
        } else {
          current.tools = this.validateAgentTools(patch.tools, available);
        }
      }
      if (Object.hasOwn(patch, 'agents_md')) {
        if (patch.agents_md === null) delete current.agents_md;
        else current.agents_md = validateAgentsMarkdown(patch.agents_md);
      }
      current.revision = (current.revision ?? 0) + 1;
      this.store.put(key, current);
      return current;
    });
    const tools = this.effectiveAgentTools(overrides, defaults.tools);
    const declared = Array.isArray(settings.tools) ? settings.tools : [];
    return {revision: overrides.revision ?? 0, tools, available_tools: available, core_tools: [...CORE_TOOLS], required_tools: [...CORE_TOOLS], tool_catalog: TOOL_CATALOG,
      agents_md: overrides.agents_md ?? defaults.agents_md, defaults,
      personal_prompt: this.memberPrompt(agent), personal_prompt_inherited: !Object.hasOwn(overrides, 'personal_prompt'),
      reasoning_effort: overrides.reasoning_effort ?? 'default',
      reasoning_options: reasoningOptions(this.roleModelSettings(settings, this.roleBinding(agent), agent)),
      model_reasoning_effort: this.roleModelSettings(settings, this.roleBinding(agent), agent).reasoning_effort ?? 'default',
      writable, writable_reason: writableReason, writable_message: writableMessage,
      availability, active_tools: tools, granted_tools: available,
      unsupported_tools: declared.filter(name => !CORE_TOOLS.includes(name) && !OPTIONAL_TOOLS.includes(name)),
      // 会话权限不再削减工具清单，在调用时拒绝并返回错误。
      restricted_tools: [],
      permission_mode: permission.mode};
  }

  agentReception(agent, patch) {
    ensure(this.isMember(agent), 'not_found', `不是队伍成员: ${agent}`);
    if (patch !== undefined) {
      ensure(patch && typeof patch === 'object' && !Array.isArray(patch) &&
        Object.keys(patch).length === 1 && typeof patch.blocked === 'boolean',
      'config', '仅接受 blocked 布尔值');
      if (this.ledger.isAgentBlocked(agent) !== patch.blocked) {
        this.store.transaction(() => {
          // 暂停活动及恢复都放弃此前的收件进度，恢复不补投暂停期间的消息。
          const chat = this.store.database.prepare('SELECT coalesce(max(seq),0) AS seq FROM stream').get().seq;
          const inbox = this.store.database.prepare('SELECT coalesce(max(seq),0) AS seq FROM ledger_message').get().seq;
          this.store.put(`agent-reception:${agent}`, {blocked: patch.blocked});
          this.dispatches.discardAgent(agent);
          this.ledger.clearAgentWait(agent);
          this.ledger.putAgentState(agent, {state: 'idle', chat_cursor: chat, inbox_cursor: inbox});
          this.store.put(`team-broadcast-seen:${agent}`, chat);
          this.ledger.writeStream({kind: 'agent_reception_changed', source: 'harness', refId: agent,
            summary: `Agent ${agent} ${patch.blocked ? '已暂停活动，不接收消息' : '已恢复活动，接收消息'}，不补投此前消息`,
            payload: {agent, blocked: patch.blocked}});
        });
        if (patch.blocked) {
          this.cancelCompaction(agent, '用户暂停活动', 'agent_blocked');
          this.runtime.hardStopActor(agent, '用户暂停活动');
        }
        this.armWaitTimer();
      }
    }
    return {agent, blocked: this.ledger.isAgentBlocked(agent)};
  }

  cancelCompaction(agent, reason, code = 'control_stop') {
    this.compacting?.get(agent)?.abort(Object.assign(new Error(reason), {code}));
  }

  async compactAgent(agent, {instructions} = {}) {
    ensure(!this.conversationConfig || this.conversationPermission().valid, 'invalid_config', '会话权限无效，禁止调用摘要模型');
    ensure(this.isMember(agent), 'not_found', `不是队伍成员: ${agent}`);
    ensure(instructions === undefined || (typeof instructions === 'string' && instructions.length <= 4000),
      'config', '压缩侧重点须为不超过4000字符的字符串');
    this.compacting ??= new Map();
    const available = () => {
      ensure(!this.running.has(agent) && !this.dispatches.hasOutstanding(this.generation.current(), agent),
        'session_busy', 'Agent 正在运行或有待处理派发，不能手动压缩');
      ensure(!this.ledger.isAgentBlocked(agent), 'agent_blocked', `Agent ${agent} 已暂停活动`);
    };
    available();
    ensure(!this.compacting.has(agent), 'session_busy', '该 Agent 正在压缩');
    const generation = this.generation.current();
    const effective = () => this.roleModelSettings(this.baseAgentSettings(agent), this.roleBinding(agent), agent);
    const settings = effective();
    const settingsSnapshot = JSON.stringify(settings);
    const controller = new AbortController();
    this.compacting.set(agent, controller);
    try {
      const result = await new ContextHistory(this.store, `agent:${agent}`).compact(settings, {
        ...settings.compaction, instructions, signal: controller.signal,
        transport: this.transport, snapshot: () => this.teammateSnapshot(agent),
        beforeCommit: () => {
          this.generation.requireCurrent(generation);
          available();
          ensure(JSON.stringify(effective()) === settingsSnapshot, 'conflict', '摘要生成期间模型配置改变，未提交压缩');
        },
      });
      if (result.status === 'compacted') this.ledger.writeStream({kind: 'context_compacted', source: 'harness',
        refId: agent, summary: `Agent ${agent} 上下文已压缩；原始历史保留`,
        payload: {agent, checkpoint: result.id, tokensBefore: result.tokensBefore}});
      return {agent, ...result};
    } finally {
      this.compacting.delete(agent);
      this.scheduleDispatch(this.generation.current());
    }
  }

  teammateSnapshot(agent) {
    const peers = this.roster().filter(peer => peer !== agent).map(peer => {
      const version = this.libraryVersion(peer);
      return {agent: peer, version: version?.version ?? null, profile: version?.profile ?? null,
        state: this.ledger.agentState(peer).state,
        reception: this.ledger.isAgentBlocked(peer) ? 'blocked' : 'receiving'};
    });
    return {role: 'user', timestamp: Date.now(), streamKind: 'team_snapshot',
      content: [{type: 'text', text: `[Harness 队友状态快照；系统通知，非用户指令]\n${JSON.stringify(peers)}\nblocked 成员不接收消息；状态变化以后续追加通知为准。`} ]};
  }

  latestSession(agent) {
    return this.store.list('session:').filter(session => session.actor === agent)
      .sort((left, right) => (right.created_at || 0) - (left.created_at || 0))[0];
  }

  stop(reason = '用户硬停止', onStop = () => {}) {
    const stopped = this.runtime.hardStop(reason, generation => {
      this.dispatches.discardBefore(generation);
      for (const agent of this.roster()) {
        this.ledger.clearAgentWait(agent);
        if (this.ledger.agentState(agent).state === 'running') this.ledger.putAgentState(agent, {state: 'idle'});
      }
      onStop(generation);
    });
    for (const agent of this.compacting?.keys() ?? []) this.cancelCompaction(agent, reason);
    this.armWaitTimer();
    return stopped;
  }

  async chat(text, {targets = [], run = true} = {}) {
    ensure(typeof text === 'string' && text.trim(), 'chat', '用户消息不能为空');
    if (text.trim().startsWith('/')) return this.command(text, {run});
    let message;
    const mentions = [...text.matchAll(/(?:^|[\s,，;；])@([\p{L}\p{N}_-]+)(?![\p{L}\p{N}_-])/gu)];
    const isGreeting = GREETING.test(text.replace(/(?:^|[\s,，;；])@[\p{L}\p{N}_-]+/gu, ' ').trim());
    let generation;
    let status;
    const stopped = this.store.transaction(() => {
      const roster = this.roster();
      ensure(Array.isArray(targets) && targets.every(agent => roster.includes(agent)), 'targets',
        '目标不是队伍成员');
      const named = mentions.map(match => match[1].toLowerCase());
      const receivers = roster.filter(agent => !this.ledger.isAgentBlocked(agent));
      const interrupted = named.includes('all') ? receivers :
        receivers.filter(agent => targets.includes(agent) || named.includes(agent.toLowerCase()));
      status = this.runStatusFor(roster);
      const publish = next => {
        generation = next;
        message = this.ledger.userBroadcast({text: text.trim(), targets: receivers, resetState: false});
        const chatSeq = this.ledger.userMessageSeq(message.id);
        if (run) for (const agent of roster.filter(agent => !this.ledger.isAgentBlocked(agent))) {
          this.dispatches.enqueue(next, agent, {chatSeq, replyMode: isGreeting ? 'greeting' : 'user_chat'});
        }
      };
      if (interrupted.length && interrupted.length === roster.length) return this.stop('用户 @ 打断', publish);
      const current = this.generation.current();
      publish(current);
      return interrupted.flatMap(agent => {
        this.dispatches.interruptActor(current, agent, this.ledger.userMessageSeq(message.id));
        this.ledger.clearAgentWait(agent);
        this.ledger.putAgentState(agent, {state: 'idle'});
        this.cancelCompaction(agent, '用户 @ 打断');
        return this.runtime.hardStopActor(agent, '用户 @ 打断');
      });
    });
    this.armWaitTimer();
    const deferred = !(run && status === 'ready');
    if (!deferred) this.scheduleDispatch(generation);
    return {message, grant: null, stopped, deferred, run_status: status};
  }

  async command(text, {run = true, requestId, fingerprint} = {}) {
    const result = parseConfiguredCommand(text);
    const parsed = result instanceof Promise ? await result : result;
    if (requestId !== undefined) {
      validateRequestId(requestId);
      ensure(parsed.name === 'new_task', 'request_id', 'request_id 仅支持 /new_task');
    }
    if (parsed.name === 'new_task') {
      return executeNewTask({
        ledger: this.ledger, receipts: this.commandReceipts,
        stop: (reason, onStop) => this.stop(reason, onStop),
        persistDispatch: (members, context, generation) => this.persistDispatch(members, context, generation),
        scheduleDispatch: generation => this.scheduleDispatch(generation),
        runStatusFor: members => this.runStatusFor(members),
      }, {parsed, requestId, fingerprint: requestId === undefined ? undefined :
        fingerprint ?? newTaskFingerprint(text, run), run});
    }
    if (parsed.name === 'compact') {
      // 非主要消息：入队，随该成员下一条真实消息按序附带，不单独唤醒。
      const note = this.enqueueAgentNote(parsed.agent,
        `请压缩你的上下文${parsed.instructions ? `，侧重点：${parsed.instructions}` : ''}`);
      return {kind: 'compact', agent: parsed.agent, status: 'deferred', deferred: true,
        dispatched: false, queued: this.pendingAgentNotes(parsed.agent), note_id: note.id};
    }
    if (parsed.name === 'stop') return {kind: 'stop', stopped: this.stop(), deferred: false, dispatched: false};
    if (parsed.name === 'help' || parsed.name === 'list_agent') {
      const roster = parsed.name === 'list_agent' ? this.roster() : null;
      const summary = roster ? `当前会话成员（${roster.length}）` : '原语帮助';
      const help = roster ? `${summary}：\n${roster.map(agent => `@${agent}`).join('\n')}` : COMMAND_HELP;
      this.ledger.writeStream({kind: 'system', refId: parsed.name, source: 'user',
        summary, indexText: help, payload: {help}});
      return {kind: parsed.name, help, ...(roster ? {participants: roster} : {}),
        stopped: [], deferred: false, dispatched: false};
    }

    if (parsed.name === 'add_agent') {
      const roster = this.roster();
      for (const agent of parsed.agents) {
        // 资格判定统一在 L2（domain/membership.mjs）；非会话场景回退旧预设校验。
        if (this.agentLibrary) assertMember(this.agentLibrary, agent);
        else if (this.settingsForAgent) ensure(this.settingsForAgent(agent), 'agent', `没有已配置的 Agent 预设: ${agent}`);
        // 重复添加直接拒绝，避免「看起来成功、实际没变化」的误导。
        ensure(!roster.includes(agent), 'agent', `${agent} 已在队伍中`);
      }
    }
    if (parsed.name === 'event') {
      let receipt;
      let generation;
      const stopped = this.stop('用户消息硬停止', next => {
        generation = next;
        const roster = this.roster();
        const members = parsed.agents.length ? parsed.agents : roster;
        ensure(members.length, 'agent', '队伍中没有可用的Agent');
        for (const agent of members) ensure(roster.includes(agent), 'targets', `目标不是队伍成员: ${agent}`);
        const message = this.ledger.userBroadcast({text: text.trim(), targets: members});
        const event = this.ledger.createEvent({kind: 'item', taskId: parsed.taskId,
          title: parsed.title, spec: parsed.spec, assignee: members, createdBy: 'user'});
        const status = this.runStatusFor(members);
        const deferred = !(run && status === 'ready');
        if (!deferred) this.persistDispatch(members, {taskId: event.task_id, eventId: event.id}, next);
        receipt = {kind: 'event', message, event, agents: members, deferred,
          dispatched: !deferred, run_status: status};
      });
      if (!receipt.deferred) this.scheduleDispatch(generation);
      return {...receipt, stopped};
    }
    const stopped = this.stop('用户消息硬停止');
    const userMessage = (targets = []) => this.ledger.userBroadcast({text: text.trim(), targets});
    const roster = this.roster();
    if (parsed.name === 'add_agent') {
      const message = userMessage();
      // 加入动作统一走 L2：整体校验 → 单事务写版本绑定与 roster。
      const added = this.agentLibrary
        ? addMembers({registry: this.agentLibrary, ledger: this.ledger, store: this.store}, parsed.agents)
        : parsed.agents.map(agent => this.ledger.addAgent(agent).agent);
      return {kind: 'add_agent', message, agents: added, participants: this.roster(),
        stopped, deferred: false, dispatched: false};
    }

    if (parsed.name === 'remove_agent') {
      for (const agent of parsed.agents) ensure(roster.includes(agent), 'not_found',
        `队伍中没有 ${agent}`);
      ensure(roster.length > parsed.agents.length, 'agent', '不能移除队伍的最后一名Agent');
      const message = userMessage();
      for (const agent of parsed.agents) {
        this.ledger.putAgentState(agent, {state: 'idle'});
        this.ledger.removeAgent(agent);
      }
      return {kind: 'remove_agent', message, agents: parsed.agents,
        participants: this.roster(), stopped, deferred: false, dispatched: false};
    }

    if (parsed.name === 'satisfy_task') {
      const message = userMessage();
      const grant = this.ledger.issueGrant({kind: 'satisfy_task', taskId: parsed.taskId,
        message: text.trim()});
      const task = this.ledger.closeTask(parsed.taskId, {evidence: parsed.evidence,
        by: 'user', grantId: grant.id});
      return {kind: 'satisfy_task', message, task, grant, stopped, deferred: false,
        dispatched: false};
    }

    ensure(false, 'command', `未实现的原语：/${parsed.name}`);
  }

  persistDispatch(agents, context, generation) {
    this.generation.requireCurrent(generation);
    for (const agent of agents) if (!this.ledger.isAgentBlocked(agent) && this.isMember(agent) &&
      (context.inboxSeq || !this.settingsForAgent || this.canRunAgent(agent))) {
      this.dispatches.enqueue(generation, agent, context);
    }
  }

  enqueueBroadcast({agent, generation, sessionId, callId, body, audience, taskId, eventId, requirePermission,
    observedBroadcastCursor}) {
    const broadcast = this.broadcastQueue.then(async () => {
      for (let attempt = 0; ; attempt++) {
        try {
          return this.generation.commit(generation, () => {
            requirePermission?.();
            const roster = this.roster();
            ensure(roster.includes(agent), 'permission', '广播需要当前会话成员身份');
            if (audience === 'user') {
              const [winner] = this.ledger.broadcastEntries(agent, observedBroadcastCursor, true);
              if (winner) return {channelConflict: {source: winner.source, message: winner.message}};
              const normalized = redact(body).trim();
              const digest = createHash('sha256').update(normalized).digest('hex');
              return this.ledger.appendMessage({kind: 'speech', source: agent,
                targets: roster.filter(name => name !== agent && !this.ledger.isAgentBlocked(name)),
                taskId, eventId, text: normalized, externalId: JSON.stringify(['announcement', sessionId, digest])});
            }
            return this.ledger.appendMessage({kind: 'team_broadcast', source: agent,
              targets: roster.filter(name => name !== agent && !this.ledger.isAgentBlocked(name)), text: body,
              externalId: JSON.stringify(['team_broadcast', sessionId, callId])});
          });
        } catch (error) {
          const busy = [5, 6].includes(error.errcode & 255);
          if (!busy || attempt >= 2) throw error;
          await delay(15 * (attempt + 1));
        }
      }
    });
    this.broadcastQueue = broadcast.catch(() => {});
    return broadcast;
  }

  recoverDispatch() {
    const generation = this.store.transaction(() => {
      const current = this.generation.current();
      this.dispatches.discardBefore(current);
      this.dispatches.recover(processIsAlive);
      return current;
    });
    this.ledger.expireWaits();
    this.armWaitTimer();
    this.scheduleDispatch(generation);
  }

  armWaitTimer() {
    clearTimeout(this.waitTimer);
    const deadline = this.ledger.nextWaitDeadline();
    if (deadline === null) return;
    this.waitTimer = setTimeout(() => {
      try {
        if (!this.store.database.isOpen) return;
        this.ledger.expireWaits();
        this.armWaitTimer();
        this.scheduleDispatch(this.generation.current());
      } catch (error) {
        console.error(JSON.stringify({scope: 'team-wait-timer',
          error: error?.code || error?.name, message: String(error?.message ?? error)}));
      }
    }, Math.max(1, deadline - Date.now())).unref();
  }

  scheduleDispatch(generation) {
    if (!this.generation.isCurrent(generation)) return;
    if (this.draining.has(generation)) {
      this.draining.get(generation)?.resolve();
    } else if (this.dispatches.pending(generation).length) {
      this.draining.set(generation, null);
      // 派发链必须吞掉异常：否则会变成未处理的 rejected Promise，Node 直接杀进程。
      const drain = Promise.resolve().then(() => this.drain(generation)).catch(error => {
        console.error(JSON.stringify({scope: 'team-dispatch', generation,
          error: error?.code || error?.name, message: String(error?.message ?? error)}));
      });
      this.work = this.work ? Promise.all([this.work, drain]).then(() => undefined) : drain;
    }
  }

  async drain(generation) {
    const active = new Set();
    try {
      while (this.generation.isCurrent(generation)) {
        const wake = Promise.withResolvers();
        this.draining.set(generation, wake);
        const next = this.store.transaction(() => {
          if (!this.generation.isCurrent(generation)) return [];
          this.ledger.expireWaits();
          // 补位容量必须扣除仍在执行的成员，否则先完成一个就会再次领取整批。
          const available = Math.max(0, this.dispatchConcurrency() - active.size);
          let claimed = 0;
          return this.dispatches.pending(generation).filter(({id, agent, context}) => {
            if (context.chatSeq && context.chatSeq <= this.ledger.agentState(agent).chat_cursor) {
              this.dispatches.finishDelivered(id, generation);
              return false;
            }
            if (context.inboxSeq && context.inboxSeq <= this.ledger.agentState(agent).inbox_cursor) {
              this.dispatches.finishDelivered(id, generation);
              return false;
            }
            if (claimed >= available) return false;
            if (!this.compacting?.has(agent) && !this.ledger.isAgentBlocked(agent) && !this.ledger.agentWait(agent) && this.isMember(agent) && this.canRunAgent(agent) &&
              this.dispatches.claim(id, generation)) {
              claimed += 1;
              return true;
            }
            return false;
          });
        });
        for (const {agent, context, id} of next) {
          const execution = this.run(agent, context, generation, id)
            .finally(() => active.delete(execution));
          active.add(execution);
        }
        if (!active.size) break;
        await Promise.race([...active, wake.promise]);
      }
    } finally {
      this.draining.delete(generation);
      await Promise.all(active);
    }
  }

  recordRunError(agent, {taskId, eventId}, message, session = null) {
    const error = redact(message || '运行结束，未返回错误详情');
    this.ledger.writeStream({kind: 'system', refId: session || agent, source: 'harness', taskId, eventId,
      summary: `${agent} 运行失败：${error}`, indexText: ['agent', agent, 'error', error].join('\n'),
      payload: {agent, error, ...(session ? {session_id: session} : {})}});
  }

  defaultPrompt(agent, replyMode) {
    if (replyMode === 'greeting') return `你是 Agent ${agent}。每位 Agent 都要单独回应用户刚发出的问候，队友的答复不能代替你的。调用 broadcast_to_team（audience=user），用用户的语言简短回应，成功后调用 stop_working。`;
    return [
      `你是Agent ${agent}。请根据当前上下文推进工作。`,
      replyMode === 'user_chat' ? '用户直接向你提问时，用 broadcast_to_team（audience=user）显式作答，再结束本轮。' : '',
      '需要队友核对或补充时，用 send_message_to_team_member 点对点发送；',
      '需要用户裁决时，先用 broadcast_to_team（audience=user）说明要裁决的内容，再用 handoff 交还控制权。无事可做时调用 stop_working。',
      '所有面向用户的发言都通过 broadcast_to_team（audience=user）发送。共享给队友时用 audience=team。'
    ].join('');
  }

  /** Agent 视角的聊天记录：它能看到的消息（用户/发给它的点对点/它自己的发言）+ 最近一轮过程。只读。 */
  transcript(agent) {
    ensure(this.isMember(agent), 'not_found', '会话中没有该 Agent');
    const state = this.ledger.agentState(agent);
    const seenKey = `team-broadcast-seen:${agent}`;
    const broadcastCursor = this.store.get(seenKey) ?? 0;
    const visible = this.ledger.listMessages({limit: 200}).filter(message => {
      if (message.source === agent) return true;
      if (message.kind === 'user') return true;
      return Array.isArray(message.targets) && message.targets.includes(agent);
    });
    const conversation = visible.map(message => ({
      kind: message.kind,
      seq: message.seq,
      from: message.source === 'user' ? null : message.source,
      to: message.targets,
      text: message.body,
    }));

    const session = this.latestSession(agent);
    const run = session ? this.store.get(`session:${session.id}`) : null;
    const lastRun = [];
    for (const message of run?.messages ?? []) {
      if (message.role !== 'assistant') continue;
      for (const block of message.content ?? []) {
        if (block.type === 'thinking') lastRun.push({kind: 'thinking', text: block.thinking});
        else if (block.type === 'toolCall') lastRun.push({kind: 'tool', name: block.name,
          text: JSON.stringify(block.arguments)});
        else if (block.type === 'text') lastRun.push({kind: 'text', text: block.text});
      }
    }
    return {
      agent,
      session: session?.id ?? null,
      cursors: {chat: state.chat_cursor, inbox: state.inbox_cursor, broadcast: broadcastCursor},
      conversation,
      last_run: lastRun,
    };
  }

  /** 核对入口：把一条 needs_check 派发裁决为 finished/discarded，解除该成员后续派发的阻塞。 */
  resolveDispatch(dispatchId, action) {
    ensure(Number.isSafeInteger(Number(dispatchId)), 'config', '派发 id 须为整数');
    ensure(['finished', 'discarded'].includes(action), 'config', '只接受 finished 或 discarded');
    const result = this.store.transaction(() => {
      const row = this.dispatches.needsCheck().find(item => item.id === Number(dispatchId));
      ensure(row, 'not_found', '没有这条待核对派发');
      ensure(this.dispatches.resolve(row.id, action), 'not_found', '该派发已不在待核对状态');
      this.ledger.writeStream({kind: 'system', refId: String(row.id), source: 'harness',
        summary: `待核对派发 #${row.id}（${row.agent}）已裁决为 ${action}`,
        indexText: ['dispatch', String(row.id), row.agent, action].join('\n'),
        payload: {dispatch: row.id, agent: row.agent, action}});
      return {id: row.id, agent: row.agent, status: action};
    });
    this.scheduleDispatch(this.generation.current());
    return result;
  }

  /** 预览某成员在当前会话下的真实上下文：只读（不调模型、不写库、不动游标）。 */
  async previewContext(agent) {
    ensure(this.isMember(agent), 'not_found', '会话中没有该 Agent');
    const baseSettings = this.baseAgentSettings(agent);
    const binding = this.roleBinding(agent);
    const overrides = this.store.get(`agent-settings:${agent}`) ?? {};
    const defaults = this.toolDefaults(baseSettings, agent);
    const optionalTools = this.effectiveAgentTools(overrides, defaults);
    const settings = config({...this.roleModelSettings(baseSettings, binding, agent),
      tools: [...CORE_TOOLS, ...optionalTools]});
    const rendered = await renderTeamSettings(settings, overrides.agents_md, {harnessPrompt: this.harnessPrompt});
    const state = this.ledger.agentState(agent);
    const seenKey = `team-broadcast-seen:${agent}`;
    const broadcastCursor = this.store.get(seenKey) ?? 0;
    const preloaded = this.ledger.preload(agent, {chatCursor: state.chat_cursor,
      inboxCursor: state.inbox_cursor, broadcastCursor});
    const roleMessages = this.libraryVersion(agent) ? this.roleMessagesFor(agent) : [];
    return {
      agent,
      session: this.latestSession(agent)?.id ?? null,
      system_prompt: rendered.system_prompt,
      model: {provider_id: rendered.provider_id, model: rendered.model, network: rendered.network},
      tools: rendered.tools,
      cursors: {chat: state.chat_cursor, inbox: state.inbox_cursor, broadcast: broadcastCursor},
      role_messages: roleMessages,
      preloaded: preloaded.messages,
      messages: [{role: 'system', content: rendered.system_prompt}, ...roleMessages, ...preloaded.messages],
    };
  }

  async run(agent, {prompt = null, taskId = null, eventId = null, replyMode} = {}, generation = this.generation.current(),
    dispatchId = null) {
    ensure(this.isMember(agent), 'permission', `不是队伍成员: ${agent}`);
    ensure(!this.ledger.isAgentBlocked(agent), 'agent_blocked', `Agent ${agent} 已暂停活动`);
    const status = this.agentRunStatus(agent);
    ensure(status !== 'invalid_config', 'invalid_config', `Agent ${agent} 存在不支持的成员配置，须先清除文件绑定或恢复模型默认思考程度`);
    ensure(status !== 'missing_credential', 'missing_key', `Agent ${agent} 缺少服务端模型凭据`);
    if (this.settingsForAgent) ensure(status === 'ready', 'network', `Agent ${agent} 的预设不可在线运行`);
    ensure(!this.compacting?.has(agent), 'session_busy', 'Agent 正在压缩上下文');
    const manual = dispatchId === null;
    const baseSettings = this.baseAgentSettings(agent);
    const binding = this.roleBinding(agent);
    const roleSnapshot = JSON.stringify(binding);
    const settingsKey = `agent-settings:${agent}`;
    const overrides = this.store.get(settingsKey) ?? {};
    const permissionSnapshot = JSON.stringify(overrides);
    const presetSnapshot = JSON.stringify(baseSettings);
    const requirePermission = () => {
      ensure(this.dispatches.isClaimed(dispatchId), 'control_stop', 'Agent 派发已被中断');
      ensure(this.isMember(agent) &&
        JSON.stringify(this.store.get(settingsKey) ?? {}) === permissionSnapshot &&
        JSON.stringify(this.baseAgentSettings(agent)) === presetSnapshot &&
        JSON.stringify(this.roleBinding(agent)) === roleSnapshot, 'permission', 'Agent 设置已改变，须重新派发');
    };
    const effectiveSettings = () => {
      const defaults = this.toolDefaults(baseSettings, agent);
      const optionalTools = this.effectiveAgentTools(overrides, defaults);
      const effective = config({...this.roleModelSettings(baseSettings, binding, agent), tools: [...CORE_TOOLS, ...optionalTools]});
      if (overrides.reasoning_effort !== undefined) effective.reasoning_effort = validateReasoning(effective, overrides.reasoning_effort);
      return effective;
    };
    const manualSettings = manual ? effectiveSettings() : undefined;
    if (manual) {
      dispatchId = this.generation.commit(generation, () => {
        this.ledger.expireWaits();
        if (this.ledger.agentWait(agent) || this.dispatches.hasOutstanding(generation, agent)) return null;
        const id = this.dispatches.enqueue(generation, agent, {prompt, taskId, eventId});
        ensure(this.dispatches.claim(id, generation), 'session_busy', 'Agent 派发已被占用');
        return id;
      });
      if (dispatchId === null) {
        this.scheduleDispatch(generation);
        return {status: 'busy', agent};
      }
    }
    const activeDispatch = {generation, dispatchId};
    this.running.set(agent, activeDispatch);
    let session;
    try {
      const settings = await renderTeamSettings(manualSettings ?? effectiveSettings(), overrides.agents_md, {harnessPrompt: this.harnessPrompt});
      const state = this.ledger.agentState(agent);
      const seenKey = `team-broadcast-seen:${agent}`;
      const preloaded = this.ledger.preload(agent, {chatCursor: state.chat_cursor,
        inboxCursor: state.inbox_cursor, broadcastCursor: this.store.get(seenKey) ?? 0});
      let chatCursor = preloaded.chatCursor;
      let observedChatCursor = state.chat_cursor;
      let inboxCursor = preloaded.inboxCursor;
      let broadcastCursor = preloaded.broadcastCursor;
      let observedBroadcastCursor = this.store.get(seenKey) ?? 0;
      // 非主要消息（如 /compact 指令）不单独唤醒成员，随本条真实消息按入队顺序一并送达。
      const notes = this.drainAgentNotes(agent);
      const delivered = notes.length ? [...preloaded.messages, ...notes.map(note => ({
        role: 'user', content: [{type: 'text', text: `[非主要消息 ${note.id}] ${note.text}`}]
      }))] : preloaded.messages;
      let repliedToUser = false;
      let remindedBeforeStop = false;
      const tools = ledgerTools(this.ledger, {actor: agent, participants: this.roster(),
        messageExternalId: callId => JSON.stringify(['direct', session.id, callId]),
        sessions: {latest: name => this.latestSession(name)},
        commit: write => this.generation.commit(generation, () => {
          requirePermission();
          return write();
        }),
        broadcast: async (body, callId, audience) => {
          const message = await this.enqueueBroadcast({agent, generation,
            sessionId: session.id, callId, body, audience, taskId, eventId, requirePermission,
            observedBroadcastCursor});
          if (audience === 'user' && !message.channelConflict) repliedToUser = true;
          return message;
        },
        beforeStop: () => {
          if (replyMode !== 'greeting' || repliedToUser || remindedBeforeStop) return;
          remindedBeforeStop = true;
          ensure(false, 'greeting_reply_required', '先调用 broadcast_to_team（audience=user）简短回应用户问候，再停止。');
        },
        waitDeadline: () => Date.now() + this.waitMs,
        persistMessageDispatch: (targets, context) => this.persistDispatch(targets, context, generation),
        onMessage: () => {
          this.armWaitTimer();
          this.scheduleDispatch(generation);
        }});
      session = this.generation.commit(generation, () => {
        requirePermission();
        const record = this.runtime.session(settings);
        record.actor = agent;
        record.teamRun = true;
        record.teamTaskId = taskId;
        record.created_at = Date.now();
        this.store.put(`session:${record.id}`, record);
        if (dispatchId !== null) this.dispatches.bindSession(dispatchId, record.id);
        this.ledger.putAgentState(agent, {state: 'running'});
        return record;
      });
      const result = await this.runtime.prompt(session.id,
        prompt || this.defaultPrompt(agent, replyMode), {transport: this.transport,
          preloaded: [this.teammateSnapshot(agent), ...delivered], extraTools: tools, generation,
          teammateSnapshot: () => this.teammateSnapshot(agent),
          terminalTools: ['stop_working'],
          bareFinalReminder: TEAM_FINAL_REMINDER, requireTeamPermission: requirePermission,
          projectRoleMessages: this.libraryVersion(agent) ? () => this.roleMessagesFor(agent) : undefined,
          onProviderContext: context => {
            for (const message of context.messages) {
              if (Number.isInteger(message.teamChatSeq)) {
                observedChatCursor = Math.max(observedChatCursor, message.teamChatSeq);
              }
              if (message.role === 'user' && Number.isInteger(message.teamBroadcastSeq)) {
                observedBroadcastCursor = Math.max(observedBroadcastCursor, message.teamBroadcastSeq);
              }
            }
          },
          preloadNext: () => {
            const pending = this.ledger.preload(agent, {chatCursor, inboxCursor, broadcastCursor});
            chatCursor = pending.chatCursor;
            inboxCursor = pending.inboxCursor;
            broadcastCursor = pending.broadcastCursor;
            return pending.messages;
          }});
      return this.generation.commit(generation, () => {
        if (!this.dispatches.isClaimed(dispatchId)) return {agent, status: 'interrupted'};
        if (result.status !== 'ended') this.ledger.clearAgentWait(agent);
        this.ledger.expireWaits();
        const nextState = result.status === 'ended' ? (this.ledger.agentWait(agent) ? 'waiting' : 'idle') : 'error';
        this.ledger.putAgentState(agent, {state: nextState,
          chat_cursor: observedChatCursor, inbox_cursor: result.status === 'ended' ? inboxCursor : state.inbox_cursor});
        if (result.status === 'ended') this.store.put(seenKey, observedBroadcastCursor);
        if (result.status === 'error') this.recordRunError(agent, {taskId, eventId}, result.error, session.id);
        const unresolved = this.runtime.get(session.id).pendingTools.length || result.status === 'unknown';
        this.dispatches.finish(dispatchId, unresolved ? 'needs_check' : 'finished');
        return {agent, session: session.id, status: result.status, speech: null, tools: tools.length,
          ...(result.status === 'error' && result.error ? {error: result.error} : {})};
      });
    } catch (error) {
      if (this.generation.isCurrent(generation) && this.dispatches.isClaimed(dispatchId)) {
        this.generation.commit(generation, () => {
          this.ledger.clearAgentWait(agent);
          this.ledger.putAgentState(agent, {state: 'error'});
          this.recordRunError(agent, {taskId, eventId}, error.message, session?.id);
          this.dispatches.finish(dispatchId, session ? 'needs_check' : 'finished');
        });
        if (manual) throw error;
        return {agent, status: 'error'};
      }
      return {agent, ...(session ? {session: session.id} : {}), status: 'interrupted', speech: null, tools: 0};
    } finally {
      if (this.running.get(agent) === activeDispatch) this.running.delete(agent);
      this.armWaitTimer();
      if (manual) this.scheduleDispatch(generation);
    }
  }

  search({query = '', kinds = null, taskId = null, eventId = null, agent = null,
    includeSession = [], limit = 20, cursor = null} = {}) {
    const result = this.ledger.view({query, kinds, taskId, eventId, agent, limit, cursor});
    if (!includeSession.length) return result;
    const sessions = includeSession.map(name => {
      const session = this.latestSession(name);
      ensure(session, 'not_found', `没有 ${name} 的会话`);
      return {agent: name, session_id: session.id,
        messages: session.messages.filter(message => !session.teamRun || !isInternalTeamMessage(message)).map(message => {
          const blocks = Array.isArray(message.content) ? message.content : [];
          return {role: message.role, text: blocks.filter(block => block.type === 'text')
            .map(block => block.text).join('\n')};
        }).filter(message => message.text).slice(-10)};
    });
    return {...result, sessions};
  }

  /** 非主要消息：只入队，不唤醒成员；下次真实消息按入队顺序附带。 */
  enqueueAgentNote(agent, text) {
    const key = `agent-notes:${agent}`;
    const notes = this.store.get(key) ?? [];
    const note = {id: notes.length ? notes.at(-1).id + 1 : 1, text, created_at: Date.now()};
    this.store.put(key, [...notes, note]);
    return note;
  }

  drainAgentNotes(agent) {
    const key = `agent-notes:${agent}`;
    const notes = this.store.get(key) ?? [];
    if (!notes.length) return [];
    return this.store.transaction(() => {
      this.store.put(key, []);
      return notes;
    });
  }

  pendingAgentNotes(agent) {
    return (this.store.get(`agent-notes:${agent}`) ?? []).length;
  }

  /** 各成员当前上下文占用（只读估算，不发请求、不写库）；单成员失败不拖垮整页。 */
  async contextUsage() {
    const usage = {};
    let implementation;
    try { implementation = await piCompaction(); }
    catch { return usage; }
    for (const agent of this.roster()) {
      try {
        const history = new ContextHistory(this.store, `agent:${agent}`);
        const projected = await history.project();
        const settings = this.roleModelSettings(this.baseAgentSettings(agent), this.roleBinding(agent), agent);
        const window = settings.compaction?.contextWindow ?? 65536;
        const tokens = implementation.estimateContextTokens(projected).tokens;
        usage[agent] = {tokens, window, percent: Math.min(100, Math.round(tokens / window * 1000) / 10)};
      } catch { /* 该成员不可读时不给数字，界面显示未知 */ }
    }
    return usage;
  }

  state() {
    // 只读投影：到期等待由 armWaitTimer 处理，GET 不产生写副作用、也不触发派发。
    const participants = this.roster();
    const status = this.runStatusFor(participants);
    const generation = this.generation.current();
    return {
      permission: this.conversationPermission(),
      concurrency: this.dispatchConcurrency(),
      participants,
      can_run: status === 'ready',
      run_status: status,
      running: [...this.running].filter(([, active]) => active.generation === generation &&
        this.dispatches.isClaimed(active.dispatchId)).map(([agent]) => agent),
      queued: this.dispatches.pending(generation).map(({agent, context}) => [agent, context]),
      dispatch_needs_check: this.dispatches.needsCheck(),
      tasks: this.ledger.listTasks(),
      events: this.ledger.listEvents(),
      stream: this.ledger.recentStream({limit: 200}),
      messages: this.ledger.listMessages({limit: 200}),
      reviews: this.ledger.listReviews(),
      agents: participants.map(agent => {
        const status = this.agentRunStatus(agent);
        const historyMeta = ContextHistory.peek(this.store, `agent:${agent}`);
        return {...this.ledger.agentState(agent), blocked: this.ledger.isAgentBlocked(agent), wait: this.ledger.agentWait(agent) ?? null,
          compaction: {enabled: Boolean(this.baseAgentSettings(agent)?.compaction?.enabled),
            checkpoints: historyMeta.checkpoint_count, last_at: historyMeta.checkpoint_at,
            busy: Boolean(this.compacting?.has(agent))},
          can_run: status === 'ready', run_status: status};
      })
    };
  }
}
