import {ensure} from './config.mjs';

/** 统一请求格式：不按供应商/模型白名单限制选择，由上游自行适配。 */
const REASONING_OPTIONS = ['default', 'off', 'low', 'medium', 'high', 'max'];

export function validateReasoning(effort) {
  ensure(REASONING_OPTIONS.includes(effort),
    'invalid_config', '思考强度必须是 default/off/low/medium/high/max 之一');
  return effort;
}

export function reasoningRequest(settings) {
  const effort = validateReasoning(settings.reasoning_effort ?? 'default');
  if (effort === 'default') return {};
  // 与 Pi openai-completions 的统一格式一致：off 关闭思考；其余档位启用并传 effort。
  if (effort === 'off') return {thinking: {type: 'disabled'}};
  return {thinking: {type: 'enabled'}, reasoning_effort: effort};
}
