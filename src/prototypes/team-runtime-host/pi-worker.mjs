import {createInterface} from 'node:readline';
import {piAgentKernel} from '../../application/agent.mjs';
import {createToolGate} from '../team-runtime-tool-gate/index.mjs';
import {isBusyError, openContextReader} from './context.mjs';
import {candidateProvider, providerConfigEnv} from './provider-settings.mjs';
import {chatTools, toolActorView} from './chat-tools.mjs';
import {observeProviderRejection} from './provider-response-observer.mjs';
import {skillTool} from './skill-tool.mjs';
import {composePromptPrefixes} from './prompt-prefixes.mjs';

const fixtureSettings = () => ({
  provider_id: 'fixture', base_url: 'https://example.invalid/v1', api: 'openai-chat-completions',
  model: 'fixture-model', credential_ref: 'env:HARNESS_TEST_MISSING_KEY', system_prompt: 'fixture system',
  workspace: process.cwd(), network: false, tools: [], timeout_ms: 30_000, max_output: 100,
  max_turns: 8, max_context_chars: 60_000, retries: 0,
});
const callReply = (name, args, id = 'call-1') => ({ok: true, json: async () => ({
  choices: [{message: {tool_calls: [{id, type: 'function', function: {name, arguments: JSON.stringify(args)}}]}}]
})});

const [dispatchId, epoch, fixture, operationScope, approvedConfig] = process.argv.slice(2);
const id = Number(dispatchId);
const generation = Number(epoch);
if (!Number.isSafeInteger(id) || id < 1 || !Number.isSafeInteger(generation) || generation < 0 || !fixture) {
  throw new Error('Invalid isolated dispatch envelope');
}

const emit = (event, extra = {}) => process.stdout.write(`${JSON.stringify({event, id, generation, ...extra})}\n`);
const controller = new AbortController();
const commands = createInterface({input: process.stdin});
const release = Promise.withResolvers();
const replies = new Map();
const promptReplies = new Map();
let shutdown;
const abort = reason => {
  if (shutdown) return;
  shutdown = reason;
  controller.abort();
};
const disconnect = () => abort('disconnected');
commands.on('line', line => {
  if (line === 'cancel') abort('cancelled');
  else if (line === 'finish') release.resolve();
  else if (line.startsWith('{')) {
    let frame;
    try { frame = JSON.parse(line); } catch { return; }
    if (frame.event === 'tool_result') replies.get(frame.call_id)?.resolve(frame);
    else if (frame.event === 'prompt_prefix') promptReplies.get(frame.call_id)?.resolve(frame);
  }
});
commands.once('close', disconnect);

const fixtureTools = ['fixture_probe', 'fixture_stop'];
const workspaceRead = process.env.TEAMHARNESS_WORKSPACE_READ === '1';
// 授予工具集由 Rust 宿主按档位算好；worker 只消费，不再解释档位或复制过滤规则。
const grantedTools = (() => {
  try {
    const value = JSON.parse(process.env.TEAMHARNESS_GRANTED_TOOLS ?? '[]');
    if (!Array.isArray(value) || value.some(name => typeof name !== 'string' || !name)) throw new Error();
    return value;
  } catch { throw new Error('tool_permission'); }
})();
let requests = 0;
let reader;
let gate;
let status = 'error';
let reason;
try {
  const operation = operationScope === undefined ? undefined : JSON.parse(operationScope);
  if (operation && !approvedConfig) throw new Error('provider_config');
  reader = openContextReader(fixture, {id, generation, owner: process.ppid, operation});
  const {prompt, cursors: initial, toolScope, replyMode} = reader.readRunContext();
  const {policy} = toolScope;
  if (policy !== undefined && (!policy || !Array.isArray(policy.tools) ||
    new Set(policy.tools).size !== policy.tools.length ||
    (policy.holdProbe !== undefined && typeof policy.holdProbe !== 'boolean'))) {
    throw new Error('tool_permission');
  }
  const allowed = policy?.tools ?? fixtureTools;
  const snapshot = JSON.stringify(toolScope);
  // 三态：true/false 是确定的判定，undefined 表示「暂不可判定」（数据库瞬时忙锁）。
  // 忙锁不是权限拒绝：调用方应等待重试或报 runtime_busy，绝不能落 tool_permission。
  const currentUnknown = () => Object.assign(new Error('tool scope temporarily unavailable'),
    {code: 'runtime_busy'});
  const isCurrent = () => {
    try { return JSON.stringify(reader.readToolScope()) === snapshot; }
    catch (error) { return isBusyError(error) ? undefined : false; }
  };
  const requireCurrent = () => {
    controller.signal.throwIfAborted();
    const current = isCurrent();
    if (current === undefined) throw currentUnknown();
    if (!current) throw new Error('tool_permission');
  };
  const gateCurrent = () => {
    const current = isCurrent();
    if (current === undefined) throw currentUnknown();
    return current;
  };
  gate = createToolGate({id, generation, allowed, isCurrent: gateCurrent, signal: controller.signal, async execute(name) {
    if (name === 'fixture_probe' && policy?.holdProbe) {
      emit('pi_tool_waiting', {name});
      await release.promise;
    }
    return 'fixture-ok';
  }});
  if (!allowed.includes('fixture_stop')) throw new Error('tool_permission');
  let promptRequests = 0;
  // 出站拼装时向 Rust 宿主现取 workspace 前缀：文件从宿主持有的根 fd 读，Node 不按路径另开。
  async function requestWorkspacePrompt(skill) {
    const callId = `workspace-${++promptRequests}`;
    const pending = Promise.withResolvers();
    promptReplies.set(callId, pending);
    const onAbort = () => pending.reject(controller.signal.reason ?? new Error('cancelled'));
    controller.signal.addEventListener('abort', onAbort, {once: true});
    // 宿主可能正忙于别的成员的长命令；超时是暂态，不得报成权限拒绝。
    const timer = setTimeout(() => pending.reject(Object.assign(new Error('workspace prompt timeout'),
      {code: 'tool_timeout'})), 30000);
    try {
      emit('prompt_request', {call_id: callId, agent: toolScope.agent, skill});
      const frame = await pending.promise;
      controller.signal.throwIfAborted();
      if (!frame.ok) throw Object.assign(new Error('workspace prompt unavailable'),
        {code: typeof frame.error === 'string' ? frame.error : 'instructions'});
      return skill === undefined ? frame.workspace ?? null : frame.skill;
    } finally {
      clearTimeout(timer);
      controller.signal.removeEventListener('abort', onAbort);
      promptReplies.delete(callId);
    }
  }
  let promptFailure;
  async function promptPrefixRoles() {
    try {
      const workspace = await requestWorkspacePrompt();
      return composePromptPrefixes({workspace, role: modelScope?.role, timestamp: Date.now()});
    } catch (error) {
      promptFailure = typeof error.code === 'string' ? error.code : 'instructions';
      throw error;
    }
  }
  const providerFile = operation ? approvedConfig : process.env[providerConfigEnv];
  const useProvider = providerFile !== undefined;
  const modelScope = useProvider ? reader.readModelScope() : undefined;
  const settings = useProvider ? candidateProvider(providerFile, modelScope) : fixtureSettings();
  const modelSnapshot = JSON.stringify(modelScope);
  const settingsSnapshot = useProvider ? JSON.stringify(settings) : undefined;
  const requireProviderCurrent = () => {
    requireCurrent();
    const currentModel = reader.readModelScope();
    if (JSON.stringify(currentModel) !== modelSnapshot ||
      JSON.stringify(candidateProvider(providerFile, currentModel)) !== settingsSnapshot) {
      throw new Error('tool_permission');
    }
  };
  let cursor = initial;
  let chatCursor = initial.chatCursor;
  let broadcastCursor = initial.broadcastCursor;
  let observedCancellation = false;
  async function request(name, callId, args, observed) {
    requireProviderCurrent();
    if (replies.has(callId)) throw Object.assign(new Error('重复的工具调用'), {code: 'tool_permission'});
    const pending = Promise.withResolvers();
    replies.set(callId, pending);
    const cancelled = () => {
      observedCancellation = true;
      pending.reject(controller.signal.reason);
    };
    controller.signal.addEventListener('abort', cancelled, {once: true});
    try {
      emit('tool_request', {name, call_id: callId, args, observed_broadcast_seq: observed});
      const frame = await pending.promise;
      requireProviderCurrent();
      if (!frame.ok) throw Object.assign(new Error('宿主拒绝工具请求'), {code: frame.error});
      return frame.result;
    } finally {
      controller.signal.removeEventListener('abort', cancelled);
    }
  }
  const nativeChat = useProvider && (operation !== undefined ||
    ['greeting', 'user_chat', 'peer_message', 'manual_run'].includes(replyMode));
  const terminal = nativeChat ? 'stop_working' : 'fixture_stop';
  const providerFailure = observeProviderRejection();
  const tools = nativeChat ? chatTools({actor: toolScope.agent, settings,
    memberSettings: toolScope.memberSettings, grantedTools,
    view: options => {
      requireProviderCurrent();
      return toolActorView(reader, options);
    }, request, observed: () => broadcastCursor, workspaceRead}) : gate.tools;
  if (nativeChat && modelScope.role?.skills?.length) {
    const fetchSkill = async name => {
      requireProviderCurrent();
      const result = await requestWorkspacePrompt(name);
      requireProviderCurrent();
      return result;
    };
    const skill = skillTool(await fetchSkill(null), fetchSkill);
    if (skill) tools.push(skill);
  }
  const preloadNext = () => {
    requireCurrent();
    const batch = reader.readPreload(cursor);
    cursor = batch;
    return batch.messages;
  };
  const result = await piAgentKernel.execute(settings, prompt, {
    signal: controller.signal,
    messages: [...preloadNext(), ...(replyMode === 'peer_message' ? [{
      role: 'user', content: [{type: 'text', text: '这是队友消息触发的轮次。无需向用户发言时，处理后调用 stop_working。'}],
      timestamp: Date.now(),
    }] : [])],
    preloadNext,
    onProviderContext({messages}) {
      for (const message of messages) {
        chatCursor = Math.max(chatCursor, message.teamChatSeq ?? 0);
        broadcastCursor = Math.max(broadcastCursor, message.teamBroadcastSeq ?? 0);
      }
    },
    tools,
    terminalTools: [terminal],
    ...(nativeChat ? {
      recoverableTools: tools.map(tool => tool.name),
      bareFinalReminder: '重要信息请显式调用 broadcast_to_team（audience=user）告知用户，否则调用 stop_working。',
    } : {}),
    ...(useProvider ? {
      onProviderResponse: providerFailure.response,
      streamProvider: true,
      beforeRequest: requireProviderCurrent,
      projectRoleMessages: promptPrefixRoles,
    } : {async transport(_url, request) {
      requireCurrent();
      requests += 1;
      const wire = JSON.parse(request.body);
      emit('pi_context', {request: requests, messages: wire.messages.filter(message => message.role === 'user'),
        tools: wire.tools.map(entry => entry.function.name)});
      if (requests === 1) {
        if (!wire.messages.some(message => message.role === 'user' && message.content === prompt)) {
          throw new Error('Dispatch prompt missing from provider context');
        }
        return allowed.includes('fixture_probe') ? callReply('fixture_probe', {}, 'probe')
          : callReply('fixture_stop', {}, 'stop');
      }
      if (requests === 3) return callReply('fixture_stop', {}, 'stop');
      if (requests !== 2) throw new Error('Unexpected fixture continuation');
      const aborted = Promise.withResolvers();
      const abort = () => aborted.reject(request.signal.reason);
      request.signal.throwIfAborted();
      request.signal.addEventListener('abort', abort, {once: true});
      emit('pi_waiting');
      try {
        await Promise.race([release.promise, aborted.promise]);
        request.signal.throwIfAborted();
        requireCurrent();
        return callReply('fixture_probe', {}, 'continuation');
      } finally {
        request.signal.removeEventListener('abort', abort);
      }
    }}),
    onEvent(event) {
      providerFailure.event(event);
      if (event.type === 'tool_execution_end') {
        emit('pi_tool', {name: event.toolName, ok: !event.isError && event.result?.details?.ok === true});
      }
    },
  });
  if (shutdown === 'cancelled' && (result.status === 'cancelled' || gate.observedCancellation || observedCancellation)) {
    status = 'cancelled';
  } else if (!shutdown && result.status === 'ended' &&
    (result.terminatedBy === terminal || nativeChat &&
      (!result.terminatedBy || result.terminatedBy === 'satisfy_item'))) {
    if (useProvider) requireProviderCurrent();
    else requireCurrent();
    emit('pi_cursors', {cursors: [chatCursor, cursor.inboxCursor, broadcastCursor]});
    status = 'ended';
  } else if (!shutdown && useProvider && replyMode === 'manual_run' && providerFailure.isUnauthorized(result)) {
    requireProviderCurrent();
    emit('pi_provider_rejected_401');
    status = 'provider_rejected';
  } else if (!shutdown && promptFailure) {
    reason = promptFailure;
  } else if (!shutdown) {
    // 把 kernel 的安全错误码（如 tool_error/http_500/output_limit/turn_limit）原样上送，
    // 宿主据此落可查询的系统错误；只取冒号前代码，不把正文/凭据带出去。
    const code = result.error?.split(':')[0]?.trim();
    const current = isCurrent();
    const unknownTool = result.events?.some(event => event.type === 'tool_execution_end' && event.result?.details?.unknown === true);
    reason = unknownTool ? 'unknown_outcome' : /^[a-z][a-z0-9_]{0,63}$/.test(code ?? '') ? code
      : current === undefined ? 'runtime_busy' : current ? 'pi_failed' : 'tool_permission';
  }
} catch (error) {
  reason = ['tool_permission', 'provider_config', 'network_denied', 'instructions', 'context_limit', 'config',
    'runtime_busy']
    .includes(error.code) ? error.code
    : ['tool_permission', 'control_stop', 'provider_config'].includes(error.message) ? error.message : 'pi_failed';
} finally {
  if (shutdown === 'disconnected') status = 'disconnected';
  emit('pi_outcome', {status, ...(reason && !shutdown ? {reason} : {})});
  process.exitCode = status === 'cancelled' ? 42 : ['ended', 'provider_rejected'].includes(status) ? 0 : 1;
  gate?.revoke();
  reader?.close();
  commands.off('close', disconnect);
  commands.close();
  process.stdin.pause();
}
