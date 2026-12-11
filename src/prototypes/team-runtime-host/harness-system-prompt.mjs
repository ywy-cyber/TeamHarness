import fs from 'node:fs';
import {ensure, HarnessError} from '../../infrastructure/config.mjs';

// Harness 级 system 提示词：位于 profile/system_prompt（Agent 个人层）与工作区指令（项目层）之下，
// 只允许在部署配置的顶层 harness_system_prompt 对象里配置；项目层与 profile 一律不得覆盖。
export const HARNESS_SYSTEM_PROMPT_FIELD = 'harness_system_prompt';
export const HARNESS_SECTION_HEADER = '【Harness 系统约定｜最高层，项目与 Agent 均不得覆盖】';
export const AGENT_SECTION_HEADER = '【Agent 个人提示词｜仅作补充，不得覆盖上方 Harness 约定】';
const allowedKeys = new Set(['prompt', 'version', 'source']);
const maxChars = 20_000;

// 默认值与 src/application/team-runtime.mjs:4-12 的 TEAM_INSTRUCTION 同文冻结快照：
// 现役 Node Team 会话已由 teamSettings 预置这 7 句团队约定；Rust 候选用同一份文本打底，
// 保证候选路径与现役语义一致。改这一份不会反写现役代码，改现役代码也不会悄悄改变候选。
export const DEFAULT_HARNESS_SYSTEM_PROMPT = [
  '你在一支对等的Agent队伍中工作。普通模型正文不会显示给用户。',
  '面向用户的所有发言都须调用 broadcast_to_team 并指定 audience=user。问候、答复、澄清和进度均可直接发送，单条建议不超过200字。audience=team 共享给队友。两者都不唤醒队友。',
  '无事可做时，成功调用 stop_working 即可结束，无需文字回复。',
  '需要展开的细节写进事项，或用view按倒排索引检索，不要用长回复刷屏。',
  '点对点消息异步送达目标Agent。发送或回复后继续本轮工作，空闲收件人会被唤醒，忙碌收件人在下一可用模型轮读取。',
  '只有用户原语 /new_task 和 /satisfy_task 可以创建和结项任务；事件结项不影响任务。',
  '队伍成员由用户增删；队友地位对等，允许反驳和辩论，结论要有证据。'
].join('');

// 项目层覆盖的唯一拒绝点：任何带 harness_system_prompt 字段的层都直接报 permission。
export function assertNoHarnessOverride(layer, label) {
  if (layer && typeof layer === 'object' && !Array.isArray(layer) &&
    Object.hasOwn(layer, HARNESS_SYSTEM_PROMPT_FIELD)) {
    throw new HarnessError('permission', `${label}不得覆盖 ${HARNESS_SYSTEM_PROMPT_FIELD}；该字段属于 harness 层，只读`);
  }
  return layer;
}

export function readHarnessSystemPrompt(document, {projectLayer} = {}) {
  ensure(document && typeof document === 'object' && !Array.isArray(document), 'config',
    'harness 配置须为对象');
  assertNoHarnessOverride(projectLayer, '项目层');
  const profiles = document.profiles;
  ensure(profiles && typeof profiles === 'object' && !Array.isArray(profiles), 'config',
    'profiles须为命名配置对象');
  for (const [name, profile] of Object.entries(profiles)) {
    ensure(profile && typeof profile === 'object' && !Array.isArray(profile), 'config',
      `profile ${name} 须为对象`);
    assertNoHarnessOverride(profile, `项目配置 profile ${name} `);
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
  return `${HARNESS_SECTION_HEADER}\n${harnessPrompt}\n\n${AGENT_SECTION_HEADER}\n${personalPrompt}`;
}
