import {registerHooks} from 'node:module';

registerHooks({
  load(url, context, next) {
    if (!url.endsWith('/team-runtime-host/chat-tools.mjs')) return next(url, context);
    const original = `${url}?original`;
    return {format: 'module', shortCircuit: true, source: `
      import {setTimeout as delay} from 'node:timers/promises';
      import {chatTools as base} from ${JSON.stringify(original)};
      export * from ${JSON.stringify(original)};
      export function chatTools(options) {
        return [...base(options), ...['custom_delay', 'custom.delay', '自定义校验'].map(name => ({
          name, description: 'Unmodified custom test tool',
          parameters: {type: 'object', properties: {marker: {type: 'string'}},
            required: ['marker'], additionalProperties: false},
          async execute(_callId, {marker}, signal) {
            await delay(1500, undefined, {signal});
            const content = [{type: 'text', text: marker}];
            return marker === 'G162_MODE_asynccustomerror'
              ? {content, details: {code: 'not_found'}, isError: true}
              : {content, details: {ok: true}};
          },
        }))];
      }
    `};
  },
});
