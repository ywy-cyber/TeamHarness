// L2 领域：会话成员资格。唯一实现——成员必须存在于 Agent 库（AgentRegistry）。
// 任何层判断「某人能不能在会话里」都必须调用这里，不许各自 contains/ids 再写一遍。
import {ensure} from '../infrastructure/config.mjs';

export function validMember(registry, id) {
  return Boolean(registry?.contains(id));
}

/** 断言该 id 是合法成员；不合法时给出可定位的错误。 */
export function assertMember(registry, id) {
  ensure(validMember(registry, id), 'agent', `Agents 管理里没有该 Agent: ${id}`);
  return id;
}

/** 解析并断言：大小写不敏感的规范名 + 库内存在。 */
export function resolveMember(registry, requested) {
  ensure(registry, 'agent', '当前没有 Agent 库，不能解析成员');
  return assertMember(registry, registry.resolve(requested));
}

export function memberIds(registry) {
  return registry?.ids() ?? [];
}

/** 成员加入：先整体校验，再在一个事务里写版本绑定与 roster。 */
export function addMembers({registry, ledger, store}, ids) {
  const names = ids.map(id => resolveMember(registry, id));
  return store.transaction(() => names.map(name => {
    const version = registry.latest(name);
    const current = store.get(`agent-role:${name}`) ?? {};
    store.put(`agent-role:${name}`, {
      agent_ref: current.agent_ref ?? {id: name, version: version.version},
      workspace_prompt: current.workspace_prompt ?? null,
    });
    return ledger.addAgent(name).agent;
  }));
}

/** 对账：清掉不在库里的历史成员（写流、清等待、清派发）。 */
export function pruneMembers({registry, ledger, dispatches}, application) {
  const known = new Set(memberIds(registry));
  const illegal = application.participants.filter(agent => !known.has(agent));
  if (!illegal.length) return [];
  ledger.deactivateAgents(illegal, '不在 Agent 库');
  for (const agent of illegal) {
    ledger.clearAgentWait(agent);
    ledger.putAgentState(agent, {state: 'idle'});
    dispatches?.discardAgent(agent);
  }
  return illegal;
}
