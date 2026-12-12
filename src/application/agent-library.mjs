// L3 应用层对 L2 的薄引用：Agent 库的实现已下沉到 src/domain/agent-registry.mjs。
// 保留本文件只为兼容既有 import；新代码请直接依赖 domain/agent-registry.mjs。
export {AgentRegistry as AgentLibrary, AgentRegistry, AGENT_ID} from '../domain/agent-registry.mjs';
