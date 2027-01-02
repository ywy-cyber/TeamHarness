import {createHash} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import {Agent, fetch} from 'undici';
import {pi} from './pi.mjs';
import {reasoningRequest} from './reasoning.mjs';
import {DEFAULT_PROVIDER_API, ensure, HarnessError, redact, resolveCredential} from './config.mjs';
import {responsesChoice, responsesRequest, streamedResponses, providerRejection} from './responses.mjs';

const providerDispatcher = new Agent({connectTimeout: 30_000});

const text = content => typeof content === 'string' ? content :
  (content || []).filter(block => block.type === 'text').map(block => block.text).join('\n');

function requestContext(settings, context, backgroundTools = new Set()) {
  const internalNames = new Map();
  const wireNames = new Map();
  const encode = name => {
    ensure(typeof name === 'string' && name.length > 0, 'tool_name', '工具名称须为非空字符串');
    if (internalNames.has(name)) return internalNames.get(name);
    const wire = /^[A-Za-z0-9_-]{1,64}$/.test(name) && !name.startsWith('fn_') ? name :
      `fn_${createHash('sha256').update(name).digest('hex').slice(0, 61)}`;
    ensure(!wireNames.has(wire) || wireNames.get(wire) === name, 'tool_name_collision', '工具名称映射冲突');
    internalNames.set(name, wire);
    wireNames.set(wire, name);
    return wire;
  };
  const toolMap = new Map();
  for (const message of context.messages.filter(message => message.role === 'system')) {
    for (const name of message.toolsRemoved || []) toolMap.delete(name);
    const added = new Set();
    for (const tool of message.toolsAdded || []) {
      ensure(!added.has(tool.name), 'tool_name_duplicate', '同批工具名称重复');
      added.add(tool.name);
      encode(tool.name);
      toolMap.set(tool.name, tool);
    }
  }
  const asyncFields = new Map();
  const tools = [...toolMap.values()].map(tool => {
    let parameters = tool.parameters;
    if (backgroundTools.has(tool.name)) {
      const properties = parameters.properties ?? {};
      let field = 'async';
      while (Object.hasOwn(properties, field)) field = `harness_${field}`;
      asyncFields.set(tool.name, field);
      parameters = {...parameters, properties: {...properties, [field]: {type: 'boolean',
        description: 'true: run in background and deliver the result later. Defaults to false.'}}};
    }
    return {type: 'function', function: {name: encode(tool.name), description: tool.description, parameters}};
  });
  const history = context.messages.slice();
  for (let index = history.length - 2; index >= 0; index--) {
    const publication = history[index];
    const result = history[index + 1];
    if (!publication.teamConflictCallId || result.role !== 'toolResult' ||
        result.toolCallId !== publication.teamConflictCallId) continue;
    history.splice(index, 2, {...result, content: `${text(publication.content)}\n\n${text(result.content)}`});
  }
  const messages = history.map(message => {
    if (message.role === 'system') return {role: 'system', content: text(message.content)};
    if (message.role === 'toolResult') return {role: 'tool', tool_call_id: message.toolCallId, content: text(message.content)};
    if (message.role === 'assistant') {
      const calls = message.content.filter(block => block.type === 'toolCall').map(block => ({
        id: block.id, type: 'function', function: {
          name: encode(block.name),
          arguments: JSON.stringify(block.async && asyncFields.has(block.name) ?
            {...block.arguments, [asyncFields.get(block.name)]: true} : block.arguments)}
      }));
      const reasoning = message.content.filter(block => block.type === 'thinking')
        .map(block => block.thinking ?? '').join('');
      const reasoningProvider = /deepseek/i.test(settings.provider_id) ||
        /deepseek/i.test(settings.model) ||
        new URL(settings.base_url).hostname === 'api.deepseek.com';
      const effectiveReasoning = reasoning.trim()
        ? reasoning
        : (message.teamAsyncEnvelope ? '（接收后台工具回执）' : (calls.length ? '.' : ''));
      return {role: 'assistant', content: text(message.content) || null,
        ...(reasoningProvider && effectiveReasoning ? {reasoning_content: effectiveReasoning} : {}),
        ...(calls.length ? {tool_calls: calls} : {})};
    }
    return {role: 'user', content: text(message.content)};
  });
  const reasoningItems = usesResponses(settings) ? responseReasoning(settings, history) : undefined;
  const names = new Map([...toolMap.keys()].map(name => [encode(name), name]));
  return {names, asyncFields, reasoningItems, request: {model: settings.model, messages, max_tokens: settings.max_output, stream: false,
    ...reasoningRequest(settings),
    ...(tools.length ? {tools} : {})}};
}

export function wireRequest(settings, context, backgroundTools) {
  const {request, reasoningItems} = requestContext(settings, context, backgroundTools);
  return usesResponses(settings) ? responsesRequest(settings, request, reasoningItems) : request;
}

const inputTokens = wire => Math.ceil(Buffer.byteLength(JSON.stringify([wire.input ?? wire.messages, wire.tools])) / 4);

export const estimateRequestInput = (settings, context, backgroundTools) =>
  inputTokens(wireRequest(settings, context, backgroundTools));

const usesResponses = settings => (settings.api ?? DEFAULT_PROVIDER_API) === 'openai-responses';

function responseReasoning(settings, messages) {
  return new Map(messages.flatMap((message, index) =>
    message.role === 'assistant' && message.api === 'openai-responses' &&
    message.provider === settings.provider_id && message.model === settings.model && message.responsesReasoning?.length
      ? [[index, message.responsesReasoning]] : []));
}

export function assistant(settings, message = {}, stopReason = 'stop', names = new Map(), asyncFields = new Map()) {
  const content = [];
  // 部分 provider（deepseek-reasoner 等）会返回思考内容；保留成 thinking 块供上下文查看展示。
  const reasoning = message.reasoning_content ?? message.reasoning;
  if (typeof reasoning === 'string' && reasoning.trim()) {
    content.push({type: 'thinking', thinking: String(reasoning)});
  }
  if (message.content) content.push({type: 'text', text: String(message.content)});
  if (stopReason === 'length' && message.tool_calls?.length) {
    const error = new HarnessError('truncated_tool_call', '模型达到输出上限，整批工具未执行');
    error.toolName = names.get(message.tool_calls[0]?.function?.name);
    throw error;
  }
  for (const call of message.tool_calls || []) {
    ensure(names.has(call.function?.name), 'unknown_tool', 'provider回调了未声明的工具名称');
    const name = names.get(call.function.name);
    const invalid = () => Object.assign(
      new HarnessError('malformed_tool_arguments', `${name} 的工具参数须为 JSON 对象字符串，整批工具未执行`),
      {toolName: name});
    if (typeof call.function.arguments !== 'string') throw invalid();
    let args;
    try { args = JSON.parse(call.function.arguments); } catch { throw invalid(); }
    if (!args || typeof args !== 'object' || Array.isArray(args)) throw invalid();
    if (call.async !== undefined && typeof call.async !== 'boolean') throw invalid();
    const field = asyncFields.get(name);
    const flag = field && args[field];
    if (flag !== undefined && (typeof flag !== 'boolean' || (call.async !== undefined && flag !== call.async))) throw invalid();
    if (call.async === true && !field) throw invalid();
    if (field) delete args[field];
    content.push({type: 'toolCall', id: call.id, name, arguments: args,
      ...(call.async === true || flag === true ? {async: true} : {})});
  }
  return {role: 'assistant', content, api: settings.api ?? DEFAULT_PROVIDER_API, provider: settings.provider_id, model: settings.model,
    stopReason: content.some(block => block.type === 'toolCall') ? 'toolUse' : stopReason,
    usage: {input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
      cost: {input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0}}, timestamp: Date.now()};
}

async function* sseFrames(response, signal) {
  const invalid = () => new HarnessError('response', '无效或不完整的模型响应流');
  if (!response.body || !/^text\/event-stream(?:\s*;|$)/i.test(response.headers.get('content-type') ?? '')) {
    throw invalid();
  }
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  const cancel = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener('abort', cancel, {once: true});
  let pending = '';
  let lines = [];
  let received = 0;
  try {
    for (;;) {
      signal.throwIfAborted();
      const chunk = await providerTransport(() => reader.read(), signal);
      signal.throwIfAborted();
      if (chunk.done) return;
      received += chunk.value.length;
      if (received > 8 * 1024 * 1024) throw invalid();
      pending += chunk.value;
      let boundary;
      while ((boundary = pending.indexOf('\n')) !== -1) {
        const line = pending.slice(0, boundary).replace(/\r$/, '');
        pending = pending.slice(boundary + 1);
        if (line.startsWith('data:')) lines.push(line.slice(5).replace(/^ /, ''));
        if (line !== '' || !lines.length) continue;
        const data = lines.join('\n');
        lines = [];
        yield data;
      }
    }
  } finally {
    signal.removeEventListener('abort', cancel);
    cancel();
    reader.releaseLock();
  }
}

async function providerTransport(request, signal) {
  try {
    return await request();
  } catch (cause) {
    signal.throwIfAborted();
    if (cause instanceof SyntaxError) throw new HarnessError('response', '无效的模型响应 JSON');
    throw new HarnessError('provider_transport_error', '模型供应商连接失败或中断', {cause});
  }
}

async function streamedChoice(frames, onPartial, onProgress) {
  const invalid = () => new HarnessError('response', '无效或不完整的 Chat Completions 流');
  const calls = new Map();
  let content = '';
  let reasoning = '';
  let finishReason;
  function frame(data) {
    if (data === '[DONE]') return true;
    let payload;
    try { payload = JSON.parse(data); } catch { throw invalid(); }
    if (payload?.error && typeof payload.error === 'object') {
      throw providerRejection(payload.error);
    }
    if (!Array.isArray(payload?.choices) || payload.choices.length > 1) throw invalid();
    if (!payload.choices.length) return false;
    const choice = payload.choices[0];
    if (choice?.index !== 0 || finishReason || !choice.delta || typeof choice.delta !== 'object') throw invalid();
    const delta = choice.delta;
    const thought = delta.reasoning_content ?? delta.reasoning;
    if (thought != null) {
      if (typeof thought !== 'string') throw invalid();
      reasoning += thought;
    }
    if (delta.content != null) {
      if (typeof delta.content !== 'string') throw invalid();
      content += delta.content;
    }
    if (delta.tool_calls !== undefined && !Array.isArray(delta.tool_calls)) throw invalid();
    for (const fragment of delta.tool_calls ?? []) {
      if (!Number.isSafeInteger(fragment?.index) || fragment.index < 0 || fragment.index >= 128) throw invalid();
      const call = calls.get(fragment.index) ?? {id: '', function: {name: '', arguments: ''}};
      if (fragment.async !== undefined) {
        if (typeof fragment.async !== 'boolean' || (call.async !== undefined && call.async !== fragment.async)) throw invalid();
        call.async = fragment.async;
      }
      for (const [target, field, value] of [[call, 'id', fragment.id],
        [call.function, 'name', fragment.function?.name], [call.function, 'arguments', fragment.function?.arguments]]) {
        if (value === undefined) continue;
        if (typeof value !== 'string') throw invalid();
        target[field] += value;
      }
      calls.set(fragment.index, call);
    }
    if (choice.finish_reason != null) {
      if (!['stop', 'tool_calls', 'length'].includes(choice.finish_reason)) throw invalid();
      finishReason = choice.finish_reason;
    }
    if (thought || delta.content || delta.tool_calls?.length || finishReason) onProgress();
    onPartial?.({content, reasoning_content: reasoning, tool_calls: [...calls.values()]}, Boolean(finishReason));
    return false;
  }
  for await (const data of frames) {
    if (!frame(data)) continue;
    if (!finishReason || (finishReason === 'tool_calls' && !calls.size) ||
      (finishReason === 'stop' && calls.size)) throw invalid();
    const toolCalls = [...calls.entries()].sort(([left], [right]) => left - right).map(([position, call], index) => {
      if (position !== index || (finishReason !== 'length' && (!call.id || !call.function.name))) throw invalid();
      return call;
    });
    if (finishReason !== 'length' && new Set(toolCalls.map(call => call.id)).size !== toolCalls.length) throw invalid();
    return {finish_reason: finishReason, message: {content, reasoning_content: reasoning, tool_calls: toolCalls}};
  }
  throw invalid();
}

function providerDetail(error, key) {
  const details = [];
  function collect(cause) {
    if (!cause || details.length >= 12) return;
    if (!(cause instanceof Error)) {
      details.push(typeof cause === 'string' ? cause : JSON.stringify(cause));
      return;
    }
    details.push([cause.name, cause.code, cause.message].filter(Boolean).join(': '));
    collect(cause.cause);
    if (Array.isArray(cause.errors)) for (const child of cause.errors) collect(child);
  }
  collect(error.cause);
  return redact((details.join('\n') || error.message).replaceAll(key, '[REDACTED]'))
    .replace(/((?:api[_-]?key|access_token|password|authorization)["']?\s*[:=]\s*["']?)(?:Bearer\s+)?[^"'\s&,}]+/gi, '$1[REDACTED]');
}

export async function complete(settings, context, signal, transport, {stream = false, summary = false, beforeSend,
  onProviderResponse, onProviderPartial, onProviderError, backgroundTools} = {}) {
  ensure(transport || settings.network, 'network_denied', '默认禁止真实网络；需授权后显式配置 network');
  const key = transport ? 'injected-test-key' : resolveCredential(settings);
  ensure(key, 'missing_key', '服务端缺少所引用的模型凭据');
  const {request, names, asyncFields, reasoningItems} = requestContext(settings, context, backgroundTools);
  const responses = usesResponses(settings);
  request.stream = stream;
  const wire = responses ? responsesRequest(settings, request, reasoningItems) : request;
  const available = settings.context_window === undefined ? Infinity : settings.context_window - inputTokens(wire);
  const capacity = Math.min(request.max_tokens, available);
  ensure(capacity > 0 && (summary || request.max_tokens <= available), 'context_limit', '请求与预留输出超过模型上下文窗口');
  const budget = summary
    ? {maxOutput: Math.ceil(capacity / 2), retryOutput: capacity}
    : {maxOutput: request.max_tokens,
      retryOutput: Math.min(request.max_tokens * 2, available, settings.length_retry_max_output ?? request.max_tokens)};
  const endpoint = settings.base_url.replace(/\/+$/, '') + (responses ? '/responses' : '/chat/completions');
  const retries = settings.retries ?? 5;
  let choice;
  for (let attempt = 0; ; attempt++) {
    signal?.throwIfAborted();
    try {
      choice = await requestAttempt(settings, signal, transport, {endpoint, key, wire, responses, budget,
        stream, beforeSend, onProviderResponse, onProviderPartial});
      break;
    } catch (error) {
      signal?.throwIfAborted();
      if (!/^(provider_transport_error|provider_timeout|provider_in_band_error|http_\d+|response)$/.test(error.code)) throw error;
      const detail = providerDetail(error, key);
      const invalidHistory = responses && /\binvalid_encrypted_content\b/.test(detail);
      const retryable = !invalidHistory && (['provider_transport_error', 'provider_timeout', 'http_408', 'http_502', 'http_503', 'http_504'].includes(error.code)
        || (stream && ['http_429', 'http_500'].includes(error.code))
        || (error.missingTerminal && attempt === 0));
      const wait = retryable && attempt < retries ? Math.min(30000, 1000 * 2 ** attempt) : 0;
      onProviderError?.({code: error.code, detail, attempt: attempt + 1, retries, wait});
      if (!wait) {
        Object.defineProperty(error, 'providerDetail', {value: detail, configurable: true});
        throw error;
      }
      await delay(wait, undefined, {signal});
    }
  }
  const result = assistant(settings, choice.message, choice.finish_reason === 'length' ? 'length' : 'stop', names, asyncFields);
  if (choice.reasoningItems?.length) result.responsesReasoning = choice.reasoningItems;
  const usage = choice.providerUsage;
  const valid = value => Number.isSafeInteger(value) && value >= 0;
  result.usageKnown = Boolean(usage && valid(usage.prompt_tokens) && valid(usage.completion_tokens));
  if (result.usageKnown) {
    const cached = usage.prompt_tokens_details?.cached_tokens ?? usage.prompt_cache_hit_tokens ?? 0;
    const cacheRead = valid(cached) ? Math.min(cached, usage.prompt_tokens) : 0;
    result.usage = {...result.usage, input: usage.prompt_tokens - cacheRead,
      output: usage.completion_tokens, cacheRead,
      totalTokens: usage.prompt_tokens + usage.completion_tokens};
  }
  return result;
}

async function errorPreview(response) {
  const limit = 16384;
  if (!response.body?.getReader) return (await response.text?.() ?? '').slice(0, limit);
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let text = '';
  try {
    while (text.length < limit) {
      const {done, value} = await reader.read();
      if (done) return text + decoder.decode();
      text += decoder.decode(value.subarray(0, limit * 4), {stream: true});
    }
    return text.slice(0, limit);
  } finally {
    void reader.cancel().catch(() => {});
  }
}

async function requestAttempt(settings, signal, transport, {endpoint, key, wire, responses, budget,
  stream, beforeSend, onProviderResponse, onProviderPartial}) {
  const timeout = new AbortController();
  const expire = message => timeout.abort(new DOMException(message, 'TimeoutError'));
  const total = settings.timeout_ms * (stream ? 3 : 1);
  let remaining = total;
  let idle;
  let deadline;
  const combined = signal ? AbortSignal.any([signal, timeout.signal]) : timeout.signal;
  const send = async () => {
    combined.throwIfAborted();
    await beforeSend?.();
    combined.throwIfAborted();
    if (remaining <= 0) expire(`模型请求超时 ${total} ms`);
    combined.throwIfAborted();
    const started = performance.now();
    if (stream) idle = setTimeout(expire, settings.timeout_ms, `模型请求无进展 ${settings.timeout_ms} ms`);
    deadline = setTimeout(expire, remaining, stream ? `模型请求总时长达到 ${total} ms` : `模型请求超时 ${total} ms`);
    try {
      return await receive();
    } finally {
      remaining -= performance.now() - started;
      clearTimeout(idle);
      clearTimeout(deadline);
    }
  };
  const receive = async () => {
    const body = JSON.stringify({...wire, [responses ? 'max_output_tokens' : 'max_tokens']: budget.maxOutput});
    combined.throwIfAborted();
    const response = await providerTransport(() => (transport || fetch)(endpoint, {
      ...(!transport && {dispatcher: providerDispatcher}),
      method: 'POST', headers: {'Content-Type': 'application/json', Authorization: `Bearer ${key}`},
      body, signal: combined, redirect: 'error'
    }), combined);
    if (!transport) onProviderResponse?.(response.status);
    if (!response.ok) {
      let text = '';
      try {
        text = await errorPreview(response);
      } catch (cause) {
        combined.throwIfAborted();
        text = cause.message;
      }
      const error = new HarnessError(`http_${response.status}`, `provider HTTP ${response.status}；响应正文未写入日志`,
        {cause: [response.statusText, text].filter(Boolean).join('\n')});
      if (settings.compaction?.enabled && [400, 413, 422].includes(response.status)) {
        const {isContextOverflow} = await pi();
        error.contextOverflow = isContextOverflow({stopReason: 'error', provider: settings.provider_id,
          errorMessage: text.slice(0, 16384)});
      }
      throw error;
    }
    if (stream) return (responses ? streamedResponses : streamedChoice)(
      sseFrames(response, combined), onProviderPartial?.(), () => idle.refresh());
    const reply = await providerTransport(() => response.json(), combined);
    combined.throwIfAborted();
    if (responses) return responsesChoice(reply);
    if (reply?.error && typeof reply.error === 'object') {
      throw providerRejection(reply.error);
    }
    ensure(reply.choices?.[0]?.message, 'response', '缺少 choices[0].message');
    return {...reply.choices[0], providerUsage: reply.usage};
  };
  try {
    const first = await send();
    if (first.finish_reason === 'length' && budget.retryOutput > budget.maxOutput) {
      budget.maxOutput = budget.retryOutput;
      return await send();
    }
    return first;
  } catch (error) {
    if (timeout.signal.aborted && combined.reason === timeout.signal.reason) {
      throw new HarnessError('provider_timeout', `${timeout.signal.reason.message}，未执行本次响应中的工具`);
    }
    throw error;
  }
}
