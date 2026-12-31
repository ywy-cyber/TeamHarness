import {pi, piCompaction} from '../infrastructure/pi.mjs';
import {complete, assistant} from '../infrastructure/provider.mjs';
import {ensure, redact} from '../infrastructure/config.mjs';
import {validate} from '../infrastructure/tool-schema.mjs';
import {modelFailure, toolFailure} from '../infrastructure/trace.mjs';
import {autoCompactor} from './auto-compaction.mjs';

function orderChannelResults(context) {
  const messages = [...context.messages];
  for (const [index, message] of messages.entries()) {
    if (!message.teamConflictCallId || messages[index + 1]?.toolCallId === message.teamConflictCallId) continue;
    let start = index;
    while (start > 0 && messages[start - 1].role === 'toolResult') start--;
    const offset = messages.slice(start, index).findIndex(result =>
      result.toolCallId === message.teamConflictCallId);
    ensure(offset !== -1, 'context', '公开发言缺少对应的信道冲突工具响应');
    const [conflict] = messages.splice(start + offset, 1);
    messages.splice(index, 0, conflict);
  }
  for (const result of context.messages.filter(entry => entry.teamAsyncConflictSeq)) {
    const index = messages.indexOf(result);
    const publication = messages.find(entry => entry.teamBroadcastSeq === result.teamAsyncConflictSeq);
    if (!publication || !messages[index - 1]?.teamAsyncEnvelope || publication.teamConflictCallId) continue;
    messages.splice(messages.indexOf(publication), 1);
    messages.splice(messages.indexOf(result), 0, {...publication, teamConflictCallId: result.toolCallId});
  }
  return {...context, messages};
}

async function createAgent(settings, {transport, messages = [], tools = [], onEvent = () => {}, beforeRequest,
  terminalTools = [], preloadNext, bareFinalReminder, onFailure, onProviderContext, onContextInput,
  projectRoleMessages, prepareProviderContext, streamProvider = false, onProviderResponse, preloadToolResults,
  onCompacted, onProviderError, persistedCount = 0, beforeModel, yieldAfterTurn} = {}) {
  const {Agent, Stream, isContextOverflow, isRecoverableLength} = await pi();
  let recoveryAttempted = false;
  let unknownOutcome = false;
  let stoppedByTool = false;
  let reminded = false;
  let channelConflict;
  let prepared = [];
  const toolArguments = new Map();
  const skippedTools = new Map();
  const backgroundTools = new Set(tools.filter(tool => tool.markBackground).map(tool => tool.name));
  const automatic = !prepareProviderContext && settings.compaction?.enabled
    ? autoCompactor(settings, {transport, beforeSend: beforeModel ?? beforeRequest, streamProvider, backgroundTools, onCompacted, onProviderError,
      history: messages.slice(0, persistedCount)})
    : null;
  const prepare = prepareProviderContext ?? automatic?.prepare;
  const streamFn = (model, context, options) => {
    const stream = new Stream();
    queueMicrotask(async () => {
      let result;
      let duringProvider = false;
      let streamStarted = false;
      try {
        ensure(!unknownOutcome, 'unknown_outcome', '工具执行结果未知，停止运行');
        await beforeRequest?.();
        const canonical = orderChannelResults(context);
        onContextInput?.(canonical.messages);
        let forceCompaction = false;
        let argumentCorrection;
        let outbound;
        for (;;) {
          outbound = canonical;
          const roles = projectRoleMessages ? await projectRoleMessages() : [];
          if (prepare) {
            outbound = await prepare(outbound, options?.signal, roles, forceCompaction);
            await beforeRequest?.();
          }
          if (projectRoleMessages && !automatic) {
            await beforeRequest?.();
            const first = outbound.messages.findIndex(message => message.role !== 'system');
            const index = first < 0 ? outbound.messages.length : first;
            const rest = outbound.messages.slice(index);
            outbound = {...outbound, messages: [...outbound.messages.slice(0, index),
              ...(roles.render ? roles.render(rest) : [...roles, ...rest])]};
          }
          if (argumentCorrection) {
            outbound = {...outbound, messages: [...outbound.messages, argumentCorrection]};
          }
          if (settings.compaction?.enabled && prepare && !automatic) {
            const implementation = await piCompaction();
            ensure(!implementation.shouldCompact(implementation.estimateContextTokens(outbound.messages).tokens,
              settings.compaction.contextWindow, settings.compaction),
            'context_limit', '含固定规范和个人提示词的上下文仍超出 token 预留阈值');
          } else if (!automatic) {
            ensure(JSON.stringify(outbound).length <= settings.max_context_chars, 'context_limit', '上下文达到限制；未静默裁剪目标');
          }
          duringProvider = true;
          const recoverable = Boolean(settings.compaction?.enabled && prepare &&
            !recoveryAttempted && !options?.signal?.aborted);
          try {
            // 压缩恢复接管后不再叠加 provider 的提高输出上限重试。
            const requestSettings = settings.compaction?.enabled && prepare && !automatic
              ? {...settings, length_retry_max_output: undefined} : settings;
            result = await complete(requestSettings, outbound, options?.signal, transport,
              {stream: streamProvider, beforeSend: streamProvider ? beforeModel ?? beforeRequest : undefined, onProviderResponse, onProviderError, backgroundTools,
                onProviderPartial: () => {
                  let previous = {thinking: '', text: ''};
                  return message => {
                    const values = {thinking: message.reasoning_content, text: message.content};
                    const partial = assistant(settings, {reasoning_content: values.thinking, content: values.text});
                    if (!streamStarted) {
                      streamStarted = true;
                      stream.push({type: 'start', partial: {...partial, content: []}});
                    }
                    for (const kind of ['thinking', 'text']) {
                      if (values[kind] === previous[kind]) continue;
                      const contentIndex = partial.content.findIndex(block => block.type === kind);
                      if (contentIndex < 0) continue;
                      if (!previous[kind]) stream.push({type: `${kind}_start`, contentIndex, partial});
                      stream.push({type: `${kind}_delta`, contentIndex, delta: values[kind].slice(previous[kind].length), partial});
                    }
                    previous = values;
                  };
                }});
          } catch (error) {
            if (error.code === 'malformed_tool_arguments' && /^deepseek(?:[-/]|$)/i.test(settings.model) &&
              !argumentCorrection && !options?.signal?.aborted) {
              const text = `[Harness 工具反馈] ${error.toolName} 参数格式错误，上一批工具均未执行。请重新生成所需调用，参数必须是合法 JSON 对象，正确转义引号和换行。仅在工具支持时使用布尔值 async。`;
              argumentCorrection = {role: 'user', content: [{type: 'text', text}], timestamp: Date.now()};
              duringProvider = false;
              forceCompaction = false;
              await beforeRequest?.();
              continue;
            }
            if (!recoverable || error.contextOverflow !== true) throw error;
            recoveryAttempted = true;
            forceCompaction = true;
            duringProvider = false;
            continue;
          }
          duringProvider = false;
          automatic?.accepted(outbound);
          onProviderContext?.(outbound, result, canonical, context.messages);
          if (recoverable && result.usageKnown && !result.content.some(block => block.type === 'toolCall') &&
            (isContextOverflow(result, settings.compaction.contextWindow) ||
              (!automatic && isRecoverableLength(result, settings.max_output))) && result.stopReason !== 'stop') {
            recoveryAttempted = true;
            forceCompaction = true;
            continue;
          }
          break;
        }
        if (bareFinalReminder && !result.content.some(block => block.type === 'toolCall')) {
          result = {...result, teamInternal: true};
        }
        stream.push({type: 'done', reason: result.stopReason, message: result});
      } catch (error) {
        onFailure?.(modelFailure(error.code, duringProvider,
          tools.find(tool => tool.name === error.toolName)?.name));
        result = assistant(settings);
        result.stopReason = options?.signal?.aborted ? 'aborted' : 'error';
        result.errorMessage = `${typeof error.code === 'string' ? error.code : error.name}: ${redact(error.message)}`;
        stream.push({type: 'error', reason: result.stopReason, error: result});
      }
      stream.end(result);
    });
    return stream;
  };
  const agent = new Agent({initialState: {systemPrompt: settings.system_prompt,
    model: {id: settings.model, api: settings.api, provider: settings.provider_id},
    tools, messages: structuredClone(messages)}, streamFn, toolExecution: 'sequential',
    ...(preloadToolResults ? {steeringMode: 'all'} : {}),
    prepareNextTurnWithContext: preloadNext ? () => ({messages: prepared.splice(0)}) : undefined,
    finishTurn: ({message, toolResults}, signal) => {
      if (stoppedByTool) return {action: 'end'};
      if (!signal?.aborted && !unknownOutcome && !channelConflict && toolResults.length &&
          message.stopReason === 'toolUse' && yieldAfterTurn?.()) return {action: 'end'};
      if (!signal?.aborted) {
        const completed = preloadToolResults?.() ?? [];
        prepared = preloadNext?.(toolResults.length > 0 || completed.length > 0, channelConflict?.seq) ?? [];
        if (channelConflict) {
          const {callId, seq} = channelConflict;
          channelConflict = undefined;
          const index = prepared.findIndex(entry => entry.teamBroadcastSeq === seq);
          if (index < 0) {
            message.teamDeferred = true;
            return {action: 'end'};
          }
          const [publication] = prepared.splice(index, 1);
          prepared.unshift({...publication, teamConflictCallId: callId});
        }
        if (prepared.some(entry => entry.teamBroadcastSeq)) completed.push(...(preloadToolResults?.() ?? []));
        for (const result of completed) agent.steer(result);
        if (completed.length || prepared.some(entry => entry.teamConflictCallId || entry.delivery === 'preload')) return {action: 'continue'};
      }
      if (signal?.aborted || !message.teamInternal || message.stopReason !== 'stop') return;
      if (reminded) return {action: 'end'};
      reminded = true;
      agent.steer({role: 'user', content: [{type: 'text', text: bareFinalReminder}],
        timestamp: Date.now(), teamInternal: true});
      return {action: 'continue'};
    },
    beforeToolCall: async ({toolCall, args}) => {
      ensure(!unknownOutcome, 'unknown_outcome', '前序工具执行结果未知，停止后续调用');
      await beforeRequest?.();
      if (stoppedByTool) {
        skippedTools.set(toolCall.id, 'stop');
        return {block: true, reason: 'Agent 已停止工作'};
      }
      const tool = tools.find(tool => tool.name === toolCall.name);
      const background = toolCall.async === true && backgroundTools.has(toolCall.name);
      if (channelConflict && (toolCall.name === 'broadcast' || toolCall.name === 'stop_working')) {
        skippedTools.set(toolCall.id, 'channel_conflict');
        return {block: true, reason: '已跳过，请先处理本批次的广播冲突'};
      }
      if (background) tool.markBackground(args);
    },
    afterToolCall: context => {
      reminded = false;
      const speech = context.result.details?.channelMessage;
      if (speech) {
        channelConflict = {callId: context.toolCall.id, seq: speech};
        return {isError: true, terminate: false};
      }
      if (context.isError || context.result.details?.ok === false) {
        unknownOutcome ||= context.result.details?.unknown === true;
        return {isError: true, terminate: unknownOutcome};
      }
      stoppedByTool = !context.result.details?.asyncQueued && (terminalTools.includes(context.toolCall.name) ||
        Boolean(bareFinalReminder && context.result.details?.endTurn));
    }});
  agent.subscribe(event => {
    if (event.type === 'tool_execution_start') toolArguments.set(event.toolCallId, event.args);
    if (event.type === 'tool_execution_end') {
      const skipped = skippedTools.get(event.toolCallId);
      skippedTools.delete(event.toolCallId);
      if (skipped === 'stop') event.skippedAfterStop = true;
      if (skipped === 'channel_conflict') event.skippedAfterChannelConflict = true;
      const args = toolArguments.get(event.toolCallId);
      toolArguments.delete(event.toolCallId);
      if (skipped) return onEvent(event);
      if (event.isError || event.result?.details?.ok === false) {
        const tool = tools.find(candidate => candidate.name === event.toolName);
        if (tool && !event.result?.details?.unknown) {
          try { validate(tool.parameters, args); }
          catch { event.invalidArguments = true; }
        }
      }
    }
    return onEvent(event);
  });
  return agent;
}

export async function runAgent(settings, prompt, options = {}) {
  const events = [];
  let fatalTool;
  let terminalTool;
  let requestFailure;
  const agent = await createAgent(settings, {...options, onFailure: failure => { requestFailure = failure; },
    onEvent: async event => {
      if (event.type === 'tool_execution_end') {
        if (event.result?.details?.unknown === true) fatalTool ??= event;
        if ((options.terminalTools?.includes(event.toolName) ||
            options.bareFinalReminder && event.result?.details?.endTurn) &&
            !event.isError && event.result?.details?.ok === true && !event.result.details.asyncQueued) {
          terminalTool = event;
        }
      }
      if (options.retainEvents === 'all' || (options.retainEvents !== false &&
          event.type !== 'message_update' && event.type !== 'tool_execution_update')) events.push(event);
      await options.onEvent?.(event);
    }});
  const abort = () => agent.abort();
  options.signal?.addEventListener('abort', abort, {once: true});
  try {
    if (options.signal?.aborted) return {status: 'cancelled', messages: agent.state.messages, events};
    const completed = options.preloadToolResults?.() ?? [];
    if (options.resume) {
      if (completed.length) await agent.prompt(completed);
      else await agent.continue();
    } else await agent.prompt(completed.length ? [
      {role: 'user', content: [{type: 'text', text: prompt}], timestamp: Date.now()}, ...completed,
    ] : prompt);
    const final = agent.state.messages.filter(message => message.role === 'assistant').at(-1);
    if (final?.stopReason !== 'toolUse') terminalTool = undefined;
    const status = final?.stopReason === 'aborted' ? 'cancelled' :
      fatalTool || (final?.stopReason !== 'stop' && !terminalTool && !final?.teamDeferred) ? 'error' : 'ended';
    const error = final?.errorMessage ||
      (fatalTool ? `unknown_outcome: ${fatalTool.toolName} 执行结果未知` : undefined) ||
      (status === 'error' && final?.stopReason === 'length' ? 'output_limit: 模型达到输出上限' : undefined);
    if (status === 'error') {
      const failure = fatalTool ? {code: toolFailure(fatalTool), tool_name: fatalTool.toolName} :
        final?.stopReason === 'length' ? {code: 'output_limit'} : requestFailure;
      options.onFailure?.(failure);
    }
    return {status, error: error && redact(error), messages: agent.state.messages, events, unknownOutcome: Boolean(fatalTool), review: '未独立互审',
      ...(status === 'ended' && terminalTool ? {terminatedBy: terminalTool.toolName} : {})};
  } finally {
    options.signal?.removeEventListener('abort', abort);
  }
}

export const piAgentKernel = {execute: runAgent};
