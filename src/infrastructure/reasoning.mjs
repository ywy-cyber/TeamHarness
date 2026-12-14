import {ensure} from './config.mjs';

/** 统一请求格式：不按供应商/模型白名单限制选择，由上游自行适配。 */
export const REASONING_LEVELS = Object.freeze(['off', 'low', 'medium', 'high', 'max']);
export const REASONING_OPTIONS = Object.freeze(['default', ...REASONING_LEVELS]);

export function reasoningOptions() {
  return [...REASONING_OPTIONS];
}

export function validateReasoning(settings, effort) {
  ensure(typeof effort === 'string' && REASONING_OPTIONS.includes(effort),
    'invalid_config', '思考强度必须是 default/off/low/medium/high/max 之一');
  return effort;
}

export function reasoningRequest(settings) {
  const effort = settings.reasoning_effort ?? 'default';
  validateReasoning(settings, effort);
  if (effort === 'default') return {};
  // 与 Pi openai-completions 的统一格式一致：off 关闭思考；其余档位启用并传 effort。
  if (effort === 'off') return {thinking: {type: 'disabled'}};
  return {thinking: {type: 'enabled'}, reasoning_effort: effort};
}
