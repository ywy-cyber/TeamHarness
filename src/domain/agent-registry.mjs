// L2 领域：Agent 注册表。Agent 的唯一事实来源是 records 里 agent-library:<id>:<version>。
// 只允许这一处定义「Agent 是什么、哪些 id 合法、最新版本是哪个」。
import {ensure} from '../infrastructure/config.mjs';

import {OPTIONAL_TOOLS} from './team-tool-policy.mjs';

const prefix = 'agent-library:';
// 与 ledger.addAgent、命令 @提及、前端表单同一条规则。
export const AGENT_ID = /^[A-Za-z0-9_\-\u4e00-\u9fa5]{1,32}$/;
const promptLimit = 10000;

const validId = id => typeof id === 'string' && AGENT_ID.test(id);

export class AgentRegistry {
  constructor(store, profiles) { this.store = store; this.profiles = profiles; }

  list() {
    const versions = this.store.list(prefix)
      .sort((left, right) => left.id.localeCompare(right.id) || left.version - right.version);
    return {versions, profiles: Object.keys(this.profiles)};
  }

  /** 库里出现过的全部 Agent id（去重、排序）；会话成员的唯一合法来源。 */
  ids() { return [...new Set(this.store.list(prefix).map(record => record.id))].sort(); }

  contains(id) { return this.store.list(prefix).some(record => record.id === id); }
  has(id) { return this.contains(id); }

  versions(id) {
    return this.store.list(prefix).filter(record => record.id === id)
      .sort((left, right) => right.version - left.version);
  }

  /** 该 Agent 的最新版本记录；不存在时返回 null。 */
  latest(id) {
    return this.versions(id)[0] ?? null;
  }

  /**
   * id 解析：精确优先，其次大小写不敏感的唯一匹配；歧义时报错。
   * 返回规范名，找不到时原样返回（由调用方决定是否拒绝）。
   */
  resolve(requested) {
    const ids = this.ids();
    if (ids.includes(requested)) return requested;
    const matches = ids.filter(id => id.toLowerCase() === String(requested).toLowerCase());
    ensure(matches.length <= 1, 'agent', `Agent 名有歧义: ${requested}（${matches.join('、')}）`);
    return matches[0] ?? requested;
  }

  append(body) {
    ensure(body && Object.keys(body).every(field => ['id', 'profile', 'prompt', 'tools'].includes(field)) &&
      validId(body.id) && typeof body.prompt === 'string' && body.prompt.trim() && body.prompt.length <= promptLimit,
    'agent_library', '需要合法 id、非空 prompt 和可选的 tools');
    this.profile(body.profile);
    // 工具装载与权限分离：Agent 版本可从完整已注册可选工具目录中选择，
    // 供应商 profile 的 tools 只是未指定选择时的继承默认，不再作为授权上限。
    ensure(body.tools === undefined || (Array.isArray(body.tools) && new Set(body.tools).size === body.tools.length &&
      body.tools.every(name => OPTIONAL_TOOLS.includes(name))),
    'agent_library', '默认工具须为已注册可选工具的无重复列表');
    return this.store.transaction(() => {
      const counter = `agent-library-counter:${body.id}`;
      const version = (this.store.get(counter) ?? 0) + 1;
      const record = {id: body.id, version, profile: body.profile, prompt: body.prompt,
        ...(body.tools === undefined ? {} : {tools: [...body.tools]})};
      this.store.put(`${prefix}${body.id}:${version}`, record);
      this.store.put(counter, version);
      return record;
    });
  }

  profile(name) {
    ensure(typeof name === 'string' && Object.hasOwn(this.profiles, name), 'agent_library', '模型 profile 不存在');
    return this.profiles[name];
  }

  get(ref) {
    ensure(ref && Object.keys(ref).length === 2 && validId(ref.id) &&
      Number.isSafeInteger(ref.version) && ref.version > 0, 'agent_library', '需要合法的 Agent 版本引用');
    const record = this.store.get(`${prefix}${ref.id}:${ref.version}`);
    ensure(record, 'not_found', 'Agent 版本不存在');
    return record;
  }
}

/** 兼容旧名（application/agent-library.mjs 保留 re-export）。 */
export {AgentRegistry as AgentLibrary};
