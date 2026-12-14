import {ensure} from './config.mjs';

export const PERMISSION_MODES = ['read-only', 'workspace-write', 'full-access'];
export const MUTATION_TOOLS = new Set(['write', 'edit', 'exec', 'bash']);

export function permissionCapabilities() {
  return [
    {mode: 'read-only', available: true, reason: '读取授权范围内文件，禁止文件写入和命令执行'},
    {mode: 'workspace-write', available: true,
      reason: '仅按路径限制在工作区内读写，越界拒绝；不是安全沙箱，不防同用户敌意进程的硬链接或并发替换'},
    {mode: 'full-access', available: true,
      reason: '明确允许已授权文件工具越出工作区；不新增工具，不开放未实现的命令执行'}
  ];
}

export function requirePermissionMode(mode) {
  ensure(PERMISSION_MODES.includes(mode), 'invalid_config', '会话权限必须明确选择三档之一');
  ensure(permissionCapabilities().find(item => item.mode === mode)?.available,
    'permission', '当前平台尚未实现该权限档位');
  return mode;
}

/** 权限只收紧已授权工具，不注册或授予新工具。 */
export function permissionTools(tools, mode) {
  requirePermissionMode(mode);
  return mode === 'read-only' ? tools.filter(name => !MUTATION_TOOLS.has(name)) : tools;
}
