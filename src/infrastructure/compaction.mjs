import {piCompaction} from './pi.mjs';
import {complete} from './provider.mjs';
import {ensure} from './config.mjs';

/** 只做宿主协议适配；切分、摘要提示词、迭代摘要与文件追踪由 Pi 1.7.0 实现。 */
export async function compactEntries(settings, entries, {transport, signal, instructions,
  reserveTokens = 16384, keepRecentTokens = 20000, contextWindow = 65536} = {}) {
  const implementation = await piCompaction();
  const options = {enabled: true, reserveTokens, keepRecentTokens};
  let preparation = implementation.prepareCompaction(entries, options);
  // 供应商用量包含协议/工具等开销，可能超阈值而文本估算仍低于保留量。
  // 仅缩小保留预算，切点与工具配对始终交给Pi，不自行截断消息。
  while (!preparation && options.keepRecentTokens > 0) {
    options.keepRecentTokens = Math.floor(options.keepRecentTokens / 2);
    preparation = implementation.prepareCompaction(entries, options);
  }
  if (!preparation) return null;
  const model = {id: settings.model, name: settings.model, provider: settings.provider_id,
    api: 'openai-completions', baseUrl: settings.base_url, reasoning: false,
    input: ['text'], contextWindow, maxTokens: settings.max_output,
    cost: {input: 0, output: 0, cacheRead: 0, cacheWrite: 0}};
  const stream = (_model, context, requestOptions) => ({
    result: async () => {
      ensure(requestOptions.cacheRetention === 'none', 'compaction', '摘要请求必须禁用缓存写入');
      if (signal?.aborted) throw signal.reason ?? new Error('压缩已取消');
      const response = await complete(settings, context, signal, transport);
      ensure(response.stopReason !== 'toolUse', 'compaction', '摘要请求不能调用工具');
      ensure(response.content.some(block => block.type === 'text' && block.text?.trim()),
        'compaction', '摘要为空，未保存');
      return response;
    },
  });
  const result = await implementation.compact(preparation, model, undefined, undefined,
    instructions, signal, 'off', stream);
  ensure(result.summary?.trim(), 'compaction', '摘要为空，未保存');
  return result;
}
