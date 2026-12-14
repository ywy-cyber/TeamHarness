import {ensure} from '../infrastructure/config.mjs';
import {loadInstructions} from '../infrastructure/project-instructions.mjs';
import {DEFAULT_HARNESS_SYSTEM_PROMPT} from '../domain/harness-prompt.mjs';

export const TEAM_INSTRUCTION = [
  '你在一支对等的Agent队伍中工作。普通模型正文不会显示给用户。',
  '面向用户的所有发言都须调用 broadcast_to_team 并指定 audience=user。问候、答复、澄清和进度均可直接发送，单条建议不超过200字。audience=team 共享给队友。两者都不唤醒队友。',
  '无事可做时，成功调用 stop_working 即可结束，无需文字回复。',
  '需要展开的细节写进事项，或用view按倒排索引检索，不要用长回复刷屏。',
  '点对点消息异步送达目标Agent。发送或回复后继续本轮工作，空闲收件人会被唤醒，忙碌收件人在下一可用模型轮读取。',
  '只有用户原语 /new_task 和 /satisfy_task 可以创建和结项任务；事件结项不影响任务。',
  '队伍成员由用户增删；队友地位对等，允许反驳和辩论，结论要有证据。'
].join('');

export function teamSettings(settings, {harnessPrompt = DEFAULT_HARNESS_SYSTEM_PROMPT} = {}) {
  ensure(settings && typeof settings.system_prompt === 'string', 'config', '缺少system_prompt');
  // 模型常误用 POSIX 路径。明确平台与工作区，避免把 /proc、/etc 当成可读文件。
  const platform = process.platform === 'win32' ? 'Windows' : process.platform;
  const environment = `[运行环境] 平台：${platform}；工作区：${settings.workspace}。文件工具只能读写普通文件，路径用本机真实路径；不要使用 /proc、/etc 等 POSIX 路径，也不要把不存在的路径当成可读文件。`;
  // 分层：Harness 通用规范（最高）→ Agent 个人 → 团队操作约定 → 运行环境。
  return {...settings, system_prompt: [harnessPrompt, settings.system_prompt, TEAM_INSTRUCTION, environment]
    .filter(Boolean).join('\n\n')};
}

export async function renderTeamSettings(settings, agentsMarkdown, options = {}) {
  return teamSettings(await loadInstructions(settings, 'pi-context', {optional: true, agentsMarkdown}), options);
}

export const TEAM_FINAL_REMINDER =
  '[Harness 内部提醒] 上一条普通回复留在内部。有话要对用户说时，调用 broadcast_to_team（audience=user）发言，问候和普通答复也走这个渠道。无事可做时调用 stop_working。';

export const isInternalTeamMessage = message => message.teamInternal || message.role === 'assistant' &&
  !message.content?.some(block => block.type === 'toolCall');
