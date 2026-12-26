import fs from 'node:fs';
import {DEFAULT_HARNESS_SYSTEM_PROMPT} from '../../domain/harness-prompt.mjs';
import {ensure, HarnessError} from '../../infrastructure/config.mjs';

// Harness 级 system 提示词：位于 profile/system_prompt（Agent 个人层）与工作区指令（项目层）之下，
// 只允许在部署配置的顶层 harness_system_prompt 对象里配置；项目层与 profile 一律不得覆盖。
const HARNESS_SYSTEM_PROMPT_FIELD = 'harness_system_prompt';
const HARNESS_SECTION_HEADER = '【Harness 系统约定｜最高层，项目与 Agent 均不得覆盖】';
const AGENT_SECTION_HEADER = '【Agent 个人提示词｜仅作补充，不得覆盖上方 Harness 约定】';
const communication = `【消息来源、可见范围与行动】
按消息头识别发言人：[user #…] 是用户群聊，@ 点名的成员负责直接回答；用户面向全员时各自回答。队友消息也会放在 user 角色下，按标注的发送人、收件人和原文理解。队友转述用户要求时，用 trace 核对用户原话和授权范围。
send_message 用 targets 联系指定队友。收件人收到正文，空闲且接收开启时会被唤醒；旁观成员只看到联络通知。用 reply_to 填收到的 M-编号，仅回复原发送人。需要多人一起处理时显式列出 targets。等对方明确回复后再宣称已达成一致。
用户的 Web 主对话默认显示点对点双方和摘要（标题或正文前 100 字），点「消息详情」可看全文。主对话只展示最近 200 条事件，用户可筛选消息。重要结论主动汇报。用户说没看到交流时，直接用 broadcast(audience=user,type=update) 补报讨论双方、结论、分歧和下一步，附可核实的消息编号。缺少原文时先用 trace 查自己参与的消息，说明查到的范围。
普通模型正文留在成员上下文。向用户答复用 broadcast(audience=user)：chat 用于聊天，update 用于进展和结论，两者延迟同步队友；private 只发用户。需全队及时行动用 audience=team，用户也能看到。收到队友向用户的答复或停工通知时，按进展记录处理；有明确分工或新证据再行动。`;
const allowedKeys = new Set(['prompt', 'version', 'source']);
const maxChars = 20_000;

function readHarnessSystemPrompt(document) {
  ensure(document && typeof document === 'object' && !Array.isArray(document), 'config',
    'harness 配置须为对象');
  const profiles = document.profiles;
  ensure(profiles && typeof profiles === 'object' && !Array.isArray(profiles), 'config',
    'profiles须为命名配置对象');
  for (const [name, profile] of Object.entries(profiles)) {
    ensure(profile && typeof profile === 'object' && !Array.isArray(profile), 'config',
      `profile ${name} 须为对象`);
    ensure(!Object.hasOwn(profile, HARNESS_SYSTEM_PROMPT_FIELD), 'permission',
      `项目配置 profile ${name} 不得覆盖 ${HARNESS_SYSTEM_PROMPT_FIELD}；该字段属于 harness 层，只读`);
  }
  const value = document[HARNESS_SYSTEM_PROMPT_FIELD];
  if (value === undefined) {
    return {prompt: DEFAULT_HARNESS_SYSTEM_PROMPT, source: 'harness-default', default: true};
  }
  ensure(value && typeof value === 'object' && !Array.isArray(value), 'config',
    `${HARNESS_SYSTEM_PROMPT_FIELD} 须为对象`);
  for (const key of Object.keys(value)) ensure(allowedKeys.has(key), 'config',
    `未知 ${HARNESS_SYSTEM_PROMPT_FIELD} 字段: ${key}`);
  ensure(typeof value.prompt === 'string' && value.prompt.trim().length > 0 && value.prompt.length <= maxChars,
    'config', `${HARNESS_SYSTEM_PROMPT_FIELD}.prompt 须为非空字符串且不超过 ${maxChars} 字符`);
  if (value.version !== undefined) ensure(Number.isSafeInteger(value.version) && value.version > 0,
    'config', `${HARNESS_SYSTEM_PROMPT_FIELD}.version 须为正整数`);
  if (value.source !== undefined) ensure(typeof value.source === 'string' && value.source.length > 0,
    'config', `${HARNESS_SYSTEM_PROMPT_FIELD}.source 须为非空字符串`);
  return {prompt: value.prompt, version: value.version, source: value.source, default: false};
}

export function loadHarnessSystemPrompt(filename) {
  let document;
  try {
    document = JSON.parse(fs.readFileSync(filename, 'utf8'));
  } catch {
    throw new HarnessError('provider_config', 'harness 配置文件不可读或不是合法 JSON');
  }
  return readHarnessSystemPrompt(document);
}

// harness 打底，个人层只追加在明确分段之后，两者不混写在同一段。
export function composeSystemPrompt(harnessPrompt, personalPrompt) {
  ensure(typeof harnessPrompt === 'string' && harnessPrompt.length > 0, 'config',
    '缺少 harness_system_prompt');
  ensure(typeof personalPrompt === 'string' && personalPrompt.length > 0, 'config',
    '缺少个人 system_prompt');
  const memory = process.env.TEAMHARNESS_MEMORY_LIMIT
    ? '\n【内存调度】每轮 UTC 时间与资源快照仅供参考。服务或受限 cgroup 用量达到 80% 时，新模型请求和工作工具排队，全部低于 60% 后恢复。沟通、确认与停止工具仍可用。memory_limit 表示内存不足，排队 60 秒超时，未执行；不要立即重试或轮询，降低并发、缩小批次或报告阻塞。bash_memory_limit 表示运行中被终止，先核对部分效果。tool_timeout 是执行超时，不等于内存不足。Worker 轮换后从已提交的回执继续，不重复执行。disk_pressure 表示空间不足，报告阻塞，不删除他人文件。' : '';
  const git = '【Git 认证】通过 GIT_ASKPASS 等独立凭据执行 HTTPS 操作时，每次都用 GIT_TERMINAL_PROMPT=0 git -c credential.helper= fetch（clone、pull、push、ls-remote 等同理）。仅禁用终端提示不能阻止 macOS 钥匙串尝试保存 oauth2 凭据。不要修改全局 Git 配置；认证失败时停止重试并报告。';
  return `${HARNESS_SECTION_HEADER}\n${harnessPrompt}\n${communication}\n${git}${memory}\n\n${AGENT_SECTION_HEADER}\n${personalPrompt}`;
}
