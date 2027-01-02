import assert from 'node:assert/strict';
import test from 'node:test';
import {runAgent} from '../src/application/agent.mjs';
import {redactHistoryEntry, resolveCredential, resolveProfile} from '../src/infrastructure/config.mjs';
import {complete, wireRequest} from '../src/infrastructure/provider.mjs';
import {responsesChoice} from '../src/infrastructure/responses.mjs';
import {asyncTools} from '../src/prototypes/team-runtime-host/async-tools.mjs';
import {settingsFor} from './fixtures/chat-completions.mjs';

const chat = settingsFor(process.cwd());
const {provider_id, base_url, credential_ref, network, api: chatApi, ...modelSettings} = chat;
const document = {providers: {gateway: {provider_id, base_url, credential_ref, network}}, profiles: {
  first: {...modelSettings, provider: 'gateway'}, second: {...modelSettings, provider: 'gateway', model: 'second'},
}};
const settings = resolveProfile(document, 'first');
const plain = {messages: [{role: 'user', content: 'fixture'}]};
const fn = (name = 'echo', call_id = 'call_echo', args = '{"value":"ok"}') => ({
  type: 'function_call', id: 'fc_transport_id', call_id, name, arguments: args, status: 'completed',
});
const reply = (output, more) => ({status: 'completed', output, ...more});
const text = value => ({type: 'message', role: 'assistant', content: [{type: 'output_text', text: value}]});
test('DeepSeek reasoning content without summary accepts text and tool replies', () => {
  const item = {type: 'reasoning', content: [{type: 'reasoning_text', text: 'fixture'}]};
  const choice = responsesChoice(reply([item, text('ok'), fn()]));
  assert.equal(choice.message.content, 'ok');
  assert.equal(choice.message.reasoning_content, 'fixture');
  assert.equal(choice.message.tool_calls[0].function.name, 'echo');
  const withEmptySummary = responsesChoice(reply([{...item, id: 'rs_ds', summary: [], encrypted_content: 'ds-0'}, text('ok')]));
  assert.equal(withEmptySummary.message.reasoning_content, 'fixture');
  assert.deepEqual(withEmptySummary.reasoningItems, [{type: 'reasoning', id: 'rs_ds', summary: [],
    content: [{type: 'reasoning_text', text: 'fixture'}], encrypted_content: 'ds-0'}]);
  const asyncReceipt = wireRequest({...settings, model: 'deepseek-flash'}, {
    messages: [
      {role: 'user', content: 'start'},
      {role: 'assistant', teamAsyncEnvelope: true, content: [{type: 'toolCall', id: 'th-result-1-1', name: 'echo', arguments: {async_result_for: '1-1'}}]},
      {role: 'toolResult', toolCallId: 'th-result-1-1', content: 'done'},
      {role: 'assistant', content: [{type: 'toolCall', id: 'call_zero_think', name: 'echo', arguments: {value: 'next'}}]},
      {role: 'toolResult', toolCallId: 'call_zero_think', content: 'next-ok'},
    ],
  });
  assert.deepEqual(asyncReceipt.input.slice(1), [
    {type: 'reasoning', content: [{type: 'reasoning_text', text: '（接收后台工具回执）'}]},
    {type: 'function_call', call_id: 'th-result-1-1', name: 'echo', arguments: '{"async_result_for":"1-1"}'},
    {type: 'function_call_output', call_id: 'th-result-1-1', output: 'done'},
    {type: 'reasoning', content: [{type: 'reasoning_text', text: '.'}]},
    {type: 'function_call', call_id: 'call_zero_think', name: 'echo', arguments: '{"value":"next"}'},
    {type: 'function_call_output', call_id: 'call_zero_think', output: 'next-ok'},
  ]);
  assert.throws(() => responsesChoice(reply([{...item, content: [{type: 'output_text', text: 'bad'}]}])), {code: 'response'});
});
const frames = (...events) => new Response(events.map(event => `data: ${JSON.stringify(event)}\r\n\r\n`).join(''),
  {headers: {'content-type': 'text/event-stream'}});
const completed = (...output) => ({type: 'response.completed', response: reply(output)});

for (const [model, correct, expected] of [['deepseek-flash', true, 3], ['deepseek-flash', false, 2], ['gpt-6.1-sol', false, 1]]) {
  test(`${model} malformed batch: ${correct ? 'correct once' : 'bounded failure'}`, async () => {
    const executed = [];
    const requests = [];
    let admissions = 0;
    const result = await runAgent({...settings, model}, 'fixture', {
      streamProvider: true,
      beforeModel: () => { admissions++; },
      tools: [{name: 'echo', description: 'Echo', parameters: {type: 'object'},
        async execute(id) {
          executed.push(id);
          return {content: [{type: 'text', text: 'ok'}]};
        }}],
      transport: async (_url, request) => {
        requests.push(JSON.parse(request.body).input);
        if (requests.length === 1 || !correct) {
          return frames(completed(fn(), fn('echo', 'broken', '{"private-marker":')));
        }
        return requests.length === 2 ? frames(completed(fn('echo', 'fixed'))) : frames(completed(text('done')));
      },
    });
    assert.equal(requests.length, expected);
    assert.equal(admissions, expected);
    assert.deepEqual(executed, correct ? ['fixed'] : []);
    assert.equal(result.status, correct ? 'ended' : 'error');
    if (!correct) assert.match(result.error, /^malformed_tool_arguments:/);
    if (expected > 1) {
      assert.deepEqual(requests[1].slice(0, -1), requests[0]);
      assert.equal(requests[1].at(-1).role, 'user');
      assert.match(requests[1].at(-1).content, /echo.*均未执行.*JSON/);
    }
    assert.doesNotMatch(JSON.stringify(requests), /private-marker/);
    assert.doesNotMatch(JSON.stringify([result.messages, requests[2]]), /Harness 工具反馈|private-marker/);
  });
}

test('Responses history preserves opaque reasoning but never replays redacted items', () => {
  const marker = 'sk-' + 'x'.repeat(24);
  const opaque = `gAAAabcd${marker}==`;
  const item = encrypted_content => ({type: 'reasoning', id: 'rs_test', summary: [], encrypted_content});
  const entry = {type: 'message', message: {role: 'assistant', api: settings.api, provider: settings.provider_id,
    model: settings.model, content: [{type: 'text', text: marker}],
    responsesReasoning: [item(opaque), item('gAAAabcd[REDACTED]==')]}};
  const clean = redactHistoryEntry(entry);
  assert.equal(clean.message.content[0].text, '[REDACTED]');
  assert.deepEqual(wireRequest(settings, {messages: [clean.message]}).input,
    [item(opaque), {role: 'assistant', content: '[REDACTED]'}]);
  process.env.HARNESS_TEST_OPAQUE_SECRET = marker;
  try {
    resolveCredential({...settings, credential_ref: 'env:HARNESS_TEST_OPAQUE_SECRET'});
    assert.ok(!JSON.stringify(redactHistoryEntry(entry)).includes(marker));
  } finally {
    delete process.env.HARNESS_TEST_OPAQUE_SECRET;
  }
});

test('nested invalid_encrypted_content is not a transient gateway failure', async () => {
  const failure = {error: {message: JSON.stringify({error: {code: 'invalid_encrypted_content'}})}};
  let attempts = 0;
  await assert.rejects(complete({...settings, retries: 1}, plain, undefined, async () => {
    attempts++;
    return Response.json(failure, {status: 502});
  }), {code: 'http_502'});
  assert.equal(attempts, 1);
});

test('Responses retries a missing terminal event once without acting on partial calls', async () => {
  let attempts = 0;
  const result = await complete({...settings, retries: 5}, plain, undefined, async () =>
    ++attempts === 1 ? frames({type: 'response.output_item.added', item: fn()}) :
      frames(completed(text('ok'))), {stream: true});
  assert.equal(attempts, 2);
  assert.deepEqual(result.content, [{type: 'text', text: 'ok'}]);
});

test('all models inherit the provider protocol; only the provider may override it', () => {
  assert.equal(settings.api, 'openai-responses');
  assert.equal(resolveProfile(document, 'second').api, 'openai-responses');
  const legacy = structuredClone(document);
  legacy.providers.gateway.api = chatApi;
  assert.equal(resolveProfile(legacy, 'first').api, 'openai-chat-completions');
  assert.equal(resolveProfile(legacy, 'second').api, 'openai-chat-completions');
  legacy.profiles.second.api = 'openai-responses';
  assert.throws(() => resolveProfile(legacy, 'second'), {code: 'config'});
  legacy.providers.gateway.api = 'unknown';
  assert.throws(() => resolveProfile(legacy, 'first'), {code: 'protocol'});
  assert.deepEqual(wireRequest({...settings, reasoning_effort: 'max'}, plain).reasoning,
    {effort: 'xhigh', summary: 'auto'});
});

test('failed broadcast resumes with the winning speech before the tool error', async () => {
  const requests = [];
  const result = await runAgent(settings, 'fixture', {
    tools: [{name: 'broadcast', description: 'Broadcast', parameters: {type: 'object'},
      async execute() {
        return {content: [{type: 'text', text: 'channel_conflict'}], details: {ok: false, channelMessage: 8}};
      }}],
    preloadNext: (wake, seq) => seq === 8 ? [{role: 'user', teamBroadcastSeq: 8, delivery: 'deferred',
      content: [{type: 'text', text: 'Deepseek #8'}]}] : [],
    transport: async (url, request) => {
      requests.push(JSON.parse(request.body).input);
      return Response.json(reply([requests.length === 1 ? fn('broadcast', 'call_luna', '{}') : text('done')]));
    },
  });
  assert.equal(result.status, 'ended', result.error);
  assert.equal(requests.length, 2);
  assert.deepEqual(requests[1].slice(-2), [
    {type: 'function_call', call_id: 'call_luna', name: 'broadcast', arguments: '{}'},
    {type: 'function_call_output', call_id: 'call_luna', output: 'Deepseek #8\n\nchannel_conflict'},
  ]);
});

test('replaying a persisted conflict keeps the batch together and later reasoning aligned', async () => {
  const reasoning = {type: 'reasoning', id: 'rs_after', encrypted_content: 'opaque', summary: []};
  const messages = [
    {role: 'assistant', content: ['broadcast', 'read'].map(name => ({type: 'toolCall', id: name, name, arguments: {}}))},
    {role: 'toolResult', toolCallId: 'broadcast', content: 'channel_conflict'},
    {role: 'toolResult', toolCallId: 'read', content: 'ok'},
    {role: 'user', teamConflictCallId: 'broadcast', content: 'winner'},
    {role: 'assistant', api: settings.api, provider: settings.provider_id, model: settings.model,
      responsesReasoning: [reasoning], content: [{type: 'text', text: 'next'}]},
  ];
  const original = structuredClone(messages);
  let input;
  await runAgent(settings, 'continue', {messages, transport: async (_, request) => {
    input = JSON.parse(request.body).input;
    return Response.json(reply([text('done')]));
  }});
  const start = input.findIndex(item => item.call_id === 'broadcast');
  assert.deepEqual(input.slice(start + 2, start + 6), [
    {type: 'function_call_output', call_id: 'read', output: 'ok'},
    {type: 'function_call_output', call_id: 'broadcast', output: 'winner\n\nchannel_conflict'},
    reasoning, {role: 'assistant', content: 'next'},
  ]);
  assert.deepEqual(messages, original);
});

test('Responses round-trips call_id, encrypted reasoning and usage without remote state', async () => {
  const reasoning = {type: 'reasoning', id: 'rs_test', summary: [{type: 'summary_text', text: 'summary'}],
    encrypted_content: 'opaque'};
  const executed = [];
  let requests = 0;
  const result = await runAgent(settings, 'fixture', {
    tools: [{name: 'echo', description: 'Echo', parameters: {type: 'object'},
      async execute(id, args) {
        executed.push([id, args]);
        return {content: [{type: 'text', text: args.value}]};
      }}],
    transport: async (url, request) => {
      assert.equal(url, `${base_url}/responses`);
      const body = JSON.parse(request.body);
      assert.equal(body.store, false);
      assert.equal(body.previous_response_id, undefined);
      assert.equal(body.messages, undefined);
      assert.equal(body.max_output_tokens, settings.max_output);
      assert.equal(body.tools[0].name, 'echo');
      assert.equal(body.tools[0].strict, false);
      if (++requests === 1) return Response.json(reply([reasoning, fn()], {usage: {
        input_tokens: 100, output_tokens: 7, input_tokens_details: {cached_tokens: 10},
      }}));
      assert.deepEqual(body.input.slice(-3), [reasoning,
        {type: 'function_call', call_id: 'call_echo', name: 'echo', arguments: '{"value":"ok"}'},
        {type: 'function_call_output', call_id: 'call_echo', output: 'ok'}]);
      return Response.json(reply([text('done')]));
    },
  });
  assert.equal(result.status, 'ended', result.error);
  assert.deepEqual(executed, [['call_echo', {value: 'ok'}]]);
  const first = result.messages.find(message => message.role === 'assistant');
  assert.equal(first.content[0].thinking, 'summary');
  assert.equal(first.usage.input, 90);
  assert.equal(first.usage.totalTokens, 107);
});

for (const invocation of ['argument', 'metadata']) test(`Responses executes async calls via ${invocation} only from a terminal response`, async () => {
  const pending = Promise.withResolvers();
  const finished = Promise.withResolvers();
  const jobs = [];
  let requests = 0;
  const scheduler = asyncTools([{name: 'echo', description: 'Echo', parameters: {type: 'object'},
    async execute() { return pending.promise; },
  }], {settings, prefix: 4, admit: () => true, publish(info, result) {
    jobs.push({...info, result});
    finished.resolve();
  }});
  const eventLog = [];
  const result = await runAgent(settings, 'fixture', {
    tools: scheduler.tools, streamProvider: true, onEvent: event => eventLog.push(event),
    preloadToolResults: () => scheduler.messages(jobs.splice(0)),
    transport: async (_url, request) => {
      const body = JSON.parse(request.body);
      assert.deepEqual(body.tools.map(tool => tool.name), ['echo']);
      assert.equal(body.tools[0].parameters.properties.async.type, 'boolean');
      if (++requests === 1) {
        const call = invocation === 'argument' ? fn('echo', 'call_echo', JSON.stringify({value: 'ok', async: true})) : {...fn(), async: true};
        return frames({type: 'response.reasoning_summary_text.delta', delta: 'summary'},
          {type: 'response.output_text.delta', delta: 'working'}, completed(text('working'), call));
      }
      if (requests === 2) {
        assert.deepEqual(JSON.parse(body.input.at(-1).output), {status: 'queued', job_id: '4-1'});
        pending.resolve({content: [{type: 'text', text: 'background finished'}]});
        await finished.promise;
        return frames(completed(text('foreground finished')));
      }
      assert.equal(requests, 3);
      const [pair, receipt] = body.input.slice(-2);
      assert.equal(pair.type, 'function_call');
      assert.equal(receipt.type, 'function_call_output');
      assert.equal(pair.call_id, receipt.call_id);
      assert.match(receipt.output, /background finished/);
      return frames(completed(text('done')));
    },
  });
  assert.equal(result.status, 'ended', result.error);
  assert(eventLog.some(event => event.type === 'message_update' && event.message.content.some(block => block.thinking === 'summary')));
});

test('incomplete or dropped Responses streams cannot dispatch partial tools', async () => {
  const stream = {stream: true};
  const framesFor = terminal => frames({type: 'response.output_item.added', item: fn()},
    {type: 'response.function_call_arguments.delta', delta: '{"value":'}, ...terminal);
  await assert.rejects(complete(settings, plain, undefined, async () => framesFor([]), stream), {code: 'response'});
  const providerError = {code: 'provider_private_code', message: 'synthetic private response'};
  for (const terminal of [{type: 'error', ...providerError},
    {type: 'response.failed', response: {status: 'failed', error: providerError}}]) {
    await assert.rejects(complete(settings, plain, undefined, async () => framesFor([terminal]), stream), error =>
      error.code === 'provider_in_band_error' && !JSON.stringify(error).includes('provider_private_code') &&
      !error.message.includes('synthetic private response'));
  }
  const incomplete = {type: 'response.incomplete', response: reply([fn()], {
    status: 'incomplete', incomplete_details: {reason: 'max_output_tokens'},
  })};
  await assert.rejects(complete(settings, plain, undefined, async () => framesFor([incomplete]), stream),
    {code: 'truncated_tool_call'});
});

test('Responses rejects invalid or unadvertised async metadata for the whole batch', async () => {
  const context = {messages: [{role: 'system', content: 'fixture', toolsAdded: [
    {name: 'echo', description: 'Echo', parameters: {type: 'object'}},
  ]}, ...plain.messages]};
  for (const stream of [false, true]) {
    for (const [asyncFlag, backgroundTools] of [['true', ['echo']], [true, []]]) {
      const output = [fn(), {...fn('echo', 'call_invalid'), async: asyncFlag}];
      await assert.rejects(complete(settings, context, undefined, async () => stream
        ? frames(completed(...output)) : Response.json(reply(output)), {stream, backgroundTools: new Set(backgroundTools)}),
      {code: 'malformed_tool_arguments', toolName: 'echo'});
    }
  }
});
