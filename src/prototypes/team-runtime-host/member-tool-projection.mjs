import {chatTools} from './chat-tools.mjs';

const nonGrantable = new Set(['edit', 'exec', 'write']);

// 工具上限由 Rust 宿主按档位算出（policyTools）；这里只做注册表交集与展示投影。
export function memberToolProjection({actor, settings, memberSettings, policyTools, workspaceRead = false}) {
  if (!Array.isArray(settings?.tools) || settings.tools.some(name => typeof name !== 'string') ||
    !Array.isArray(policyTools) || policyTools.some(name => typeof name !== 'string')) {
    throw new TypeError('Invalid trusted member tool state');
  }
  const configured = [...new Set(settings.tools)].filter(name => name !== 'bash');
  const policy = configured.filter(name => policyTools.includes(name));
  const registered = (tools, override, grants) => new Set(chatTools({actor, settings: {...settings, tools},
    grantedTools: grants, memberSettings: override, workspaceRead}).map(tool => tool.name));
  const fixed = registered([], undefined, []);
  const defaults = registered(configured, undefined, policy);
  const granted = registered(configured, memberSettings, policy);
  const optional = names => policy.filter(name => !fixed.has(name) && names.has(name));
  return {
    tools: optional(granted),
    available_tools: optional(defaults).filter(name => !nonGrantable.has(name)),
    core_tools: [...fixed],
    defaults: {tools: optional(defaults)},
    unsupported_tools: policy.filter(name => !defaults.has(name)),
    restricted_tools: configured.filter(name => !policy.includes(name)),
  };
}
