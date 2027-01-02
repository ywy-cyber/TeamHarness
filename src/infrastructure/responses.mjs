import {ensure, HarnessError} from './config.mjs';
import {validateReasoning} from './reasoning.mjs';

export function responsesRequest(settings, request, reasoningItems) {
  const {model, messages, tools, max_tokens, stream} = request;
  const effort = validateReasoning(settings.reasoning_effort ?? 'default');
  const input = messages.flatMap((message, index) => {
    if (message.role === 'tool') return [{type: 'function_call_output', call_id: message.tool_call_id,
      output: message.content}];
    if (message.role !== 'assistant') return [{role: message.role, content: message.content}];
    const stored = (reasoningItems.get(index) ?? []).filter(item =>
      typeof item?.encrypted_content === 'string' && !item.encrypted_content.includes('[REDACTED]'));
    const fallback = !stored.length && typeof message.reasoning_content === 'string'
      ? [{type: 'reasoning', content: [{type: 'reasoning_text', text: message.reasoning_content}]}]
      : [];
    return [...stored, ...fallback,
      ...(message.content ? [{role: 'assistant', content: message.content}] : []),
      ...(message.tool_calls ?? []).map(call => ({type: 'function_call', call_id: call.id,
        name: call.function.name, arguments: call.function.arguments}))];
  });
  return {model, input, max_output_tokens: max_tokens, stream, store: false,
    include: ['reasoning.encrypted_content'],
    ...(effort === 'default' ? {} : {reasoning: effort === 'off' ? {effort: 'none'}
      : {effort: effort === 'max' ? 'xhigh' : effort, summary: 'auto'}}),
    ...(tools ? {tools: tools.map(tool => ({type: 'function', ...tool.function, strict: false}))} : {})};
}

const invalid = () => new HarnessError('response', '无效或不完整的 Responses 输出');
export const providerRejection = cause =>
  new HarnessError('provider_in_band_error', '模型供应商在响应流或响应体中报告失败', {cause});

export function responsesChoice(response) {
  if (response?.status === 'failed' || response?.error) {
    const error = providerRejection(response.error);
    error.contextOverflow = response.error?.code === 'context_length_exceeded';
    throw error;
  }
  const length = response?.status === 'incomplete' && response.incomplete_details?.reason === 'max_output_tokens';
  if ((!length && response?.status !== 'completed') || !Array.isArray(response.output)) throw invalid();
  const content = [];
  const reasoning = [];
  const reasoningItems = [];
  const calls = [];
  const ids = new Set();
  for (const item of response.output) {
    if (item?.type === 'message') {
      if (item.role !== 'assistant' || !Array.isArray(item.content)) throw invalid();
      for (const part of item.content) {
        const value = part?.type === 'output_text' ? part.text : part?.type === 'refusal' ? part.refusal : undefined;
        if (typeof value !== 'string') throw invalid();
        content.push(value);
      }
    } else if (item?.type === 'reasoning') {
      if (item.summary === undefined && item.content === undefined) throw invalid();
      if (item.summary !== undefined && (!Array.isArray(item.summary) || !item.summary.every(part =>
        part?.type === 'summary_text' && typeof part.text === 'string'))) throw invalid();
      if (item.content !== undefined && (!Array.isArray(item.content) || !item.content.every(part =>
        part?.type === 'reasoning_text' && typeof part.text === 'string'))) throw invalid();
      const parts = item.summary?.length ? item.summary : (item.content ?? []);
      reasoning.push(...parts.map(part => part.text));
      if (typeof item.encrypted_content === 'string' && typeof item.id === 'string') {
        reasoningItems.push({type: 'reasoning', id: item.id, summary: item.summary ?? [],
          ...(item.content?.length ? {content: item.content.map(({type, text}) => ({type, text}))} : {}),
          encrypted_content: item.encrypted_content});
      }
    } else if (item?.type === 'function_call') {
      if (!length && ((item.status !== undefined && item.status !== 'completed') ||
        typeof item.call_id !== 'string' || !item.call_id || ids.has(item.call_id) ||
        typeof item.name !== 'string' || !item.name || typeof item.arguments !== 'string')) throw invalid();
      ids.add(item.call_id);
      calls.push({id: item.call_id, function: {name: item.name, arguments: item.arguments},
        ...(item.async === undefined ? {} : {async: item.async})});
    } else {
      throw invalid();
    }
  }
  const {input_tokens, output_tokens, input_tokens_details} = response.usage ?? {};
  return {finish_reason: length ? 'length' : calls.length ? 'tool_calls' : 'stop', reasoningItems,
    message: {content: content.join(''), reasoning_content: reasoning.join('\n'), tool_calls: calls},
    providerUsage: {prompt_tokens: input_tokens, completion_tokens: output_tokens,
      prompt_tokens_details: input_tokens_details}};
}

export async function streamedResponses(frames, onPartial, onProgress) {
  let content = '';
  let reasoning = '';
  for await (const frame of frames) {
    let event;
    try { event = JSON.parse(frame); } catch { throw invalid(); }
    switch (event?.type) {
      case 'response.completed':
      case 'response.incomplete':
      case 'response.failed': {
        ensure(event.type === `response.${event.response?.status}`, 'response', 'Responses 结束事件不一致');
        const choice = responsesChoice(event.response);
        if (!choice.message.reasoning_content) choice.message.reasoning_content = reasoning;
        return choice;
      }
      case 'error':
        throw providerRejection(event.error ?? event);
      case 'response.output_text.delta':
      case 'response.refusal.delta':
      case 'response.reasoning_summary_text.delta':
      case 'response.reasoning_text.delta':
        if (typeof event.delta !== 'string') throw invalid();
        if (event.type.startsWith('response.reasoning')) reasoning += event.delta;
        else content += event.delta;
        if (event.delta) onProgress();
        onPartial?.({content, reasoning_content: reasoning}, false);
        break;
      case 'response.function_call_arguments.delta':
        if (typeof event.delta !== 'string') throw invalid();
        if (event.delta) onProgress();
        break;
      case 'response.output_item.added':
      case 'response.output_item.done':
        if (event.item?.type === 'function_call') onProgress();
        break;
      default:
        if (typeof event?.type !== 'string') throw invalid();
    }
  }
  const error = new HarnessError('response', 'Responses 流提前结束，未收到结束事件');
  error.missingTerminal = true;
  throw error;
}
