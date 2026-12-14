import {createHash, randomUUID} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {Application} from './api.mjs';
import {ledgerTools} from './ledger-tools.mjs';
import {OPTIONAL_TOOLS, TOOL_CATALOG, optionalTools} from '../domain/team-tool-policy.mjs';
import {basicTools} from '../infrastructure/tools.mjs';
import {config, ensure, HarnessError, loadProfiles, runStatus} from '../infrastructure/config.mjs';
import {Store} from '../infrastructure/store.mjs';
import {requirePermissionMode} from '../infrastructure/permission-policy.mjs';
import {reasoningOptions} from '../infrastructure/reasoning.mjs';
import {atomicWriteFileSync, stageFileSync} from '../infrastructure/atomic-file.mjs';
import {AgentLibrary} from './agent-library.mjs';
import {memberIds, validMember, pruneMembers} from '../domain/membership.mjs';
import {DEFAULT_HARNESS_SYSTEM_PROMPT} from '../domain/harness-prompt.mjs';

const PREFIX = 'conversation:';
const DEFAULT = {id: 'default', title: '默认会话', created_at: null};
const CONVERSATION_ID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
// 空闲会话在多长时间后释放（10 分钟）。
const IDLE_CONVERSATION_MS = 10 * 60 * 1000;

export class ConversationApplication extends Application {
  constructor(store, settings, {databasePath, presets, ...options}) {
    // 与 Application 的默认一致：没传 profiles 时用 {default: settings}，
    // 否则 AgentLibrary 的 profile 校验会拿空对象、任何库记录都无法建档。
    const library = new AgentLibrary(store, options.profiles ?? {default: settings});
    super(store, settings, {...options, participants: library.ids()});
    this.teamService.conversationConfig = true;
    this.teamService.agentLibrary = library;
    // 成员的模型配置一律从 Agent 库版本取，不再接受 config 预设直连。
    this.teamService.settingsForAgent = agent => this.agentSettings(agent);
    this.kernel = options.kernel;
    this.directory = `${path.resolve(databasePath)}.conversations`;
    this.configFile = options.configFile ?? null;
    // Harness 级规范来自部署配置顶层；缺失时用统一默认文本。
    this.teamService.harnessPrompt = this.readHarnessPrompt();
    this.conversationApps = new Map();
    this.pruneIllegalMembers();
  }

  readDeployConfig() {
    if (!this.configFile) return null;
    let document;
    try { document = JSON.parse(fs.readFileSync(this.configFile, 'utf8')); }
    catch (error) {
      if (error.code === 'ENOENT') return null;
      // 解析错误可能包含文件原文，不将其回显到接口或日志。
      throw new HarnessError('config', '部署配置无法读取或解析，已拒绝操作以保护原文件');
    }
    ensure(document && typeof document === 'object' && !Array.isArray(document),
      'config', '部署配置须为 JSON 对象，已拒绝操作以保护原文件');
    return document;
  }

  readHarnessPrompt() {
    const harness = this.readDeployConfig()?.harness_system_prompt;
    const prompt = typeof harness === 'string' ? harness : harness?.prompt;
    return prompt && String(prompt).trim() ? String(prompt) : DEFAULT_HARNESS_SYSTEM_PROMPT;
  }

  /** 部署配置的内容版本（用于防止多标签页整表覆盖）。 */
  configRevision() {
    if (!this.configFile) return '0';
    try {
      return createHash('sha256').update(fs.readFileSync(this.configFile)).digest('hex').slice(0, 12);
    } catch { return '0'; }
  }

  /** 可注册工具名（文件工具 + 队伍协作原语）；用作 profile 默认工具集的合法值。 */
  registeredToolNames() {
    const fileTools = [...basicTools({tools: [], timeout_ms: 1000}).registry.keys()];
    const teamTools = ledgerTools(null, {actor: 'A'}).map(tool => tool.name);
    return [...new Set([...fileTools, ...teamTools])];
  }

  /** Harness 管理：system prompt 与模型供应商（凭据只给引用名，不给值）。 */
  harnessConfig() {
    const document = this.readDeployConfig();
    const harness = document?.harness_system_prompt;
    const configured = typeof harness === 'string' ? harness : harness?.prompt;
    return {
      config_file: this.configFile,
      revision: this.configRevision(),
      system_prompt: {
        prompt: configured && String(configured).trim() ? String(configured) : DEFAULT_HARNESS_SYSTEM_PROMPT,
        source: configured && String(configured).trim() ? (harness?.source ?? 'config') : 'default',
        version: harness?.version ?? 0,
        editable: Boolean(this.configFile),
      },
      profiles: Object.entries(document?.profiles ?? {}).map(([name, profile]) => ({
        name, provider_id: profile.provider_id, model: profile.model,
        network: Boolean(profile.network), base_url: profile.base_url,
        credential_ref: profile.credential_ref,
        reasoning_effort: profile.reasoning_effort ?? 'default',
        reasoning_options: reasoningOptions(profile),
        key_present: Boolean(profile.credential_ref?.startsWith('env:') &&
          process.env[profile.credential_ref.slice(4)]),
      })),
      available_tools: this.registeredToolNames(),
      tool_catalog: TOOL_CATALOG,
      active: document?.active ?? null,
    };
  }

  credentialsFile() {
    return this.configFile ? path.join(path.dirname(this.configFile), 'teamharness.credentials.json') : null;
  }

  readCredentials() {
    const file = this.credentialsFile();
    if (!file) return {};
    let credentials;
    try { credentials = JSON.parse(fs.readFileSync(file, 'utf8')); }
    catch (error) {
      if (error.code === 'ENOENT') return {};
      // JSON 解析错误可能包含原文片段；此处不可拼接底层错误消息。
      throw new HarnessError('config', '凭据文件无法读取或解析，已拒绝保存以保护原有凭据');
    }
    ensure(credentials && typeof credentials === 'object' && !Array.isArray(credentials) &&
      Object.entries(credentials).every(([name, value]) => /^[A-Z_][A-Z0-9_]*$/.test(name) &&
        typeof value === 'string'), 'config', '凭据文件格式不合法，已拒绝保存以保护原有凭据');
    return credentials;
  }

  writeCredentials(credentials) {
    const file = this.credentialsFile();
    if (!file) return;
    atomicWriteFileSync(file, `${JSON.stringify(credentials, null, 2)}\n`);
  }

  /** 供应商写入：只改内存 document 并返回待写凭据；真正落盘由 updateHarnessConfig 在校验通过后执行。 */
  updateProfiles(document, profiles) {
    ensure(Array.isArray(profiles), 'config', 'profiles 须为数组');
    // 派生出的凭据变量名必须唯一，否则两个供应商共用同一把 key。
    const derived = new Map();
    for (const profile of profiles) {
      ensure(profile && typeof profile.name === 'string', 'config', '供应商配置须含 name');
      const envName = `HARNESS_${profile.name.toUpperCase().replace(/[^A-Z0-9]/g, '_')}_KEY`;
      ensure(!derived.has(envName), 'config',
        `供应商 ${profile.name} 与 ${derived.get(envName)} 会派生出相同的凭据变量 ${envName}，请改名`);
      derived.set(envName, profile.name);
    }
    const template = Object.values(document.profiles ?? {})[0] ?? {};
    const next = {...(document.profiles ?? {})};
    const additions = {};
    for (const profile of profiles) {
      ensure(profile && typeof profile === 'object' && !Array.isArray(profile), 'config', '供应商配置须为对象');
      const name = profile.name;
      ensure(typeof name === 'string' && /^[A-Za-z0-9_-]{1,32}$/.test(name),
        'config', '供应商名须为 1–32 位字母、数字、下划线或连字符');
      ensure(typeof profile.base_url === 'string' && /^https:\/\/[^\s/]+(\/[^\s]*)?$/.test(profile.base_url.trim()),
        'config', 'base_url 须为 HTTPS 地址');
      ensure(typeof profile.model === 'string' && profile.model.trim(), 'config', '模型名不能为空');
      const existing = next[name];
      const isNew = !existing;
      const base = existing ?? template;
      const provider = typeof profile.provider_id === 'string' && profile.provider_id.trim()
        ? profile.provider_id.trim() : (base.provider_id ?? 'custom');
      const envName = `HARNESS_${name.toUpperCase().replace(/[^A-Z0-9]/g, '_')}_KEY`;
      const key = typeof profile.key === 'string' ? profile.key.trim() : '';
      const baseUrl = profile.base_url.trim();
      // 凭据只能绑定本供应商、且端点变更后必须重填，避免把旧密钥发到新主机。
      ensure(!isNew || key, 'config', `新增供应商 ${name} 必须填写 API Key`);
      ensure(!existing || existing.base_url === baseUrl || key, 'config',
        `供应商 ${name} 的 base_url 变更后必须重新填写 API Key（旧密钥不可发往新主机）`);
      if (key) additions[envName] = key;
      const credentialRef = key ? `env:${envName}` : (existing?.credential_ref ?? `env:${envName}`);
      // 模型供应商只绑定模型与凭据，不绑定工具集；工具由 Agent 版本配置。
      const providerBase = {...base};
      delete providerBase.tools;
      const model = profile.model.trim();
      const reasoningEffort = profile.reasoning_effort === undefined
        ? (providerBase.reasoning_effort ?? 'default') : profile.reasoning_effort;
      ensure(typeof reasoningEffort === 'string' &&
        reasoningOptions({base_url: baseUrl, model}).includes(reasoningEffort), 'config',
      `供应商 ${name} 的默认思考强度不被该模型支持`);
      next[name] = {...providerBase, provider_id: provider, base_url: baseUrl,
        api: 'openai-chat-completions', model,
        credential_ref: credentialRef, reasoning_effort: reasoningEffort,
        network: profile.network === undefined ? Boolean(base.network) : Boolean(profile.network)};
    }
    // 未提交的供应商视为删除；拒绝删除当前 active 或被 Agent 库引用的。
    const keep = new Set(profiles.map(profile => profile.name));
    const referenced = new Set();
    const library = this.teamService.agentLibrary;
    for (const id of library.ids()) {
      for (const record of library.versions(id)) referenced.add(record.profile);
    }
    const removals = [];
    for (const name of Object.keys(next)) {
      if (keep.has(name)) continue;
      ensure(document.active !== name, 'config', `不能删除当前使用的供应商: ${name}`);
      ensure(!referenced.has(name), 'config', `供应商 ${name} 仍被 Agent 库的版本引用，请先改绑再删除`);
      delete next[name];
      removals.push(`HARNESS_${name.toUpperCase().replace(/[^A-Z0-9]/g, '_')}_KEY`);
    }
    document.profiles = next;
    return {additions, removals};
  }

  /** 保存配置后热刷新：profiles 是启动时加载的内存缓存，刷新后全体 Agent 立即用新供应商。 */
  reloadProfiles() {
    if (!this.configFile) return;
    const catalog = loadProfiles(this.configFile);
    const profiles = Object.fromEntries(Object.entries(catalog.profiles)
      .map(([name, value]) => [name, config(value)]));
    const active = this.activeProfile && Object.hasOwn(profiles, this.activeProfile)
      ? this.activeProfile : catalog.active;
    this.profiles = profiles;
    this.activeProfile = active;
    if (profiles[active]) this.settings = profiles[active];
    // Agent 库自己持有构造时的 profiles 快照（append 用它校验 profile），必须同步刷新。
    if (this.teamService.agentLibrary) this.teamService.agentLibrary.profiles = profiles;
    // 子会话自己持有 profiles/settings 副本；settingsForAgent 走父级，但 fallback 也需同步。
    for (const {application} of this.conversationApps.values()) {
      application.profiles = profiles;
      if (profiles[active]) {
        application.settings = profiles[active];
        application.activeProfile = active;
      }
    }
  }

  updateHarnessConfig(body) {
    ensure(body && typeof body === 'object' && !Array.isArray(body) &&
      Object.keys(body).every(key => ['system_prompt', 'profiles', 'expected_revision'].includes(key)),
      'config', 'Harness 管理只接受 system_prompt、profiles 与 expected_revision');
    ensure(this.configFile, 'config', '当前没有可写的部署配置');
    // 乐观并发：别的窗口改过配置就拒绝整表覆盖，要求重新读取。
    if (body.expected_revision !== undefined) {
      ensure(body.expected_revision === this.configRevision(), 'conflict',
        '配置已被其它窗口修改，请重新读取后再保存');
    }
    const document = this.readDeployConfig() ?? {};
    if (body.system_prompt !== undefined) {
      const prompt = body.system_prompt;
      ensure(typeof prompt === 'string' && prompt.trim().length > 0 && prompt.length <= 20000,
        'config', 'harness system prompt 须为 1–20000 字符');
      const version = (document.harness_system_prompt?.version ?? 0) + 1;
      document.harness_system_prompt = {prompt, version, source: 'config'};
    }
    // 在创建临时配置文件之前先读取凭据，损坏时不产生任何写入。
    const credentials = body.profiles !== undefined ? this.readCredentials() : null;
    const pending = body.profiles !== undefined ? this.updateProfiles(document, body.profiles) : null;
    // 密钥存在独立文件。只换密钥时也要使旧草稿失效，不把密钥或其摘要放到主配置。
    if (pending && Object.keys(pending.additions).length) document.credential_revision = randomUUID();
    // 先用启动同一套 loadProfiles/config() 校验，通过后才落盘（避免写坏配置导致下次起不来）。
    const text = `${JSON.stringify(document, null, 2)}\n`;
    const credentialsFile = pending ? this.credentialsFile() : null;
    let previousCredentials = null;
    if (credentialsFile) {
      try { previousCredentials = fs.readFileSync(credentialsFile); }
      catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
    const staged = stageFileSync(this.configFile, text);
    let credentialsWritten = false;
    try {
      try { loadProfiles(staged.path); }
      catch (error) {
        throw new HarnessError('config', `配置校验失败，未保存: ${error.message}`);
      }
      if (pending) {
        Object.assign(credentials, pending.additions);
        for (const env of pending.removals) delete credentials[env];
        this.writeCredentials(credentials);
        credentialsWritten = true;
      }
      staged.commit();
    } catch (error) {
      if (credentialsWritten) {
        try {
          // 主配置未替换成功，恢复凭据原始字节；原先不存在则撤销刚创建的文件。
          if (previousCredentials === null) fs.rmSync(credentialsFile, {force: true});
          else atomicWriteFileSync(credentialsFile, previousCredentials);
        } catch {
          throw new HarnessError('config', '配置保存失败且凭据恢复失败，请核对部署配置与凭据文件后重试');
        }
      }
      throw error;
    } finally { staged.discard(); }
    // 文件替换成功后再改环境，避免主配置保存失败却提前切换运行中的密钥。
    if (pending) {
      for (const [env, value] of Object.entries(pending.additions)) process.env[env] = value;
      for (const env of pending.removals) delete process.env[env];
    }
    // 落盘成功后才更新内存里的 harness 规范。
    if (document.harness_system_prompt?.prompt) {
      this.teamService.harnessPrompt = document.harness_system_prompt.prompt;
      for (const {application} of this.conversationApps.values()) {
        application.teamService.harnessPrompt = this.teamService.harnessPrompt;
      }
    }
    this.reloadProfiles();
    return this.harnessConfig();
  }

  /** 成员的唯一合法来源是 Agent 库；返回该 Agent 在库里的最新版本配置。 */
  agentSettings(agent) {
    const version = this.teamService.agentLibrary.latest(agent);
    if (!version) return undefined;
    ensure(Object.hasOwn(this.profiles, version.profile), 'agent_library',
      `Agent ${agent} 引用的 profile 不存在: ${version.profile}`);
    return this.profiles[version.profile];
  }

  /** 清掉不在 Agent 库里的历史成员，防止旧库里的"违法会话"继续存在。
   *  资格判定与清理动作都在 L2（domain/membership.mjs），这里只负责遍历会话。 */
  pruneIllegalMembers() {
    for (const application of [this, ...Array.from(this.conversationApps.values(),
      ({application}) => application)]) {
      pruneMembers({registry: this.teamService.agentLibrary, ledger: application.ledger,
        dispatches: application.teamService.dispatches}, application);
    }
  }

  cataloguePresets() {
    const library = this.teamService.agentLibrary;
    const presets = [];
    for (const id of library.ids()) {
      const version = library.latest(id);
      const settings = this.profiles[version.profile];
      // 库记录引用了已删除/改名的 profile 时跳过该条，不能让整个会话目录 500。
      if (!settings) continue;
      presets.push({id, profile: version.profile, model: settings.model,
        tools: [...ledgerTools(null, {actor: id}).map(tool => tool.name), ...optionalTools(OPTIONAL_TOOLS, version.tools)],
        network: settings.network,
        run_status: runStatus(settings, this.transport || this.kernel)});
    }
    return presets;
  }

  catalog() {
    return {
      sessions: [DEFAULT, ...this.store.list(PREFIX).filter(record => !record.archived_at)
        .sort((left, right) => right.created_at - left.created_at)],
      presets: this.cataloguePresets()
    };
  }

  /** 空闲会话自动释放：长跑时避免句柄与内存随会话数线性增长。 */
  pruneIdleConversations() {
    const now = Date.now();
    for (const [id, entry] of [...this.conversationApps]) {
      if (now - (entry.lastUsed ?? 0) < IDLE_CONVERSATION_MS) continue;
      const service = entry.application.teamService;
      try {
        if (service.running.size || service.compacting?.size) continue;
        // 核查等待仍由该实例的定时器负责到期唤醒，关闭库会丢失自动恢复职责。
        if (service.ledger.nextWaitDeadline() !== null) continue;
        if (service.dispatches.pending(service.generation.current()).length) continue;
        if (service.dispatches.needsCheck().length) continue;
      } catch { continue; }
      try { entry.application.closeConversations?.(); } catch { /* 已关闭 */ }
      clearTimeout(service.waitTimer);
      try { entry.store.close(); } catch { /* 已关闭 */ }
      this.conversationApps.delete(id);
    }
  }

  openConversation(record) {
    const saved = this.conversationApps.get(record.id);
    if (saved) {
      saved.lastUsed = Date.now();
      return saved.application;
    }
    this.pruneIdleConversations();
    const store = new Store(path.join(this.directory, `${record.id}.sqlite`));
    try {
      const application = new Application(store, this.settings, {
        profiles: this.profiles,
        defaultProfile: this.activeProfile,
        participants: record.agents,
        transport: this.transport,
        kernel: this.kernel,
        maxConcurrency: this.maxConcurrency,
        settingsForAgent: agent => this.agentSettings(agent),
      });
      application.teamService.conversationConfig = true;
      application.teamService.agentLibrary = this.teamService.agentLibrary;
      application.teamService.harnessPrompt = this.teamService.harnessPrompt;
      this.conversationApps.set(record.id, {store, application, lastUsed: Date.now()});
      this.pruneIllegalMembers();
      return application;
    } catch (error) {
      // 构造失败时可能已放进 Map（prune 抛错），必须移除并容错关闭，避免留下已关闭的实例。
      this.conversationApps.delete(record.id);
      try { store.close(); } catch { /* 已关闭 */ }
      throw error;
    }
  }

  createConversation(body) {
    ensure(body && Object.keys(body).every(key => ['title', 'agents', 'permission_mode'].includes(key)),
      'conversation', '只接受会话名称、Agent成员和权限档位，不支持额外工作区绑定');
    requirePermissionMode(body.permission_mode ?? 'read-only');
    const title = typeof body.title === 'string' ? body.title.trim() : '';
    ensure(title && title.length <= 80, 'conversation', '会话名称须为 1–80 个字符');
    const agents = body.agents;
    const libraryIds = memberIds(this.teamService.agentLibrary);
    ensure(Array.isArray(agents) && agents.length > 0 && agents.length <= libraryIds.length &&
      new Set(agents).size === agents.length &&
      agents.every(agent => validMember(this.teamService.agentLibrary, agent)),
    'agent', '会话成员只能从 Agents 管理里已建的 Agent 中选择，且不得重复；请先在 Agents 管理里创建 Agent');
    const record = {id: randomUUID(), title, agents, created_at: Date.now()};
    try {
      return this.store.transaction(() => {
        this.store.put(`${PREFIX}${record.id}`, record);
        const application = this.openConversation(record);
        application.teamService.conversationPermission({mode: body.permission_mode ?? 'read-only'});
        return record;
      });
    } catch (error) {
      // SQLite 事务只能回滚目录，跨库打开的实例需显式释放。
      const entry = this.conversationApps.get(record.id);
      if (entry) {
        clearTimeout(entry.application.teamService.waitTimer);
        try { entry.store.close(); } finally { this.conversationApps.delete(record.id); }
      }
      throw error;
    }
  }

  /** 旧记录 → canonical 投影：prompt→personal_prompt，model 从 profiles[profile] 解析，created_at 不臆造。 */
  canonicalVersion(record) {
    const settings = this.profiles[record.profile];
    const model = record.model ?? (settings ? {
      provider_id: settings.provider_id,
      base_url: settings.base_url,
      api: settings.api,
      credential_ref: settings.credential_ref,
      network: settings.network,
      name: settings.model,
    } : null);
    return {
      id: record.id,
      version: record.version,
      personal_prompt: record.personal_prompt ?? record.prompt,
      model,
      profile: record.profile,
      ...(record.tools === undefined ? {} : {tools: record.tools}),
      created_at: record.created_at ?? null,
    };
  }

  /** `GET …/config` 的只读投影：现役 Node 没有独立的 conversation-config 记录，成员以 roster 为准。 */
  conversationConfig(application, id) {
    const roster = application.participants;
    const personal_prompt_text = {};
    const files = roster.map(agent => {
      const service = application.teamService;
      const binding = service.roleBinding(agent);
      const version = service.libraryVersion(agent);
      const invalid = binding.workspace_prompt != null;
      if (!invalid && version) personal_prompt_text[agent] = service.memberPrompt(agent);
      return {agent, filename: binding.workspace_prompt ?? null, available: !invalid && Boolean(version),
        source: 'agent_library', version: version?.version ?? null,
        reason: invalid ? 'invalid_config' : version ? null : 'missing_agent',
        message: invalid ? '工作区角色文件读取未启用，必须清除绑定后才能运行' : version ? null : 'Agent 库中不存在该成员'};
    });
    const errors = {};
    for (const file of files) if (!file.available) errors[file.agent] = {error: file.reason, message: file.message};
    return {session: id, source: 'agent_library', personal_prompt_text, agents: roster, roster,
      consistent: Object.keys(errors).length === 0,
      workspace_prompt: null, workspace_prompt_text: null,
      workspace_prompt_errors: Object.keys(errors).length ? errors : null,
      files, workspace: application.settings?.workspace ?? null};
  }

  async route(method, pathname, body, query) {
    const parts = pathname.split('/').filter(Boolean);
    if (parts.join('/') === 'api/v2/harness') {
      if (method === 'GET') return this.harnessConfig();
      if (method === 'PATCH') return this.updateHarnessConfig(body);
    }
    if (parts.join('/') === 'api/v2/agent-library') {
      if (method === 'GET') {
        const list = this.teamService.agentLibrary.list();
        if (query?.get('schema') === 'canonical') {
          return {versions: list.versions.map(record => this.canonicalVersion(record)),
            profiles: list.profiles};
        }
        return list;
      }
      if (method === 'POST') return this.teamService.agentLibrary.append(body);
    }
    if (parts[0] !== 'api' || parts[1] !== 'v2' || parts[2] !== 'conversations') {
      if (method !== 'GET' && (parts[2] === 'sessions' ||
        parts[1] === 'v2' && ['chat', 'run', 'tasks', 'events', 'messages'].includes(parts[2]))) {
        ensure(this.teamService.conversationPermission().valid, 'invalid_config',
          '默认会话权限无效，请先配置权限');
      }
      return super.route(method, pathname, body, query);
    }
    const [, , , id, ...resource] = parts;
    if (!id && method === 'GET') return this.catalog();
    if (!id && method === 'POST') return this.createConversation(body);
    const record = id === DEFAULT.id ? DEFAULT :
      CONVERSATION_ID.test(id || '') && this.store.get(`${PREFIX}${id}`);
    ensure(record && !record.archived_at, 'not_found', '会话不存在');
    if (!resource.length && method === 'PATCH') {
      ensure(id !== DEFAULT.id, 'permission', '默认会话名称固定');
      ensure(body && Object.keys(body).length === 1 && typeof body.title === 'string' &&
        body.title.trim().length > 0 && body.title.trim().length <= 80, 'conversation', '名称须为1–80字符');
      const next = {...record, title: body.title.trim()};
      this.store.put(`${PREFIX}${id}`, next);
      return next;
    }
    if ((!resource.length && method === 'DELETE') ||
      (resource.length === 1 && resource[0] === 'archive' && method === 'POST')) {
      ensure(id !== DEFAULT.id, 'permission', '默认会话不能清理');
      const entry = this.conversationApps.get(id);
      const service = entry?.application.teamService;
      ensure(!service?.running.size && !service?.compacting?.size,
        'session_busy', '会话仍在执行或压缩，不能清理');
      const filename = path.join(this.directory, `${id}.sqlite`);
      // 不初始化Application：无效profile或成员配置不能妨碍清理入口。
      ensure(fs.existsSync(filename), 'conversation', '会话数据库缺失，无法确认执行状态');
      const db = new DatabaseSync(filename);
      try {
        db.exec('PRAGMA busy_timeout=5000; BEGIN IMMEDIATE');
        const tables = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(row => row.name));
        ensure(tables.has('team_dispatch') && tables.has('records') && tables.has('ledger_agent_wait'),
          'conversation', '会话数据库结构不完整，无法确认执行状态');
        ensure(!db.prepare("SELECT 1 FROM team_dispatch WHERE status IN ('pending','claimed','needs_check') LIMIT 1").get() &&
          !db.prepare('SELECT 1 FROM ledger_agent_wait LIMIT 1').get(),
        'session_busy', '会话存在未完成派发或等待，不能清理');
        for (const row of db.prepare("SELECT value FROM records WHERE substr(key,1,8)='session:'").iterate()) {
          const run = JSON.parse(row.value);
          ensure(!['running', 'pause_requested', 'cancel_requested'].includes(run.status) &&
            !(run.pendingTools?.length), 'session_busy', '会话存在未停止或待核对执行，不能清理');
        }
        this.store.put(`${PREFIX}${id}`, {...record, archived_at: Date.now()});
        db.exec('COMMIT');
      } catch (error) {
        if (db.isTransaction) db.exec('ROLLBACK');
        throw error;
      } finally { db.close(); }
      clearTimeout(service?.waitTimer);
      entry?.store.close();
      this.conversationApps.delete(id);
      return {id, archived: true};
    }
    if (!resource.length && method === 'GET') return record;
    ensure(resource.length && resource.length <= 4, 'not_found', '会话 API 路径不存在');
    const application = id === DEFAULT.id ? this : this.openConversation(record);
    if (resource.length === 1 && resource[0] === 'config' && method === 'GET') {
      return this.conversationConfig(application, id);
    }
    if (resource.length === 1 && resource[0] === 'permission' && ['GET', 'PATCH'].includes(method)) {
      return application.teamService.conversationPermission(method === 'PATCH' ? body : undefined);
    }
    if (resource.length === 3 && resource[0] === 'dispatches' && resource[2] === 'resolve' &&
      method === 'POST') {
      let dispatchId;
      try { dispatchId = decodeURIComponent(resource[1]); }
      catch { ensure(false, 'not_found', '派发不存在'); }
      return application.teamService.resolveDispatch(dispatchId, body?.action);
    }
    if (resource.length === 3 && resource[0] === 'agents' && resource[2] === 'compact' && method === 'POST') {
      let agent;
      try { agent = decodeURIComponent(resource[1]); }
      catch { ensure(false, 'not_found', 'Agent 不存在'); }
      ensure(body && typeof body === 'object' && !Array.isArray(body) &&
        Object.keys(body).every(key => key === 'instructions'), 'config', '压缩只接受 instructions');
      return application.teamService.compactAgent(agent, body);
    }
    if (resource.length === 3 && resource[0] === 'agents' && resource[2] === 'reception' &&
      ['GET', 'PATCH'].includes(method)) {
      let agent;
      try { agent = decodeURIComponent(resource[1]); }
      catch { ensure(false, 'not_found', 'Agent 不存在'); }
      return application.teamService.agentReception(agent, method === 'PATCH' ? body : undefined);
    }
    if (resource.length === 3 && resource[0] === 'agents' && resource[2] === 'transcript' &&
      method === 'GET') {
      let agent;
      try { agent = decodeURIComponent(resource[1]); }
      catch { ensure(false, 'not_found', 'Agent 不存在'); }
      return application.teamService.transcript(agent);
    }
    if (resource.length === 3 && resource[0] === 'agents' && resource[2] === 'context' &&
      method === 'GET') {
      let agent;
      try { agent = decodeURIComponent(resource[1]); }
      catch { ensure(false, 'not_found', 'Agent 不存在'); }
      return application.teamService.previewContext(agent);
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
    if (method !== 'GET' && resource[0] !== 'stop') {
      ensure(application.teamService.conversationPermission().valid, 'invalid_config',
        '会话权限未明确配置，禁止业务操作；请先修复权限或删除会话');
    }
    const result = await application.routeV2(method, resource, body, query);
    if (resource.length === 1 && resource[0] === 'state' && result) {
      result.permission = application.teamService.conversationPermission();
      result.concurrency = application.teamService.dispatchConcurrency();
      result.context_usage = await application.teamService.contextUsage();
    }
    ensure(result !== undefined, 'not_found', '会话中没有此记录');
    return result;
  }

  closeConversations() {
    clearTimeout(this.teamService.waitTimer);
    for (const {store, application} of this.conversationApps.values()) {
      clearTimeout(application.teamService.waitTimer);
      store.close();
    }
    this.conversationApps.clear();
  }

  recoverTeamDispatch() {
    this.teamService.recoverDispatch();
    for (const record of this.store.list(PREFIX)) {
      if (record.archived_at) continue;
      try {
        this.openConversation(record).teamService.recoverDispatch();
      } catch (error) {
        // 一个会话库损坏不能中断其余会话的恢复，也不能让服务在监听后崩掉。
        console.error(JSON.stringify({scope: 'recover', session: record.id,
          error: error?.code || error?.name, message: String(error?.message ?? error).slice(0, 300)}));
      }
    }
  }

  async waitForTeamWork() {
    await Promise.all([this.teamService.work, ...Array.from(this.conversationApps.values(),
      ({application}) => application.teamService.work)]);
  }
}
