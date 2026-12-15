import {createHash} from 'node:crypto';
import {pi} from './pi.mjs';
import {reasoningRequest} from './reasoning.mjs';
import {ensure, HarnessError, resolveCredential} from './config.mjs';

const text = content => typeof content === 'string' ? content :
  (content || []).filter(block => block.type === 'text').map(block => block.text).join('\n');

function requestContext(settings, context) {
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
  const messages = context.messages.map(message => {
    if (message.role === 'system') return {role: 'system', content: text(message.content)};
    if (message.role === 'toolResult') return {role: 'tool', tool_call_id: message.toolCallId, content: text(message.content)};
    if (message.role === 'assistant') {
      const calls = message.content.filter(block => block.type === 'toolCall').map(block => ({
        id: block.id, type: 'function', function: {name: encode(block.name), arguments: JSON.stringify(block.arguments)}
      }));
      const reasoning = message.content.filter(block => block.type === 'thinking')
        .map(block => block.thinking ?? '').join('');
      const reasoningProvider = /deepseek/i.test(settings.provider_id) ||
        new URL(settings.base_url).hostname === 'api.deepseek.com';
      return {role: 'assistant', content: text(message.content) || null,
        ...(reasoningProvider && reasoning ? {reasoning_content: reasoning} : {}),
        ...(calls.length ? {tool_calls: calls} : {})};
    }
    return {role: 'user', content: text(message.content)};
  });
  const tools = [...toolMap.values()].map(tool => ({type: 'function',
    function: {name: encode(tool.name), description: tool.description, parameters: tool.parameters}}));
  const names = new Map([...toolMap.keys()].map(name => [encode(name), name]));
  return {names, request: {model: settings.model, messages, max_tokens: settings.max_output, stream: false,
    ...reasoningRequest(settings),
    ...(tools.length ? {tools} : {})}};
}

export function wireRequest(settings, context) {
  return requestContext(settings, context).request;
}

export function assistant(settings, message = {}, stopReason = 'stop', names = new Map()) {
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
    content.push({type: 'toolCall', id: call.id, name, arguments: args});
  }
  return {role: 'assistant', content, api: settings.api, provider: settings.provider_id, model: settings.model,
    stopReason: content.some(block => block.type === 'toolCall') ? 'toolUse' : stopReason,
    usage: {input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
      cost: {input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0}}, timestamp: Date.now()};
}

async function streamedChoice(response, signal) {
  const invalid = () => new HarnessError('response', '无效或不完整的 Chat Completions 流');
  if (!response.body || !/^text\/event-stream(?:\s*;|$)/i.test(response.headers.get('content-type') ?? '')) {
    throw invalid();
  }
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  const calls = new Map();
  let content = '';
  let finishReason;
  let pending = '';
  let lines = [];
  let received = 0;
  function frame(data) {
    if (data === '[DONE]') return true;
    let payload;
    try { payload = JSON.parse(data); } catch { throw invalid(); }
    if (!Array.isArray(payload?.choices) || payload.choices.length > 1) throw invalid();
    if (!payload.choices.length) return false;
    const choice = payload.choices[0];
    if (choice?.index !== 0 || finishReason || !choice.delta || typeof choice.delta !== 'object') throw invalid();
    const delta = choice.delta;
    if (delta.content != null) {
      if (typeof delta.content !== 'string') throw invalid();
      content += delta.content;
    }
    if (delta.tool_calls !== undefined && !Array.isArray(delta.tool_calls)) throw invalid();
    for (const fragment of delta.tool_calls ?? []) {
      if (!Number.isSafeInteger(fragment?.index) || fragment.index < 0 || fragment.index >= 128) throw invalid();
      const call = calls.get(fragment.index) ?? {id: '', function: {name: '', arguments: ''}};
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
    return false;
  }
  try {
    for (;;) {
      signal.throwIfAborted();
      const chunk = await reader.read();
      signal.throwIfAborted();
      if (chunk.done) throw invalid();
      received += chunk.value.length;
      if (received > 8 * 1024 * 1024) throw invalid();
      pending += chunk.value;
      let boundary;
      while ((boundary = pending.indexOf('\n')) !== -1) {
        const line = pending.slice(0, boundary).replace(/\r$/, '');
        pending = pending.slice(boundary + 1);
        if (line.startsWith('data:')) lines.push(line.slice(5).replace(/^ /, ''));
        if (line !== '' || !lines.length) continue;
        const done = frame(lines.join('\n'));
        lines = [];
        if (!done) continue;
        if (!finishReason || (finishReason === 'tool_calls' && !calls.size) ||
          (finishReason === 'stop' && calls.size)) throw invalid();
        const toolCalls = [...calls.entries()].sort(([left], [right]) => left - right).map((entry, index) => {
          const [position, call] = entry;
          if (position !== index || (finishReason !== 'length' && (!call.id || !call.function.name))) throw invalid();
          return call;
        });
        if (finishReason !== 'length' && new Set(toolCalls.map(call => call.id)).size !== toolCalls.length) throw invalid();
        return {finish_reason: finishReason, message: {content, tool_calls: toolCalls}};
      }
    }
  } finally {
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

export async function complete(settings, context, signal, transport, {workspaceRole, stream = false, beforeSend, onProviderResponse} = {}) {
  ensure(transport || settings.network, 'network_denied', '默认禁止真实网络；需授权后显式配置 network');
  const key = transport ? 'injected-test-key' : resolveCredential(settings);
  ensure(key, 'missing_key', '服务端缺少所引用的模型凭据');
  const timeout = AbortSignal.timeout(settings.timeout_ms);
  const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const {request, names} = requestContext(settings, context);
  request.stream = stream;
  if (workspaceRole !== undefined) {
    ensure(typeof workspaceRole?.content === 'string' && typeof workspaceRole.assertCurrent === 'function' &&
      Buffer.byteLength(workspaceRole.content) <= 30_000, 'workspace_role_denied', '工作区角色文件披露不可用');
    const firstUser = request.messages.findIndex(message => message.role !== 'system');
    request.messages.splice(firstUser < 0 ? request.messages.length : firstUser, 0,
      {role: 'user', content: `[Workspace role prompt]\n${workspaceRole.content}`});
    ensure(JSON.stringify(request.messages).length <= settings.max_context_chars,
      'context_limit', '含工作区角色文件的上下文超过限制');
  }
  if (settings.context_window !== undefined) {
    // Approximate token budget; retain the provider's authoritative limit.
    const bytes = Buffer.byteLength(JSON.stringify([request.messages, request.tools]));
    ensure(Math.ceil(bytes / 4) + request.max_tokens <= settings.context_window,
      'context_limit', '请求与预留输出超过模型上下文窗口');
  }
  const retryOutput = Math.min(request.max_tokens * 2, settings.length_retry_max_output ?? request.max_tokens);
  const endpoint = settings.base_url.replace(/\/$/, '') + '/chat/completions';
  const send = async maxOutput => {
    const body = JSON.stringify({...request, max_tokens: maxOutput});
    combined.throwIfAborted();
    await beforeSend?.();
    combined.throwIfAborted();
    if (workspaceRole !== undefined) {
      ensure(workspaceRole.assertCurrent({endpoint, model: request.model, providerId: settings.provider_id}) === true,
        'workspace_role_denied', '工作区角色文件披露不可用');
      combined.throwIfAborted();
    }
    const response = await (transport || fetch)(endpoint, {
      method: 'POST', headers: {'Content-Type': 'application/json', Authorization: `Bearer ${key}`},
      body, signal: combined, redirect: 'error'
    });
    if (!transport) onProviderResponse?.(response.status);
    if (!response.ok) {
      const error = new HarnessError(`http_${response.status}`, `provider HTTP ${response.status}；响应正文未写入日志`);
      if (settings.compaction?.enabled && [400, 413, 422].includes(response.status)) {
        // 正文仅用于 Pi 原生分类，不挂到异常、日志或持久记录上。
        const {isContextOverflow} = await pi();
        const body = typeof response.text === 'function' ? await response.text() : '';
        error.contextOverflow = isContextOverflow({stopReason: 'error', provider: settings.provider_id,
          errorMessage: body.slice(0, 16384)});
      }
      throw error;
    }
    if (stream) return streamedChoice(response, combined);
    const reply = await response.json();
    combined.throwIfAborted();
    ensure(reply.choices?.[0]?.message, 'response', '缺少 choices[0].message');
    return {...reply.choices[0], providerUsage: reply.usage};
  };
  let choice = await send(request.max_tokens);
  if (choice.finish_reason === 'length' && retryOutput > request.max_tokens) {
    choice = await send(retryOutput);
  }
  const result = assistant(settings, choice.message, choice.finish_reason === 'length' ? 'length' : 'stop', names);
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
