import {ensure} from '../infrastructure/config.mjs';
import {loadProjectInstructions} from '../infrastructure/project-instructions.mjs';
import {DEFAULT_HARNESS_SYSTEM_PROMPT, TEAM_INSTRUCTION} from '../domain/harness-prompt.mjs';

function teamSettings(settings, {harnessPrompt = DEFAULT_HARNESS_SYSTEM_PROMPT} = {}) {
  ensure(settings && typeof settings.system_prompt === 'string', 'config', '缺少system_prompt');
  // 模型常误用 POSIX 路径。明确平台与工作区，避免把 /proc、/etc 当成可读文件。
  const platform = process.platform === 'win32' ? 'Windows' : process.platform;
  const environment = `[运行环境] 平台：${platform}；工作区：${settings.workspace}。文件工具只能读写普通文件，路径用本机真实路径；不要使用 /proc、/etc 等 POSIX 路径，也不要把不存在的路径当成可读文件。`;
  // 分层：Harness 通用规范（最高）→ Agent 个人 → 团队操作约定 → 运行环境。
  return {...settings, system_prompt: [harnessPrompt, settings.system_prompt, TEAM_INSTRUCTION, environment]
    .filter(Boolean).join('\n\n')};
}

export async function renderTeamSettings(settings, agentsMarkdown, options = {}) {
  return teamSettings(await loadProjectInstructions(settings, agentsMarkdown), options);
}
