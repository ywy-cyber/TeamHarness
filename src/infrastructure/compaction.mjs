import {piCompaction} from './pi.mjs';
import {complete} from './provider.mjs';
import {ensure} from './config.mjs';

/** 只做宿主协议适配；切分、摘要提示词、迭代摘要与文件追踪由 Pi 1.7.0 实现。 */
export async function compactEntries(settings, entries, {transport, signal, instructions,
  beforeSend, streamProvider = false, onProviderError, acceptCut = () => true,
  reserveTokens = 16384, keepRecentTokens = 20000, minimumKeepTokens = 0, contextWindow = 65536} = {}) {
  const implementation = await piCompaction();
  const options = {enabled: true, reserveTokens, keepRecentTokens: Math.max(keepRecentTokens, minimumKeepTokens)};
  let preparation = implementation.prepareCompaction(entries, options);
  // 供应商用量包含协议/工具等开销，可能超阈值而文本估算仍低于保留量。
  // 仅缩小保留预算，切点与工具配对始终交给Pi，不自行截断消息。
  while (!preparation && options.keepRecentTokens > minimumKeepTokens) {
    options.keepRecentTokens = Math.max(minimumKeepTokens, Math.floor(options.keepRecentTokens / 2));
    preparation = implementation.prepareCompaction(entries, options);
  }
  if (!preparation || !acceptCut(preparation.firstKeptEntryId)) return null;
  const model = {id: settings.model, name: settings.model, provider: settings.provider_id,
    api: 'openai-completions', baseUrl: settings.base_url, reasoning: false,
    input: ['text'], contextWindow, maxTokens: settings.max_output,
    cost: {input: 0, output: 0, cacheRead: 0, cacheWrite: 0}};
  const stream = (_model, context, requestOptions) => ({
    result: async () => {
      ensure(requestOptions.cacheRetention === 'none', 'compaction', '摘要请求必须禁用缓存写入');
      if (signal?.aborted) throw signal.reason ?? new Error('压缩已取消');
      const messages = context.systemPrompt
        ? [{role: 'system', content: context.systemPrompt}, ...context.messages] : context.messages;
      const response = await complete(settings, {...context, messages}, signal, transport,
        {summary: true, beforeSend, stream: streamProvider, onProviderError});
      ensure(response.stopReason !== 'length', 'compaction_length', '摘要达到输出上限，未保存');
      ensure(response.stopReason === 'stop', 'compaction', '摘要未正常结束，未保存');
      ensure(response.content.some(block => block.type === 'text' && block.text?.trim()),
        'compaction_empty', '摘要为空，未保存');
      return response;
    },
  });
  const result = await implementation.compact(preparation, model, undefined, undefined,
    instructions, signal, 'off', stream);
  ensure(result.summary?.trim(), 'compaction_empty', '摘要为空，未保存');
  return result;
}
