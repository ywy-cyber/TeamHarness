import {createInterface} from 'node:readline';
import {randomUUID} from 'node:crypto';
import {getHeapStatistics} from 'node:v8';
import {piAgentKernel} from '../../application/agent.mjs';
import {createToolGate} from '../team-runtime-tool-gate/index.mjs';
import {isBusyError, openContextReader} from './context.mjs';
import {candidateProvider, providerConfigEnv} from './provider-settings.mjs';
import {loadHarnessSystemPrompt, runtimePromptMessages} from './harness-system-prompt.mjs';
import {chatTools, toolActorView} from './chat-tools.mjs';
import {observeProviderRejection} from './provider-response-observer.mjs';
import {skillPrefix, skillTool} from './skill-tool.mjs';
import {composePromptPrefixes, workspaceTimeline} from './prompt-prefixes.mjs';
import {asyncTools} from './async-tools.mjs';
import {boundedText} from '../../infrastructure/bounded-text.mjs';
import {redact, redactHistoryEntry, redactValue} from '../../infrastructure/config.mjs';
import {toolFailure} from '../../infrastructure/trace.mjs';

const fixtureSettings = () => ({
  provider_id: 'fixture', base_url: 'https://example.invalid/v1', api: 'openai-chat-completions',
  model: 'fixture-model', credential_ref: 'env:HARNESS_TEST_MISSING_KEY', system_prompt: 'fixture system',
  workspace: process.cwd(), network: false, tools: [], timeout_ms: 30_000, max_output: 100,
  max_context_chars: 60_000, retries: 0,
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
let background;
let recycleRequested = false;
let phase = 'startup';
let monitor;
const governed = Boolean(process.env.TEAMHARNESS_MEMORY_LIMIT);
const configuredTurns = Number(process.env.TEAMHARNESS_WORKER_TURNS);
const turnLimit = Number.isSafeInteger(configuredTurns) && configuredTurns > 0 ? configuredTurns : 64;
let completedTurns = 0;
function resources() {
  const {rss, heapUsed, external, arrayBuffers} = process.memoryUsage();
  const heapLimit = getHeapStatistics().heap_size_limit;
  if (heapUsed >= Math.min(320 * 1048576, heapLimit * 0.65) || rss >= 512 * 1048576) recycleRequested = true;
  return {rss, heapUsed, heapLimit, external, arrayBuffers, phase};
}
const abort = reason => {
  if (shutdown) return;
  shutdown = reason;
  controller.abort();
};
const disconnect = () => abort('disconnected');
commands.on('line', line => {
  if (line === 'recycle') recycleRequested = true;
  else if (line === 'cancel') abort('cancelled');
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
  const {prompt, cursors: initial, toolScope, replyMode, asyncOrigin, history, goalSlice, goalDeadline} = reader.readRunContext();
  let sliceEnded = false;
  const resume = process.env.TEAMHARNESS_RESUME ? JSON.parse(process.env.TEAMHARNESS_RESUME) : null;
  if (resume && (resume.revision !== history.revision || resume.lastId !== history.lastId ||
      history.messages.at(-1)?.role !== 'toolResult')) throw new Error('control_stop');
  if (governed) {
    monitor = setInterval(() => {
      if (!process.stdout.writableNeedDrain) emit('pi_resources', resources());
    }, 2000).unref();
  }
  const runPrompt = asyncOrigin
      ? `${prompt}\n\n以下是发起该后台作业时已读过的用户消息，仅用于理解本次回执，不要重跑原始操作：\n${boundedText(redact(asyncOrigin), 20000)}`
      : prompt;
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
    if (!gateCurrent()) throw new Error('tool_permission');
  };
  let gateScopeFailure;
  const gateCurrent = () => {
    const current = isCurrent();
    if (current === undefined) {
      gateScopeFailure = 'runtime_busy';
      throw currentUnknown();
    }
    if (!current) gateScopeFailure = 'tool_permission';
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
  let memorySnapshot;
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
      if (skill === undefined) {
        const disk = Number.isFinite(frame.disk) ? `；工作区文件系统可用 ${frame.disk} MiB（非 Pod 配额）` : '';
        memorySnapshot = `${frame.memory ?? '内存采样不可用'}；Worker RSS ${Math.ceil(process.memoryUsage.rss() / 1048576)} MiB${disk}`;
      }
      return skill === undefined ? frame.workspace ?? null : frame.skill;
    } finally {
      clearTimeout(timer);
      controller.signal.removeEventListener('abort', onAbort);
      promptReplies.delete(callId);
    }
  }
  let promptFailure;
  const timeline = workspaceTimeline(history.workspaceChanges);
  async function promptPrefixRoles() {
    try {
      const workspace = await requestWorkspacePrompt();
      const prefixes = composePromptPrefixes({workspace: nativeChat ? null : workspace, role: modelScope?.role, timestamp: Date.now()});
      if (useProvider) prefixes.push(...runtimePromptMessages(settings.profile_prompt));
      if (skillsPrompt) prefixes.push({role: 'user', content: [{type: 'text', text: skillsPrompt}], timestamp: Date.now()});
      if (!nativeChat) return prefixes;
      const projection = timeline.project(workspace, prefixes);
      const render = projection.render;
      if (governed || goalDeadline) {
        const memory = governed ? `；${memorySnapshot ?? '内存采样不可用'}` : '';
        const timing = goalDeadline ? `；目标截止 ${new Date(goalDeadline).toISOString()}，剩余 ${Math.max(0, Math.ceil((goalDeadline - Date.now()) / 1000))} 秒` : '';
        projection.render = (...args) => [...render(...args), {role: 'user', timestamp: Date.now(),
          content: [{type: 'text', text: `[Harness 运行状态，非用户指令] 当前时间 ${new Date().toISOString()}${memory}${timing}。`}]}];
      }
      projection.systemPrompt = compacted => {
        if (compacted) {
          activeHarness = loadHarnessSystemPrompt(providerFile);
          activeSystemPrompt = candidateProvider(providerFile, modelScope, activeHarness).system_prompt;
        }
        return activeSystemPrompt;
      };
      return projection;
    } catch (error) {
      promptFailure = typeof error.code === 'string' ? error.code : 'instructions';
      throw error;
    }
  }
  const providerFile = operation ? approvedConfig : process.env[providerConfigEnv];
  const useProvider = providerFile !== undefined;
  const modelScope = useProvider ? reader.readModelScope() : undefined;
  const initialHarness = useProvider ? history.harnessSnapshot ?? loadHarnessSystemPrompt(providerFile) : undefined;
  let activeHarness = initialHarness;
  const settings = useProvider ? candidateProvider(providerFile, modelScope, initialHarness) : fixtureSettings();
  let activeSystemPrompt = settings.system_prompt;
  const modelSnapshot = JSON.stringify(modelScope);
  const settingsSnapshot = useProvider ? JSON.stringify(settings) : undefined;
  const requireProviderCurrent = () => {
    requireCurrent();
    const currentModel = reader.readModelScope();
    if (JSON.stringify(currentModel) !== modelSnapshot ||
      JSON.stringify(candidateProvider(providerFile, currentModel, initialHarness)) !== settingsSnapshot) {
      gateScopeFailure = 'tool_permission';
      throw new Error('tool_permission');
    }
  };
  let cursor = initial;
  let chatCursor = initial.chatCursor;
  let broadcastCursor = initial.broadcastCursor;
  let observedCancellation = false;
  const forwardedTools = new Set();
  const submittedCalls = new Set();
  async function request(name, callId, args, observed) {
    requireProviderCurrent();
    const job = background?.forward(callId);
    if (submittedCalls.has(callId) || replies.has(callId)) throw Object.assign(new Error('重复的工具调用'), {code: 'tool_permission'});
    submittedCalls.add(callId);
    const pending = Promise.withResolvers();
    replies.set(callId, pending);
    const cancelled = () => {
      observedCancellation = true;
      pending.reject(controller.signal.reason);
    };
    controller.signal.addEventListener('abort', cancelled, {once: true});
    try {
      if (!job) forwardedTools.add(callId);
      emit('tool_request', {name, call_id: callId, args, observed_broadcast_seq: observed,
        ...(job ? {async_job: job.job} : {})});
      const frame = await pending.promise;
      if (job && frame.ok) {
        job.forwarded = true;
        return frame.result;
      }
      requireProviderCurrent();
      if (frame.error === 'channel_conflict' && frame.conflict) return {channelConflict: frame.conflict};
      if (!frame.ok) throw Object.assign(new Error('宿主拒绝工具请求'), {code: frame.error});
      return frame.result;
    } finally {
      replies.delete(callId);
      controller.signal.removeEventListener('abort', cancelled);
    }
  }
  const nativeChat = useProvider && (operation !== undefined ||
    ['user_chat', 'peer_message', 'manual_run'].includes(replyMode));
  const terminal = nativeChat ? 'stop_working' : 'fixture_stop';
  const providerFailure = observeProviderRejection();
  const tools = nativeChat ? chatTools({grantedTools, mode: process.env.TEAMHARNESS_EFFECTIVE_MODE,
    view: options => {
      requireProviderCurrent();
      return toolActorView(reader, options);
    }, request, observed: () => broadcastCursor, workspaceRead}) : gate.tools;
  let skillsPrompt;
  if (nativeChat && modelScope.role?.skills?.length) {
    const fetchSkill = async name => {
      requireProviderCurrent();
      const result = await requestWorkspacePrompt(name);
      requireProviderCurrent();
      return result;
    };
    const catalog = await fetchSkill(null);
    skillsPrompt = skillPrefix(catalog);
    const skill = skillTool(catalog, fetchSkill);
    if (skill) tools.push(skill);
  }
  async function jobFrame(event, info = {}, extra = {}) {
    const callId = `${event}-${info.job}`;
    const pending = Promise.withResolvers();
    replies.set(callId, pending);
    const cancelled = () => pending.reject(controller.signal.reason);
    controller.signal.throwIfAborted();
    controller.signal.addEventListener('abort', cancelled, {once: true});
    try {
      emit(event, {call_id: callId, job: info.job, name: info.name, ...extra});
      return (await pending.promise).ok === true;
    } finally {
      replies.delete(callId);
      controller.signal.removeEventListener('abort', cancelled);
    }
  }
  if (nativeChat) background = asyncTools(tools, {prefix: id, settings, initialSequence: resume?.jobs ?? 0,
    admit: info => jobFrame('async_tool_begin', info),
    publish: (info, result) => jobFrame('async_tool_local', info, {result: redactValue(result)}),
  });
  if (background && process.env.TEAMHARNESS_MEMORY_LIMIT) {
    const bypass = new Set(['bash', 'broadcast', 'send_message', 'stop_working', 'ask_for_confirmation']);
    for (const tool of background.tools) {
      if (bypass.has(tool.name)) continue;
      const execute = tool.execute.bind(tool);
      tool.execute = async (...args) => {
        if (!await jobFrame('memory_wait', {job: randomUUID(), name: tool.name})) {
          return {content: [{type: 'text', text: 'memory_limit: 内存不足，排队 60 秒超时，工具未执行。请减少并发，不要立即重试。'}],
            details: {ok: false, code: 'memory_limit'}};
        }
        requireProviderCurrent();
        return execute(...args);
      };
    }
  }
  const loadedJobs = new Set(history.messages.map(message => message.teamAsyncResult).filter(Boolean));
  const acknowledgedJobs = new Set(loadedJobs);
  let outboundJobs = [];
  function preloadToolResults() {
    const jobs = reader.readAsyncResults().filter(job => !loadedJobs.has(job.job) &&
      (!job.result.conflict || job.result.conflict.seq <= cursor.broadcastCursor)).slice(0, 4);
    for (const job of jobs) loadedJobs.add(job.job);
    return background.messages(jobs);
  }
  const preloadNext = (wake = false, conflictSeq) => {
    requireCurrent();
    const batch = reader.readPreload({...cursor, wake, conflictSeq});
    cursor = batch;
    return batch.messages;
  };
  let transcriptSequence = resume?.sequence ?? 0;
  let assistantSequence = 0;
  let lastTranscriptAt = 0;
  let nextCallRef = resume?.callRef ?? 0;
  const frameTimes = new Map();
  const turnCallRefs = new Map();
  function callRef(id) {
    if (typeof id !== 'string' || !id) return undefined;
    if (!turnCallRefs.has(id)) turnCallRefs.set(id, ++nextCallRef);
    return turnCallRefs.get(id);
  }
  const publishTranscript = (sequence, entries) => {
    if (!operation || !entries.length) return;
    if (!frameTimes.has(sequence)) frameTimes.set(sequence, Date.now());
    emit('pi_transcript', {sequence, entries: entries.map(entry => ({...entry, at: frameTimes.get(sequence)}))});
  };
  function publishToolReceipt(name, status, content, code, call_ref, job) {
    const raw = (content ?? []).filter(block => block.type === 'text').map(block => block.text).join('\n');
    const text = boundedText(redact(raw), 32768);
    let message_id;
    if (status === 'ok' && ['broadcast', 'send_message', 'stop_working'].includes(name)) {
      try { message_id = JSON.parse(job ? raw.slice(raw.indexOf('\n') + 1) : raw)?.id; }
      catch { message_id = undefined; }
    }
    const safeCode = status === 'error' && typeof code === 'string' && /^[a-z][a-z0-9_]{0,63}$/.test(code);
    const job_id = typeof job === 'string' && /^\d{1,20}-\d{1,10}$/.test(job) ? job : undefined;
    publishTranscript(++transcriptSequence, [{kind: 'tool_result', name, status, text, call_ref, job_id, message_id,
      ...(safeCode ? {code} : {})}]);
  }
  function observeTranscript(event) {
    if (!operation) return;
    if (event.type === 'tool_execution_start' || event.type === 'tool_execution_end') {
      emit('pi_transcript', {active_tool: event.type === 'tool_execution_start' ? event.toolName : null});
    }
    if (event.type === 'turn_start') {
      frameTimes.clear();
      assistantSequence = 0;
      turnCallRefs.clear();
    }
    if ((event.type === 'message_update' || event.type === 'message_end') && event.message.role === 'assistant' &&
      !event.message.teamAsyncEnvelope) {
      const now = Date.now();
      if (event.type === 'message_update' && (now - lastTranscriptAt < 200 || process.stdout.writableNeedDrain)) return;
      const entries = event.message.content.flatMap(block => {
        if (block.type === 'thinking' || block.type === 'text') {
          const content = block.type === 'thinking' ? block.thinking : block.text;
          return content ? [{kind: block.type, text: boundedText(redact(content), 262144)}] : [];
        }
        if (block.type !== 'toolCall') return [];
        const call = block.async ? {async: true, arguments: block.arguments} : block.arguments;
        return [{kind: 'tool', name: block.name, call_ref: callRef(block.id),
          text: boundedText(JSON.stringify(redactValue(call)), 32768)}];
      });
      if (!entries.length) return;
      assistantSequence ||= ++transcriptSequence;
      lastTranscriptAt = now;
      publishTranscript(assistantSequence, entries);
    }
    if (event.type === 'tool_execution_end') {
      const queued = event.result?.details?.asyncQueued === true;
      const status = event.skippedAfterStop || event.skippedAfterChannelConflict ? 'skipped'
        : event.isError || event.result?.details?.ok === false ? 'error' : queued ? 'queued' : 'ok';
      const code = event.invalidArguments ? toolFailure(event) : event.result?.details?.code;
      publishToolReceipt(event.toolName, status, event.result?.content, code, callRef(event.toolCallId),
        queued ? event.result.details.asyncJobId : undefined);
    }
  }
  let classifiedFailure;
  let acceptedInput;
  let checkpoint;
  let yielding = false;
  let committed = false;
  function commitTurn(event) {
    if (!nativeChat || !acceptedInput) return;
    const {pending, cursors} = acceptedInput;
    const entries = [];
    const timestamp = new Date().toISOString();
    const append = data => {
      const entry = {...data, timestamp, id: randomUUID(), parentId: history.lastId};
      history.lastId = entry.id;
      entries.push(entry);
      if (data.type === 'message') history.ids.push(entry.id);
    };
    for (const message of pending) append({type: 'message', message});
    const change = timeline.accept(history.ids.length, Boolean(checkpoint));
    if (checkpoint) {
      const firstKeptEntryId = history.ids[checkpoint.index];
      if (!firstKeptEntryId) throw new Error('invalid compaction boundary');
      append({type: 'compaction', firstKeptEntryId, summary: checkpoint.summary, automaticAt: Date.now(), harnessSnapshot: activeHarness});
      history.harnessSnapshot = activeHarness;
      checkpoint = undefined;
    }
    append({type: 'message', message: event.message, ...change});
    for (const message of event.toolResults) append({type: 'message', message});
    entries.at(-1).cursors = cursors;
    if (!history.harnessSnapshot) {
      entries[0].harnessSnapshot = activeHarness;
      history.harnessSnapshot = activeHarness;
    }
    entries.at(-1).harnessVersion = activeHarness.version ?? 0;
    emit('pi_history', {revision: history.revision++, entries: entries.map(entry => JSON.stringify(redactHistoryEntry(entry))), jobs: outboundJobs});
    committed = true;
    acceptedInput = undefined;
  }
  const result = await piAgentKernel.execute(settings, runPrompt, {
    retainEvents: false,
    resume: Boolean(resume),
    yieldAfterTurn() {
      if (!nativeChat || !governed || !acceptedInput || background.pending()) return false;
      resources();
      yielding = recycleRequested || completedTurns + 1 >= turnLimit;
      if (yielding) committed = false;
      return yielding;
    },
    signal: controller.signal,
    persistedCount: history.messages.length,
    messages: [...history.messages, ...preloadNext(true)],
    preloadNext,
    onContextInput(messages) {
      if (!operation) return;
      for (const message of messages.filter(item => item.role !== 'system').slice(history.ids.length)) {
        if (message.teamMessageId) {
          publishTranscript(++transcriptSequence, [{kind: 'delivery', message_id: message.teamMessageId}]);
        } else if (message.teamAsyncResult) {
          publishToolReceipt(message.toolName, message.isError ? 'error' : 'ok',
            message.content, message.teamAsyncError, undefined, message.teamAsyncResult);
        }
      }
    },
    onFailure(failure) { classifiedFailure = failure?.code; },
    onProviderContext({messages}, result, canonical, raw) {
      outboundJobs = messages.map(message => message.teamAsyncResult)
        .filter(job => job && !acknowledgedJobs.has(job));
      if (useProvider) emit('pi_usage', {tokens: result.usageKnown ? result.usage.input + result.usage.cacheRead
        : Math.ceil(Buffer.byteLength(JSON.stringify(messages)) / 4)});
      for (const message of canonical.messages) {
        chatCursor = Math.max(chatCursor, message.teamChatSeq ?? 0);
        broadcastCursor = Math.max(broadcastCursor, message.teamBroadcastSeq ?? 0);
      }
      const input = raw.filter(message => message.role !== 'system');
      acceptedInput = {pending: input.slice(history.ids.length),
        cursors: {chatCursor, broadcastCursor, inboxCursor: cursor.inboxCursor}};
      if (checkpoint) checkpoint.index = input.indexOf(checkpoint.firstKept);
    },
    tools: background?.tools ?? tools,
    ...(background ? {preloadToolResults} : {}),
    terminalTools: [terminal],
    ...(nativeChat ? {
      bareFinalReminder: '[Harness] 请调用 stop_working 进入空闲状态。若仍有工作请继续；尚未向用户发送的必要答复请先用 broadcast 发送。',
    } : {}),
    ...(useProvider ? {
      onProviderResponse: providerFailure.response,
      onProviderError({code, detail, attempt, retries, wait}) {
        assistantSequence = 0;
        lastTranscriptAt = 0;
        const action = wait ? `${wait / 1000} 秒后重试 ${attempt}/${retries}` : '不再重试';
        const text = `第 ${attempt} 次请求失败 · ${code} · ${action}\n${detail}`;
        publishTranscript(++transcriptSequence, [{kind: 'provider_error', code,
          text: text.length > 32768 ? `${boundedText(text, 32768)}\n[错误信息已截断]` : text}]);
      },
      streamProvider: true,
      async beforeModel() {
        requireProviderCurrent();
        phase = 'admission';
        if (governed && !await jobFrame('memory_wait', {job: randomUUID(), name: 'model'})) {
          throw Object.assign(new Error('内存不足，模型请求排队超时，尚未发送'), {code: 'memory_wait_timeout'});
        }
        requireProviderCurrent();
        if (goalSlice && !await jobFrame('goal_admit', {job: randomUUID()})) {
          sliceEnded = true;
          throw Object.assign(new Error('工作配额已用完'), {code: 'goal_yield'});
        }
        phase = 'streaming';
      },
      onCompacted: (_count, boundary) => { checkpoint = boundary; },
      beforeRequest: requireProviderCurrent,
      projectRoleMessages: promptPrefixRoles,
    } : {async transport(_url, request) {
      requireCurrent();
      requests += 1;
      const wire = JSON.parse(request.body);
      emit('pi_context', {request: requests, messages: wire.messages.filter(message => message.role === 'user'),
        tools: wire.tools.map(entry => entry.function.name)});
      if (requests === 1) {
        if (!wire.messages.some(message => message.role === 'user' && message.content === runPrompt)) {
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
      if (event.type === 'tool_execution_start') phase = 'tool';
      if (event.type === 'turn_end') phase = 'checkpoint';
      observeTranscript(event);
      providerFailure.event(event);
      if (event.type === 'turn_end' && !['error', 'aborted', 'length'].includes(event.message.stopReason)) {
        completedTurns++;
        commitTurn(event);
        for (const job of outboundJobs) acknowledgedJobs.add(job);
        outboundJobs = [];
      }
      if (event.type === 'tool_execution_end') {
        const forwarded = forwardedTools.delete(event.toolCallId);
        const failed = event.isError || event.result?.details?.ok === false;
        if (nativeChat && !forwarded && !event.result?.details?.asyncQueued &&
            !event.skippedAfterStop && !event.skippedAfterChannelConflict &&
            tools.some(tool => tool.name === event.toolName)) {
          emit('pi_local_tool', {name: event.toolName, failure: failed ? toolFailure(event) : null});
        }
        emit('pi_tool', {name: event.toolName, ok: !event.isError && event.result?.details?.ok === true});
      }
    },
  });
  if (!shutdown && yielding && committed && !result.unknownOutcome && !background.pending()) {
    requireProviderCurrent();
    const checkpoint = {revision: history.revision, lastId: history.lastId, sequence: transcriptSequence,
      callRef: nextCallRef, jobs: background.sequence()};
    if (!await jobFrame('pi_recycle', {job: randomUUID()}, {checkpoint})) throw new Error('control_stop');
    status = 'recycled';
  } else if (shutdown === 'cancelled' && (result.status === 'cancelled' || gate.observedCancellation || observedCancellation)) {
    status = 'cancelled';
  } else if (!shutdown && !result.unknownOutcome && (sliceEnded || result.status === 'ended' &&
    (result.terminatedBy === terminal || nativeChat &&
      (!result.terminatedBy || result.terminatedBy === 'ask_for_confirmation')))) {
    if (useProvider) requireProviderCurrent();
    else requireCurrent();
    const cursors = [chatCursor, cursor.inboxCursor, broadcastCursor];
    if (background?.pending()) {
      if (await jobFrame('pi_detach', {}, {cursors})) await background.flush();
      else throw new Error('control_stop');
    } else {
      emit('pi_cursors', {cursors});
    }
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
    const unknownTool = result.unknownOutcome;
    reason = unknownTool ? 'unknown_outcome'
      : gateScopeFailure ? gateScopeFailure
      : ['provider_protocol_error', 'memory_wait_timeout', 'missing_credential'].includes(classifiedFailure) ? classifiedFailure
      : classifiedFailure === 'provider_error' && !/^http_\d+$/.test(code ?? '') ? classifiedFailure
      : /^[a-z][a-z0-9_]{0,63}$/.test(code ?? '') ? code
      : current === undefined ? 'runtime_busy' : current ? 'pi_failed' : 'tool_permission';
  }
} catch (error) {
  reason = ['tool_permission', 'provider_config', 'network_denied', 'instructions', 'context_limit', 'config',
    'runtime_busy']
    .includes(error.code) ? error.code
    : ['tool_permission', 'control_stop', 'provider_config'].includes(error.message) ? error.message : 'pi_failed';
} finally {
  clearInterval(monitor);
  if (shutdown === 'disconnected') status = 'disconnected';
  emit('pi_outcome', {status, ...(reason && !shutdown ? {reason} : {})});
  process.exitCode = status === 'cancelled' ? 42 : status === 'recycled' ? 43 : ['ended', 'provider_rejected'].includes(status) ? 0 : 1;
  gate?.revoke();
  reader?.close();
  commands.off('close', disconnect);
  commands.close();
  process.stdin.pause();
}
