import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import policy from '../domain/compaction-policy.json' with {type: 'json'};

export class HarnessError extends Error {
  constructor(code, message, options) {
    super(message, options);
    this.code = code;
  }
}

export function ensure(condition, code, message) {
  if (!condition) throw new HarnessError(code, message);
}

export const DEFAULT_PROVIDER_API = 'openai-responses';
export const DEFAULT_CONTEXT_WINDOW = 1_048_576;
export const DEFAULT_MAX_OUTPUT = 131_072;
export const isProviderApi = api => api === DEFAULT_PROVIDER_API || api === 'openai-chat-completions';
export const isPermissionMode = mode => ['read-only', 'workspace-write', 'full-access'].includes(mode);

const fields = new Set(['provider_id', 'base_url', 'api', 'model', 'credential_ref', 'system_prompt',
  'context_window', 'workspace', 'timeout_ms', 'max_output', 'length_retry_max_output', 'max_turns', 'max_context_chars',
  'retries', 'network', 'tools', 'compaction', 'reasoning_effort', 'permission_mode']);
const projectFields = new Set(['system_prompt', 'timeout_ms', 'max_output', 'max_turns', 'max_context_chars']);
const envReference = /^env:[A-Z_][A-Z0-9_]*$/;
const baizhiReference = 'auth_tokens:baizhi_api_key';
const baizhiEndpoint = 'https://ai-api-gateway.app.baizhi.cloud/api/openai';
const knownSecrets = new Set();

/** 解析出的真实密钥登记进脱敏表，保证任何出口都能按值精确替换。 */
function registerSecret(value) {
  if (typeof value === 'string' && value.trim().length >= 8) knownSecrets.add(value.trim());
}

function isBaizhiCredential(settings) {
  return settings.credential_ref === baizhiReference && settings.provider_id === 'baizhi' &&
    settings.base_url.replace(/\/$/, '') === baizhiEndpoint;
}

export function resolveCredential(settings) {
  if (envReference.test(settings.credential_ref)) {
    const value = process.env[settings.credential_ref.slice(4)]?.trim() || null;
    if (value) registerSecret(value);
    return value;
  }
  if (!isBaizhiCredential(settings)) return null;
  try {
    const filename = path.join(os.homedir(), 'Documents', 'Fuhua', 'auth_tokens.json');
    const key = JSON.parse(fs.readFileSync(filename, 'utf8')).baizhi_api_key;
    const value = typeof key === 'string' ? key.trim() || null : null;
    if (value) registerSecret(value);
    return value;
  } catch {
    return null;
  }
}

export function runStatus(settings, transport) {
  if (!settings) return 'offline';
  if (transport) return 'ready';
  if (!settings.network) return 'offline';
  return resolveCredential(settings) ? 'ready' : 'missing_credential';
}

export function config(input, project = {}, explicit = {}) {
  for (const layer of [input, project, explicit]) {
    ensure(layer && typeof layer === 'object' && !Array.isArray(layer), 'config', '配置须为对象');
    for (const field of Object.keys(layer)) ensure(fields.has(field), 'config', `未知配置字段: ${field}`);
  }
  for (const field of Object.keys(project)) ensure(projectFields.has(field), 'permission', `项目覆盖禁止修改 ${field}`);
  const result = {...input, ...project, ...explicit};
  // Legacy input is tolerated, but it must not affect execution or live config snapshots.
  delete result.max_turns;
  if (result.permission_mode !== undefined) ensure(isPermissionMode(result.permission_mode),
    'invalid_config', '未知会话权限档位，禁止执行');
  if (result.reasoning_effort !== undefined) ensure(['default', 'off', 'low', 'medium', 'high', 'max'].includes(result.reasoning_effort),
    'config', '思考程度必须是已声明档位');
  for (const field of ['provider_id', 'base_url', 'model', 'credential_ref', 'system_prompt', 'workspace']) {
    ensure(typeof result[field] === 'string' && result[field].length > 0, 'config', `缺少字符串 ${field}`);
  }
  if (result.api === undefined) result.api = DEFAULT_PROVIDER_API;
  ensure(isProviderApi(result.api),
    'protocol', '供应商协议须为 openai-responses 或 openai-chat-completions');
  let endpoint;
  try { endpoint = new URL(result.base_url); } catch { throw new HarnessError('config', '非法 base_url'); }
  ensure(endpoint.protocol === 'https:' && !endpoint.username && !endpoint.password && !endpoint.search && !endpoint.hash,
    'config', 'base_url 必须是无凭据/查询参数的 HTTPS URL');
  ensure(envReference.test(result.credential_ref) || isBaizhiCredential(result), 'credential',
    '凭据须引用 env:变量名，或使用百智云官方端点专用的 auth_tokens 引用');
  const compactionInput = result.compaction === undefined ? {} : result.compaction;
  ensure(compactionInput && typeof compactionInput === 'object' && !Array.isArray(compactionInput) &&
    Object.keys(compactionInput).every(key => ['enabled', 'contextWindow', 'reserveTokens', 'keepRecentTokens', 'triggerTokens', 'safetyFactor'].includes(key)),
  'config', 'compaction 须为明确的压缩配置对象');
  ensure(compactionInput.enabled === undefined || typeof compactionInput.enabled === 'boolean',
    'config', 'compaction.enabled 须为布尔值');
  if (result.context_window === undefined) {
    result.context_window = compactionInput.contextWindow === undefined ? DEFAULT_CONTEXT_WINDOW : compactionInput.contextWindow;
  }
  for (const [field, fallback, ceiling] of [['timeout_ms', 30000, 300000], ['max_output', DEFAULT_MAX_OUTPUT, 262144],
    ['max_context_chars', Math.min(result.context_window * 6, 12000000), 12000000]]) {
    if (result[field] === undefined) result[field] = fallback;
    ensure(Number.isInteger(result[field]) && result[field] > 0 && result[field] <= ceiling, 'config', `非法 ${field}`);
  }
  ensure(Number.isInteger(result.context_window) &&
    result.context_window <= 2_000_000 && result.context_window > result.max_output,
    'config', 'context_window 必须大于 max_output 且不超过 2000000');
  ensure(compactionInput.contextWindow === undefined || compactionInput.contextWindow === result.context_window,
    'config', 'compaction.contextWindow 必须与模型上下文窗口一致');
  if (result.length_retry_max_output !== undefined) {
    ensure(Number.isInteger(result.length_retry_max_output) && result.length_retry_max_output > 0 &&
      result.length_retry_max_output <= 262144, 'config', '非法 length_retry_max_output');
  }
  const {context_window: contextWindow, max_output: output} = result;
  const {reserveTokens, triggerTokens, safetyFactor, keepRecentTokens} = compactionInput;
  if (reserveTokens !== undefined && triggerTokens === undefined) {
    const keep = keepRecentTokens === undefined ? Math.min(20000, contextWindow - reserveTokens - 1) : keepRecentTokens;
    ensure(safetyFactor === undefined && Number.isInteger(reserveTokens) && reserveTokens >= output &&
      Number.isInteger(keep) && keep > 0 && keep + reserveTokens < contextWindow,
    'config', '旧 reserveTokens 须覆盖输出并留出近期历史；使用 safetyFactor 请改用 triggerTokens');
    result.compaction = {enabled: true, contextWindow, reserveTokens, keepRecentTokens: keep};
  } else {
    const ceiling = Math.min(contextWindow - output, Math.floor(contextWindow * policy.windowPercent / 100));
    const trigger = triggerTokens === undefined ? Math.min(policy.target, ceiling) : triggerTokens;
    const factor = safetyFactor === undefined ? policy.safetyFactor : safetyFactor;
    ensure(Number.isInteger(trigger) && trigger > 0 && trigger <= ceiling &&
      (reserveTokens === undefined || reserveTokens === contextWindow - trigger),
    'config', 'triggerTokens 不得超过窗口的 80% 或挤占输出预算，且须与 reserveTokens 一致');
    ensure(Number.isFinite(factor) && factor >= 1 && factor <= 2, 'config', 'safetyFactor 须在 1–2 之间');
    const gap = Math.min(policy.minimumGap, Math.floor(ceiling / 2));
    const keep = keepRecentTokens === undefined ? Math.min(20000, trigger - gap, Math.max(1, Math.floor(trigger / (2 * factor)))) : keepRecentTokens;
    ensure(Number.isInteger(keep) && keep > 0 && keep + gap <= trigger && keep * factor < trigger,
      'config', 'triggerTokens 与 keepRecentTokens 之间须留出压缩空间');
    result.compaction = {enabled: true, contextWindow, triggerTokens: trigger, safetyFactor: factor,
      reserveTokens: contextWindow - trigger, keepRecentTokens: keep};
  }
  result.retries ??= 5;
  ensure(Number.isInteger(result.retries) && result.retries >= 0 && result.retries <= 5, 'config', 'retries 须为 0–5 的整数');
  result.network ??= false;
  ensure(typeof result.network === 'boolean', 'config', 'network 须为布尔值');
  result.tools ??= [];
  ensure(Array.isArray(result.tools) && result.tools.every(tool => typeof tool === 'string') &&
    new Set(result.tools).size === result.tools.length, 'config', 'tools 须为唯一名称列表');
  result.workspace = fs.realpathSync(path.resolve(result.workspace));
  ensure(fs.statSync(result.workspace).isDirectory(), 'workspace', 'workspace 必须是已有目录');
  if (input.workspace) {
    const relative = path.relative(fs.realpathSync(input.workspace), result.workspace);
    ensure(!relative.startsWith('..') && !path.isAbsolute(relative), 'permission', '显式覆盖不得扩大 workspace');
  }
  if (input.tools) ensure(result.tools.every(tool => input.tools.includes(tool)), 'permission', '显式覆盖不得扩大工具权限');
  if (input.network === false) ensure(!result.network, 'permission', '覆盖不得放大网络权限');
  ensure(!explicit.credential_ref || explicit.credential_ref === input.credential_ref, 'permission', '覆盖不得改凭据');
  // 端点与模型同样属于权限敏感项：覆盖层只能沿用，不能把凭据发往别的主机或换模型。
  for (const field of ['provider_id', 'base_url', 'model', 'api']) {
    ensure(explicit[field] === undefined || explicit[field] === input[field], 'permission', `覆盖不得改 ${field}`);
  }
  return result;
}

export function resolveProfile(document, name) {
  const model = document.profiles?.[name];
  ensure(model && typeof model.provider === 'string' && Object.hasOwn(document.providers ?? {}, model.provider),
    'config', `模型 ${name} 须引用已有供应商`);
  const {provider, ...settings} = model;
  const connection = document.providers[provider];
  const keys = ['provider_id', 'base_url', 'api', 'credential_ref', 'network'];
  ensure(keys.every(key => !Object.hasOwn(settings, key)), 'config', '连接配置须定义在供应商层');
  return config({...settings, ...Object.fromEntries(keys.map(key => [key, connection[key]]))});
}

export function loadConfig(filename, profile) {
  const document = JSON.parse(fs.readFileSync(filename, 'utf8'));
  const name = profile || document.active;
  ensure(document.profiles && Object.hasOwn(document.profiles, name), 'config', `配置不存在: ${name}`);
  return resolveProfile(document, name);
}

export function loadProfiles(filename) {
  const document = JSON.parse(fs.readFileSync(filename, 'utf8'));
  ensure(document.profiles && typeof document.profiles === 'object' && !Array.isArray(document.profiles),
    'config', 'profiles须为命名配置对象');
  const profiles = Object.fromEntries(Object.entries(document.profiles).map(([name]) => [name, resolveProfile(document, name)]));
  ensure(Object.hasOwn(profiles, document.active), 'config', 'active须引用已有profile');
  const presets = document.agent_presets ?? {};
  ensure(presets && typeof presets === 'object' && !Array.isArray(presets),
    'config', 'agent_presets 须为 Agent 名到 profile 名的映射');
  for (const [agent, profile] of Object.entries(presets)) {
    ensure(/^[A-Za-z0-9_\-\u4e00-\u9fa5]{1,32}$/.test(agent) &&
      !['user', 'harness'].includes(agent.toLowerCase()), 'config', `非法 Agent 预设名: ${agent}`);
    ensure(typeof profile === 'string' && Object.hasOwn(profiles, profile), 'config',
      `Agent ${agent} 须引用已有 profile`);
  }
  return {profiles, active: document.active, presets};
}

export function effectiveConfig(value) {
  return {...value, credential_ref: 'env:[REDACTED]', network: value.network};
}

export function redact(text) {
  let output = String(text);
  // 优先按「已解析过的真实密钥值」精确替换，覆盖非 sk- 形态的密钥。
  for (const secret of knownSecrets) output = output.split(secret).join('[REDACTED]');
  // 形态兜底收紧：要求足够长的密码片段，避免把 disk-space / risk-averse 这类普通词误伤。
  return output
    .replace(/(https?:\/\/)[^\s/?#"'<>|]*@/gi, '$1[REDACTED]@')
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, 'Bearer [REDACTED]')
    .replace(/sk-[A-Za-z0-9_-]{16,}/g, '[REDACTED]');
}

export function redactValue(value) {
  if (typeof value === 'string') return redact(value);
  if (Array.isArray(value)) return value.map(redactValue);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value)
    .map(([key, entry]) => [redact(key), redactValue(entry)]));
  return value;
}

export function redactHistoryEntry(entry) {
  const clean = redactValue(entry);
  const message = entry?.message;
  if (entry?.type !== 'message' || message?.role !== 'assistant' || message.api !== 'openai-responses' ||
      !Array.isArray(message.responsesReasoning)) return clean;
  message.responsesReasoning.forEach((item, index) => {
    const opaque = item?.encrypted_content;
    if (item?.type !== 'reasoning' || typeof opaque !== 'string' || !/^gAAA[A-Za-z0-9_-]+={0,2}$/.test(opaque)) return;
    for (const secret of knownSecrets) if (opaque.includes(secret)) return;
    clean.message.responsesReasoning[index].encrypted_content = opaque;
  });
  return clean;
}
