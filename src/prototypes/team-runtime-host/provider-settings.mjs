import path from 'node:path';
import {config, ensure, loadProfiles} from '../../infrastructure/config.mjs';
import {composeSystemPrompt, loadHarnessSystemPrompt} from './harness-system-prompt.mjs';

export const providerConfigEnv = 'TEAMHARNESS_CANDIDATE_PROVIDER_CONFIG';
const LEGACY_PRESETS = ['A', 'B', 'C'];

export function candidateProvider(filename, {agent, saved, activeProfile, role, libraryIds}) {
  ensure(path.isAbsolute(filename), 'provider_config', '候选模型配置须为绝对路径');
  // 先读 harness 层：项目层/profile 里出现 harness_system_prompt 时在这里以 permission 显式拒绝。
  const harness = loadHarnessSystemPrompt(filename);
  const withHarness = settings =>
    ({...settings, system_prompt: composeSystemPrompt(harness.prompt, settings.system_prompt)});
  const {profiles, active, presets} = loadProfiles(filename);
  const legacy = Object.keys(presets).length === 0;
  const inPreset = Object.hasOwn(presets, agent) || (legacy && LEGACY_PRESETS.includes(agent));
  const inLibrary = Array.isArray(libraryIds) && libraryIds.includes(agent);
  // 有效成员三选一：配置预设、Agent 库 id、本会话历史绑定（role 解析成功即视为绑定存在）。
  ensure(inPreset || inLibrary || Boolean(role), 'unknown_member',
    `成员 ${agent} 不在 Agent 配置或 Agent 库中`);
  // 预设优先；库内 Agent 用其记录里的 profile，没有就用默认 active profile 作为结构基座。
  // 注意：这里不再对“查不到预设”的无效成员回退 active——那是让失效成员照旧跑的旧兜底。
  const preset = Object.hasOwn(presets, agent) ? presets[agent] : undefined;
  const roleProfile = role && typeof role.profile === 'string' && Object.hasOwn(profiles, role.profile)
    ? role.profile : undefined;
  const fallback = activeProfile && Object.hasOwn(profiles, activeProfile) ? activeProfile : active;
  const profile = preset ?? roleProfile ?? fallback;
  ensure(profile && Object.hasOwn(profiles, profile), 'provider_config', '成员未配置模型');
  const base = profiles[profile];
  ensure(base.network === true, 'network_denied', '基座模型未启用网络');
  if (!role) return withHarness(base);
  // 新格式记录自带 model；旧记录仍按 profile 从配置解析。
  const settings = role.model && typeof role.model === 'object' && !Array.isArray(role.model)
    ? role.model : (Object.hasOwn(profiles, role.profile) ? profiles[role.profile] : undefined);
  ensure(settings, 'provider_config', '角色引用的模型不可用');
  ensure(settings.network === true, 'network_denied', '角色模型未启用网络');
  return withHarness(config({...base, model: settings.name ?? settings.model ?? base.model,
    api: settings.api, provider_id: settings.provider_id, base_url: settings.base_url,
    credential_ref: settings.credential_ref, network: settings.network}));;
}
