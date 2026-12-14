// 团队原语不属于可选权限。新增文件工具必须在这里显式登记才允许授予。
const required = {
  broadcast_to_team: '向团队广播消息，或向用户汇报进展。',
  send_message_to_team_member: '向指定团队成员发送消息。',
  reply_message: '回复发给自己的点对点消息，正文不进入群聊。',
  handoff: '把控制权交还用户并说明原因，不用于普通进度汇报。',
  stop_working: '结束本轮工作并说明原因。',
  team_task: '读取或更新任务，只有用户可创建和结项。',
  team_event: '创建、读取或更新事项与计划。',
  satisfy_item: '申请事项结项，指定另一名 Agent 核查。',
  review_item: '审查事项并给出结论。',
  view: '检索团队记录与会话信息。',
};
const optional = {
  read: '读取允许访问的文件。',
  write: '创建或覆盖文件。',
  edit: '精确修改文件内容。',
  exec: '执行命令；受平台与调用时策略约束。',
};
export const CORE_TOOLS = Object.freeze(Object.keys(required));
export const OPTIONAL_TOOLS = Object.freeze(Object.keys(optional));
export const TOOL_CATALOG = Object.freeze(Object.entries({...required, ...optional})
  .map(([name, description]) => Object.freeze({name, description, required: Object.hasOwn(required, name)})));

export function optionalTools(names, selection) {
  if (!Array.isArray(names) || (selection !== undefined && !Array.isArray(selection))) return [];
  return [...new Set(names)].filter(name => typeof name === 'string' && Object.hasOwn(optional, name) &&
    (selection === undefined || selection.includes(name)));
}
