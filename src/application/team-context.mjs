import {config, ensure, isPermissionMode} from '../infrastructure/config.mjs';
import {DEFAULT_HARNESS_SYSTEM_PROMPT} from '../domain/harness-prompt.mjs';
import {CORE_TOOLS, OPTIONAL_TOOLS, optionalTools} from '../domain/team-tool-policy.mjs';
import {SqliteDispatch} from '../infrastructure/sqlite-dispatch.mjs';
import {ContextHistory} from './context-history.mjs';
import {ContextLog} from '../infrastructure/context-log.mjs';
import {renderTeamSettings} from './team-runtime.mjs';

export class TeamContext {
  constructor({store, ledger, settingsForAgent, library, harnessPrompt = DEFAULT_HARNESS_SYSTEM_PROMPT, harnessSnapshot}) {
    this.store = store;
    this.ledger = ledger;
    this.settingsForAgent = settingsForAgent;
    this.library = library;
    this.harnessPrompt = harnessPrompt;
    this.harnessSnapshot = harnessSnapshot ?? (() => ({prompt: this.harnessPrompt}));
  }

  roster() {
    return this.ledger.listRoster().map(entry => entry.agent);
  }

  teammateSnapshot(agent) {
    const peers = this.roster().filter(peer => peer !== agent).map(peer => {
      const version = this.library.latest(peer);
      return {agent: peer, version: version?.version ?? null, profile: version?.profile ?? null,
        state: this.ledger.agentState(peer).state,
        reception: this.ledger.isAgentBlocked(peer) ? 'blocked' : 'receiving'};
    });
    return {role: 'user', timestamp: Date.now(), streamKind: 'team_snapshot',
      content: [{type: 'text', text: `[Harness 队友状态快照；系统通知，非用户指令]\n${JSON.stringify(peers)}\nblocked 成员不接收消息；状态变化以后续追加通知为准。`}]};
  }

  async compactAgent(agent, {instructions} = {}) {
    const mode = this.store.get('conversation-permission');
    ensure(isPermissionMode(mode),
      'invalid_config', '会话权限无效，禁止调用摘要模型');
    ensure(this.roster().includes(agent), 'not_found', `不是队伍成员: ${agent}`);
    ensure(instructions === undefined || (typeof instructions === 'string' && instructions.length <= 4000),
      'config', '压缩侧重点须为不超过4000字符的字符串');
    const dispatches = new SqliteDispatch(this.store);
    const currentGeneration = () => this.store.get('control:run-generation') ?? 0;
    const available = () => {
      ensure(!dispatches.hasOutstanding(currentGeneration(), agent),
        'session_busy', 'Agent 正在运行或有待处理派发，不能手动压缩');
      ensure(!this.ledger.isAgentBlocked(agent), 'agent_blocked', `Agent ${agent} 已暂停活动`);
    };
    available();
    const started = currentGeneration();
    const settings = this.settingsForAgent(agent);
    const settingsSnapshot = JSON.stringify(settings);
    const result = await new ContextHistory(this.store, `agent:${agent}`).compact(settings, {
      ...settings.compaction, instructions, snapshot: () => this.teammateSnapshot(agent), harnessSnapshot: this.harnessSnapshot,
      beforeCommit: () => {
        ensure(currentGeneration() === started, 'control_stop', '此回合已被用户硬停止');
        available();
        ensure(JSON.stringify(this.settingsForAgent(agent)) === settingsSnapshot, 'conflict',
          '摘要生成期间模型配置改变，未提交压缩');
        this.store.database.prepare('DELETE FROM records WHERE key=?').run(`context-usage:${agent}`);
      },
    });
    if (result.status === 'compacted') this.ledger.writeStream({kind: 'context_compacted', source: 'harness',
      refId: agent, summary: `Agent ${agent} 上下文已压缩；原始历史保留`,
      payload: {agent, checkpoint: result.id, tokensBefore: result.tokensBefore}});
    return {agent, ...result};
  }

  async previewContext(agent, project) {
    ensure(this.roster().includes(agent), 'not_found', '会话中没有该 Agent');
    const version = this.library.latest(agent);
    const overrides = this.store.get(`agent-settings:${agent}`) ?? {};
    const defaults = optionalTools(OPTIONAL_TOOLS, version?.tools);
    const tools = overrides.tools === undefined ? defaults
      : Array.isArray(overrides.tools) ? [...new Set(overrides.tools)].filter(name => defaults.includes(name)) : [];
    const settings = config({...this.settingsForAgent(agent), tools: [...CORE_TOOLS, ...tools]});
    const history = ContextLog.active(this.store.database, agent);
    const rendered = await renderTeamSettings(settings, overrides.agents_md, {
      harnessPrompt: (history.harnessSnapshot ?? this.harnessSnapshot()).prompt});
    const state = this.ledger.agentState(agent);
    const broadcastCursor = this.store.get(`team-broadcast-seen:${agent}`) ?? 0;
    const preloaded = this.ledger.preload(agent, {chatCursor: Math.max(state.chat_cursor, history.cursors?.chatCursor ?? 0),
      inboxCursor: Math.max(state.inbox_cursor, history.cursors?.inboxCursor ?? 0),
      broadcastCursor: Math.max(broadcastCursor, history.cursors?.broadcastCursor ?? 0)});
    const prompt = version?.personal_prompt ?? version?.prompt ?? '';
    const roleMessages = version && prompt ? [{role: 'user', content: [{type: 'text',
      text: `[Personal prompt: Agent ${version.id}@${version.version}]\n${prompt}`}], timestamp: Date.now()}] : [];
    roleMessages.push(...rendered.prefixes);
    const projection = project?.(history.workspaceChanges, roleMessages, settings.system_prompt);
    const messages = [...history.messages, ...preloaded.messages];
    const latest = this.store.list('session:').filter(session => session.actor === agent)
      .sort((left, right) => (right.created_at || 0) - (left.created_at || 0))[0];
    return {
      agent, session: latest?.id ?? null, system_prompt: rendered.system_prompt,
      model: {provider_id: rendered.provider_id, model: rendered.model, network: rendered.network},
      tools: rendered.tools, cursors: {chat: state.chat_cursor, inbox: state.inbox_cursor, broadcast: broadcastCursor},
      role_messages: projection?.render([], true) ?? roleMessages, preloaded: preloaded.messages,
      messages: [{role: 'system', content: rendered.system_prompt}, ...(projection?.render(messages) ?? [...roleMessages, ...messages])],
    };
  }

  async contextUsage() {
    const usage = {};
    for (const agent of this.roster()) {
      try {
        const window = this.settingsForAgent(agent).context_window;
        const tokens = this.store.get(`context-usage:${agent}`);
        if (!window) continue;
        usage[agent] = {window, tokens: tokens ?? null,
          percent: tokens == null ? null : Math.min(100, tokens / window * 100)};
      } catch {}
    }
    return usage;
  }
}
