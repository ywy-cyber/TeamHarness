// 团队原语不属于可选权限。新增文件工具必须在这里显式登记才允许授予。
export const CORE_TOOLS = Object.freeze([
  'update_workspace_prompt',
  'broadcast', 'send_message', 'stop_working', 'trace', 'ask_for_confirmation',
]);
export const OPTIONAL_TOOLS = Object.freeze(['read', 'write', 'edit', 'bash']);

export function optionalTools(names, selection) {
  if (!Array.isArray(names) || (selection !== undefined && !Array.isArray(selection))) return [];
  return [...new Set(names)].filter(name => OPTIONAL_TOOLS.includes(name) &&
    (selection === undefined || selection.includes(name)));
}
