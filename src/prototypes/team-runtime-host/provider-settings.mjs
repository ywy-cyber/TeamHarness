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
  const withReasoning = settings => role && typeof role.reasoning_effort === 'string'
    ? {...settings, reasoning_effort: role.reasoning_effort} : settings;
  const {profiles, active} = loadProfiles(filename);
  const inLibrary = Array.isArray(libraryIds) && libraryIds.includes(agent);
  // 有效成员唯一来源：Agent 库（与 Node 现役的 library-only 约束一致）。
  ensure(inLibrary, 'unknown_member', `成员 ${agent} 不在 Agent 库中`);
  // 库记录里的 profile 优先，其次用 active 作结构基座。
  const roleProfile = role && typeof role.profile === 'string' && Object.hasOwn(profiles, role.profile)
    ? role.profile : undefined;
  const fallback = activeProfile && Object.hasOwn(profiles, activeProfile) ? activeProfile : active;
  const profile = roleProfile ?? fallback;
  ensure(profile && Object.hasOwn(profiles, profile), 'provider_config', '成员未配置模型');
  const base = profiles[profile];
  ensure(base.network === true, 'network_denied', '基座模型未启用网络');
  if (!role) return withReasoning(withHarness(base));
  // 新格式记录自带 model；旧记录仍按 profile 从配置解析。
  const settings = role.model && typeof role.model === 'object' && !Array.isArray(role.model)
    ? role.model : (Object.hasOwn(profiles, role.profile) ? profiles[role.profile] : undefined);
  ensure(settings, 'provider_config', '角色引用的模型不可用');
  ensure(settings.network === true, 'network_denied', '角色模型未启用网络');
  return withReasoning(withHarness(config({...base, model: settings.name ?? settings.model ?? base.model,
    api: settings.api, provider_id: settings.provider_id, base_url: settings.base_url,
    credential_ref: settings.credential_ref, network: settings.network})));
}
