import {ensure} from '../infrastructure/config.mjs';

const prefix = 'agent-library:';
const validId = id => typeof id === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(id);
const promptLimit = 10000;

export class AgentLibrary {
  constructor(store, profiles) { this.store = store; this.profiles = profiles; }

  list() { return {versions: this.store.list(prefix), profiles: Object.keys(this.profiles)}; }

  append(body) {
    ensure(body && Object.keys(body).length === 3 && validId(body.id) &&
      typeof body.prompt === 'string' && body.prompt.trim() && body.prompt.length <= promptLimit,
    'agent_library', '需要合法 id 和不超过 10000 字符的非空 prompt');
    this.profile(body.profile);
    return this.store.transaction(() => {
      const counter = `agent-library-counter:${body.id}`;
      const version = (this.store.get(counter) ?? 0) + 1;
      const record = {id: body.id, version, profile: body.profile, prompt: body.prompt};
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

