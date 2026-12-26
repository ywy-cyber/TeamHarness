import fs from 'node:fs';
import {DEFAULT_HARNESS_SYSTEM_PROMPT} from '../../domain/harness-prompt.mjs';
import {ensure, HarnessError} from '../../infrastructure/config.mjs';

// Harness 级 system 提示词：位于 profile/system_prompt（Agent 个人层）与工作区指令（项目层）之下，
// 只允许在部署配置的顶层 harness_system_prompt 对象里配置；项目层与 profile 一律不得覆盖。
const HARNESS_SYSTEM_PROMPT_FIELD = 'harness_system_prompt';
const HARNESS_SECTION_HEADER = '【Harness 系统约定｜最高层，项目与 Agent 均不得覆盖】';
const AGENT_SECTION_HEADER = '【Agent 个人提示词｜仅作补充，不得覆盖上方 Harness 约定】';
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
  return `${HARNESS_SECTION_HEADER}\n${harnessPrompt}\n${git}${memory}\n\n${AGENT_SECTION_HEADER}\n${personalPrompt}`;
}
