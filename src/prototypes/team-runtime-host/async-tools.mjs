import {redact} from '../../infrastructure/config.mjs';
import {boundedText} from '../../infrastructure/bounded-text.mjs';
import {bashError} from './chat-tools.mjs';
import {setImmediate as yieldTurn} from 'node:timers/promises';

export function asyncTools(tools, {admit, publish, prefix, settings, timeoutMs = 120_000, initialSequence = 0}) {
  const active = new Map();
  const submissions = new Set();
  let sequence = initialSequence;
  const decorate = tools.map(tool => {
    const backgroundInputs = new WeakSet();
    return {
    ...tool,
    markBackground: args => backgroundInputs.add(args),
    async execute(callId, args, ...rest) {
      if (!backgroundInputs.delete(args)) return tool.execute(callId, args, ...rest);
      const job = `${prefix}-${++sequence}`;
      const info = {job, name: tool.name, forwarded: false};
      if (!await admit(info)) {
        return {content: [{type: 'text', text: 'runtime_busy: 无法登记后台工具'}],
          details: {ok: false, code: 'runtime_busy'}};
      }
      active.set(callId, info);
      const signal = AbortSignal.timeout(timeoutMs);
      const timeout = Promise.withResolvers();
      const timedOut = () => timeout.reject(Object.assign(new Error('tool_timeout'), {code: 'tool_timeout'}));
      signal.addEventListener('abort', timedOut, {once: true});
      const [, , ...executionContext] = rest;
      const submission = Promise.race([
        yieldTurn().then(() => {
          signal.throwIfAborted();
          return tool.execute(callId, args, signal, () => {}, ...executionContext);
        }),
        timeout.promise,
      ]).then(
        result => {
          if (info.forwarded) return;
          const failed = result.isError === true || result.details?.ok === false;
          const code = result.details?.code;
          return publish(info, {
            ok: !failed,
            ...(failed ? {error: typeof code === 'string' && /^[a-z][a-z0-9_]{0,63}$/.test(code)
              ? code : 'tool_failed'} : {}),
            text: result.content?.filter(block => block.type === 'text').map(block => block.text).join('\n'),
          });
        },
        error => info.forwarded ? undefined : publish(info, {ok: false,
          error: /^[a-z][a-z0-9_]{0,63}$/.test(error?.code ?? error?.message ?? '') ?
            error.code ?? error.message : 'tool_failed'}),
      ).catch(() => {}).finally(() => {
        signal.removeEventListener('abort', timedOut);
        active.delete(callId);
        submissions.delete(submission);
      });
      submissions.add(submission);
      return {content: [{type: 'text', text: JSON.stringify({status: 'queued', job_id: job})}],
        details: {ok: true, asyncQueued: true, asyncJobId: job}};
    },
    };
  });
  return {
    tools: decorate,
    forward(callId) { return active.get(callId); },
    pending: () => submissions.size > 0,
    sequence: () => sequence,
    flush: () => Promise.allSettled([...submissions]),
    messages: jobs => jobs.flatMap(({job, name, result}) => {
      const timestamp = Date.now();
      const toolCallId = `th-result-${job}`;
      const hint = name === 'bash' && !result.ok && bashError(result.error);
      const text = result.conflict
        ? `channel_conflict：本次广播未发送。请结合 ${result.conflict.source} 的广播 #${result.conflict.seq} 判断是否需要重发，以及重发时应发送什么内容。`
        : result.text ?? (result.ok ? JSON.stringify(result.result ?? null) :
          hint ? `${result.error}: ${hint}` : result.error ?? 'tool_failed');
      return [{
        role: 'assistant', content: [{type: 'toolCall', id: toolCallId, name,
          arguments: {async_result_for: job}}], api: settings.api, provider: settings.provider_id,
        model: settings.model, stopReason: 'toolUse', timestamp, teamAsyncEnvelope: true,
        usage: {input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
          cost: {input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0}},
      }, {
        role: 'toolResult', toolCallId, toolName: name, isError: result.ok === false, timestamp,
        content: [{type: 'text', text: boundedText(redact(`后台工具 ${job} ${result.ok ? '已完成' : '未成功'}\n${text}`), 32768)}],
        teamAsyncResult: job,
        ...(result.conflict ? {teamAsyncConflictSeq: result.conflict.seq} : {}),
        ...(result.ok === false ? {teamAsyncError: result.error} : {}),
      }];
    }),
  };
}
