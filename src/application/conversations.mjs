import {randomUUID} from 'node:crypto';
import path from 'node:path';
import {Application} from './api.mjs';
import {USER_TASK_COMMANDS} from './ledger-tools.mjs';
import {ensure, runStatus} from '../infrastructure/config.mjs';
import {Store} from '../infrastructure/store.mjs';
import {AgentLibrary} from './agent-library.mjs';

const PREFIX = 'conversation:';
const DEFAULT = {id: 'default', title: '默认会话', created_at: null};
const CONVERSATION_ID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;

export class ConversationApplication extends Application {
  constructor(store, settings, {databasePath, presets, ...options}) {
    super(store, settings, options);
    this.teamService.conversationConfig = true;
    this.teamService.agentLibrary = new AgentLibrary(store, this.profiles);
    this.kernel = options.kernel;
    this.directory = `${path.resolve(databasePath)}.conversations`;
    this.presets = Object.keys(presets || {}).length ? presets :
      Object.fromEntries(['A', 'B', 'C'].map(agent => [agent, this.activeProfile]));
    this.conversationApps = new Map();
  }

  catalog() {
    return {
      sessions: [DEFAULT, ...this.store.list(PREFIX).sort((left, right) => right.created_at - left.created_at)],
      presets: Object.entries(this.presets).map(([id, profile]) => {
        const settings = this.profiles[profile];
        return {id, profile, model: settings.model, tools: settings.tools.filter(name => !USER_TASK_COMMANDS.has(name)),
          network: settings.network,
          run_status: runStatus(settings, this.transport || this.kernel)};
      })
    };
  }

  openConversation(record) {
    const saved = this.conversationApps.get(record.id);
    if (saved) return saved.application;
    const store = new Store(path.join(this.directory, `${record.id}.sqlite`));
    try {
      const application = new Application(store, this.settings, {
        profiles: this.profiles,
        defaultProfile: this.activeProfile,
        participants: record.agents,
        transport: this.transport,
        kernel: this.kernel,
        maxConcurrency: this.maxConcurrency,
        settingsForAgent: agent => Object.hasOwn(this.presets, agent) ?
          this.profiles[this.presets[agent]] : undefined,
      });
      application.teamService.agentLibrary = this.teamService.agentLibrary;
      this.conversationApps.set(record.id, {store, application});
      return application;
    } catch (error) {
      store.close();
      throw error;
    }
  }

  createConversation(body) {
    ensure(body && Object.keys(body).every(key => ['title', 'agents'].includes(key)),
      'conversation', '只接受会话名称和 Agent 预设');
    const title = typeof body.title === 'string' ? body.title.trim() : '';
    ensure(title && title.length <= 80, 'conversation', '会话名称须为 1–80 个字符');
    const agents = body.agents;
    ensure(Array.isArray(agents) && agents.length > 0 && agents.length <= Object.keys(this.presets).length &&
      new Set(agents).size === agents.length && agents.every(agent =>
        typeof agent === 'string' && Object.hasOwn(this.presets, agent)),
    'agent', '至少选择一个已配置的 Agent 预设，且不得重复');
    const record = {id: randomUUID(), title, agents, created_at: Date.now()};
    this.openConversation(record);
    this.store.put(`${PREFIX}${record.id}`, record);
    return record;
  }

  async route(method, pathname, body, query) {
    const parts = pathname.split('/').filter(Boolean);
    if (parts.join('/') === 'api/v2/agent-library') {
      if (method === 'GET') return this.teamService.agentLibrary.list();
      if (method === 'POST') return this.teamService.agentLibrary.append(body);
    }
    if (parts[0] !== 'api' || parts[1] !== 'v2' || parts[2] !== 'conversations') {
      return super.route(method, pathname, body, query);
    }
    const [, , , id, ...resource] = parts;
    if (!id && method === 'GET') return this.catalog();
    if (!id && method === 'POST') return this.createConversation(body);
    const record = id === DEFAULT.id ? DEFAULT :
      CONVERSATION_ID.test(id || '') && this.store.get(`${PREFIX}${id}`);
    ensure(record, 'not_found', '会话不存在');
    if (!resource.length && method === 'GET') return record;
    ensure(resource.length && resource.length <= 4, 'not_found', '会话 API 路径不存在');
    const application = id === DEFAULT.id ? this : this.openConversation(record);
    if (resource.length === 1 && resource[0] === 'permission' && ['GET', 'PATCH'].includes(method)) {
      return application.teamService.conversationPermission(method === 'PATCH' ? body : undefined);
    }
    if (resource.length === 3 && resource[0] === 'agents' && ['settings', 'role'].includes(resource[2]) &&
      ['GET', 'PATCH'].includes(method)) {
      let agent;
      try { agent = decodeURIComponent(resource[1]); }
      catch { ensure(false, 'not_found', 'Agent 不存在'); }
      if (resource[2] === 'role') {
        return application.teamService.agentRole(agent, method === 'PATCH' ? body : undefined);
      }
      return application.teamService.agentConfiguration(agent, method === 'PATCH' ? body : undefined);
    }
    const result = await application.routeV2(method, resource, body, query);
    ensure(result !== undefined, 'not_found', '会话中没有此记录');
    return result;
  }

  closeConversations() {
    for (const {store} of this.conversationApps.values()) store.close();
    this.conversationApps.clear();
  }

  recoverTeamDispatch() {
    this.teamService.recoverDispatch();
    for (const record of this.store.list(PREFIX)) {
      this.openConversation(record).teamService.recoverDispatch();
    }
  }

  async waitForTeamWork() {
    await Promise.all([this.teamService.work, ...Array.from(this.conversationApps.values(),
      ({application}) => application.teamService.work)]);
  }
}
