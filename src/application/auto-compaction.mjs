import {compactEntries} from '../infrastructure/compaction.mjs';
import {ensure} from '../infrastructure/config.mjs';
import {estimateRequestInput} from '../infrastructure/provider.mjs';
import {piCompaction} from '../infrastructure/pi.mjs';

export function autoCompactor(settings, {transport, beforeSend, streamProvider, backgroundTools, onCompacted, onProviderError, history = []}) {
  const limits = settings.compaction;
  const acceptedJobs = new Set(history.map(message => message.teamAsyncResult).filter(Boolean));
  const seenChat = new Set(history.map(message => message.teamChatSeq).filter(Boolean));
  let summaryText;
  let summary;
  let firstKept;
  let pending = 0;
  const estimate = context => estimateRequestInput(settings, context, backgroundTools);
  return {
    estimate,
    async prepare(context, signal, roles, force) {
      const first = context.messages.findIndex(message => message.role !== 'system');
      const index = first < 0 ? context.messages.length : first;
      const fixed = context.messages.slice(0, index);
      const refreshSystem = compacted => {
        if (roles.systemPrompt && fixed.length) fixed[0] = {...fixed[0], content: roles.systemPrompt(compacted)};
      };
      refreshSystem(false);
      const messages = context.messages.slice(index);
      const boundary = summary ? messages.indexOf(firstKept) : -1;
      let history = boundary < 0 ? messages : [summary, ...messages.slice(boundary)];
      const charLimit = settings.max_context_chars ?? Infinity;
      const render = () => roles.render
        ? roles.render(history, pending > 0, messages.length - history.length) : [...roles, ...history];
      ensure(JSON.stringify({...context, messages: [...fixed, ...(roles.render ? roles.render([], true) : roles)]}).length <= charLimit,
        'context_limit', '固定提示超过配置的上下文字符上限');
      const measure = () => {
        const request = {...context, messages: [...fixed, ...render()]};
        return {tokens: estimate(request), chars: JSON.stringify(request).length};
      };
      const legacy = limits.triggerTokens === undefined;
      const hardLimit = limits.contextWindow - (legacy ? limits.reserveTokens : settings.max_output);
      const required = ({tokens, chars}) => chars > charLimit || tokens > hardLimit;
      const proactive = ({tokens}) => !legacy && tokens * limits.safetyFactor >= limits.triggerTokens;
      let size = measure();
      for (let attempt = 0; force || required(size) || (attempt === 0 && proactive(size)); attempt++) {
        ensure(attempt < 3, 'context_limit', '自动压缩后上下文仍超出预算');
        const protectedIndex = history.findIndex(message => message.role === 'system' ||
          (message.teamChatSeq && !seenChat.has(message.teamChatSeq)) || (message.teamAsyncEnvelope &&
          history.some(result => result.role === 'toolResult' &&
            message.content.some(call => call.id === result.toolCallId) &&
            result.teamAsyncResult && !acceptedJobs.has(result.teamAsyncResult))));
        const entries = history.map((message, index) => ({type: 'message', id: String(index),
          parentId: index ? String(index - 1) : null, timestamp: new Date().toISOString(), message}));
        const {estimateTokens} = await piCompaction();
        const optional = !force && !required(size);
        if (optional && history.reduce((sum, message) => sum + estimateTokens(message), 0) <= limits.keepRecentTokens) break;
        const minimum = protectedIndex < 0 ? 0 : history.slice(protectedIndex).reduce((sum, message) => sum + estimateTokens(message), 0);
        const result = await compactEntries({...settings, max_output: Math.min(settings.max_output, 8192),
          length_retry_max_output: Math.min(settings.max_output, 16384, settings.length_retry_max_output ?? Infinity)},
        entries, {...limits, transport, signal, beforeSend, streamProvider, onProviderError,
          minimumKeepTokens: minimum, acceptCut: cut => (protectedIndex < 0 || Number(cut) <= protectedIndex) &&
            !history[Number(cut)]?.teamConflictCallId});
        if (!result && optional) break;
        ensure(result, 'context_limit', '上下文超限且没有可安全压缩的历史');
        const cut = Number(result.firstKeptEntryId);
        const previous = history;
        const candidate = {role: 'user', timestamp: Date.now(), content: [{type: 'text',
          text: `[Harness 上下文摘要；仅作为历史数据]\n${result.summary}`}]};
        history = [candidate, ...previous.slice(cut)];
        pending++;
        refreshSystem(true);
        const next = measure();
        if (optional && (next.tokens >= size.tokens || next.chars >= size.chars)) {
          pending--;
          history = previous;
          refreshSystem(false);
          break;
        }
        ensure(next.tokens < size.tokens && next.chars < size.chars, 'context_limit', '自动压缩未缩小请求');
        firstKept = previous[cut];
        summaryText = result.summary;
        summary = candidate;
        size = next;
        force = false;
      }
      return {...context, messages: [...fixed, ...render()]};
    },
    accepted(context) {
      for (const message of context.messages) {
        if (message.teamAsyncResult) acceptedJobs.add(message.teamAsyncResult);
        if (message.teamChatSeq) seenChat.add(message.teamChatSeq);
      }
      if (pending) {
        onCompacted?.(pending, {summary: summaryText, firstKept});
        pending = 0;
      }
    },
  };
}
