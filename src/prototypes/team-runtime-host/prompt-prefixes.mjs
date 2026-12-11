// P5 出站前缀：workspace 与 personal 都是 user 消息，顺序固定 workspace → personal。
// 纯函数、无状态：同一组来源在同一个 timestamp 上重复构建得到逐字段相同的结果；
// 调用点（pi-worker）在每个 provider 请求出站前重新构建一次，从不写进 transcript。

export function workspacePromptMessage(workspace, {timestamp = Date.now()} = {}) {
  if (!workspace || typeof workspace.filename !== 'string' || typeof workspace.text !== 'string') return null;
  return {
    role: 'user',
    content: [{type: 'text', text: `[Workspace prompt: ${workspace.filename}]\n${workspace.text}`}],
    timestamp,
  };
}

export function personalPromptMessage(role, {timestamp = Date.now()} = {}) {
  const prompt = role?.personal_prompt ?? role?.prompt;
  if (!role || typeof role.id !== 'string' || typeof prompt !== 'string' || prompt.length === 0) return null;
  return {
    role: 'user',
    content: [{type: 'text', text: `[Personal prompt: Agent ${role.id}@${role.version}]\n${prompt}`}],
    timestamp,
  };
}

export function composePromptPrefixes({workspace, role, timestamp = Date.now()}) {
  return [
    workspacePromptMessage(workspace, {timestamp}),
    personalPromptMessage(role, {timestamp}),
  ].filter(Boolean);
}
