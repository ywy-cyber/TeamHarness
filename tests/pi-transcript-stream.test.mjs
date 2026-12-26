import assert from 'node:assert/strict';
import test from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {runAgent} from '../src/application/agent.mjs';
import {complete} from '../src/infrastructure/provider.mjs';
import {modelFailure, toolFailure} from '../src/infrastructure/trace.mjs';
import {boundedText} from '../src/infrastructure/bounded-text.mjs';
import {settingsFor} from './fixtures/chat-completions.mjs';

test('long streamed reasoning reaches observers without retaining cumulative snapshots', async () => {
  const frame = (delta, finish_reason = null) =>
    `data: ${JSON.stringify({choices: [{index: 0, delta, finish_reason}]})}\n\n`;
  const stream = frame({reasoning_content: '分析证据'}).repeat(4000) +
    frame({content: '完成'}, 'stop') + 'data: [DONE]\n\n';
  let updates = 0;
  const result = await runAgent({...settingsFor(process.cwd()), timeout_ms: 10000}, 'probe', {
    streamProvider: true,
    transport: async () => new Response(stream, {headers: {'content-type': 'text/event-stream'}}),
    onEvent(event) { if (event.type === 'message_update') updates++; },
  });
  assert.equal(result.status, 'ended');
  assert(updates >= 4000);
  assert.equal(result.messages.at(-1).content[0].thinking.length, 16000);
  assert(!result.events.some(event => event.type === 'message_update'));
  assert(result.events.length < 20);
});

test('memory admission failure sends no model request or provider retry', async () => {
  let sent = 0;
  let failure;
  const result = await runAgent(settingsFor(process.cwd()), 'probe', {
    streamProvider: true, retainEvents: false,
    onFailure(value) { failure = value; },
    beforeModel() { throw Object.assign(new Error('内存不足'), {code: 'memory_wait_timeout'}); },
    transport: async () => { sent++; },
  });
  assert.equal(sent, 0);
  assert.equal(failure.code, 'memory_wait_timeout');
  assert.match(result.error, /^memory_wait_timeout/);
  assert.deepEqual(result.events, []);
});

test('provider error previews stop reading large bodies and cancel the stream', async () => {
  let chunks = 0;
  let cancelled = false;
  const body = new ReadableStream({
    pull(controller) {
      controller.enqueue(new Uint8Array(8192).fill(65));
      if (++chunks === 100) controller.close();
    },
    cancel() { cancelled = true; },
  });
  await assert.rejects(complete({...settingsFor(process.cwd()), retries: 0}, {messages: []}, undefined,
    async () => new Response(body, {status: 400}), {stream: true}), {code: 'http_400'});
  assert(cancelled);
  assert(chunks <= 4);
});

test('transcript display limits never split a Unicode code point', () => {
  assert.equal(boundedText('a😀b', 2), 'a');
  assert.equal(boundedText('a😀b', 3), 'a😀');
  assert.equal(boundedText('a😀b', 4), 'a😀b');
  assert.equal(boundedText('a\uD800b', 3), 'a\uFFFDb');
});

test('connection diagnostics preserve the underlying socket error and cancellation interrupts backoff', async () => {
  const controller = new AbortController();
  const errors = [];
  let calls = 0;
  await assert.rejects(complete(settingsFor(process.cwd()), {messages: []}, controller.signal, async () => {
    calls++;
    const cause = Object.assign(new Error('other side closed Bearer injected-test-key'), {code: 'UND_ERR_SOCKET'});
    throw new TypeError('fetch failed', {cause});
  }, {onProviderError(event) {
    errors.push(event);
    queueMicrotask(() => controller.abort());
  }}), {name: 'AbortError'});
  assert.equal(calls, 1);
  assert.equal(errors[0].wait, 1000);
  assert.match(errors[0].detail, /fetch failed\nError: UND_ERR_SOCKET: other side closed/);
  assert(!errors[0].detail.includes('injected-test-key'));
});

for (const api of ['openai-chat-completions', 'openai-responses']) test(`${api}: Pi publishes text and thinking before SSE finishes`,
  {timeout: 30_000}, async () => {
  const firstUpdate = Promise.withResolvers();
  const encoder = new TextEncoder();
  const payload = (delta, finish_reason = null) =>
    encoder.encode(`data: ${JSON.stringify({choices: [{index: 0, delta, finish_reason}]})}\n\n`);
  const event = (type, fields) => encoder.encode(`data: ${JSON.stringify({type, ...fields})}\n\n`);
  const responses = api === 'openai-responses';
  let upstream;
  const response = new ReadableStream({
    start(controller) {
      upstream = controller;
      if (responses) {
        controller.enqueue(event('response.reasoning_summary_text.delta', {delta: '核对证据。'}));
        controller.enqueue(event('response.output_text.delta', {delta: '第一段'}));
      } else controller.enqueue(payload({reasoning_content: '核对证据。', content: '第一段'}));
    },
  });
  const run = runAgent({...settingsFor(process.cwd()), api, timeout_ms: 30_000}, 'fixture', {
    streamProvider: true,
    transport: async () => new Response(response, {headers: {'content-type': 'text/event-stream'}}),
    onEvent(event) {
      if (event.type === 'message_update' && event.assistantMessageEvent.type === 'text_delta') {
        firstUpdate.resolve(event.message.content);
      }
    },
  });
  const preview = await Promise.race([firstUpdate.promise, run.then(() => null)]);
  assert.deepEqual(preview, [{type: 'thinking', thinking: '核对证据。'}, {type: 'text', text: '第一段'}]);
  if (responses) {
    upstream.enqueue(event('response.output_text.delta', {delta: '，第二段。'}));
    upstream.enqueue(event('response.completed', {response: {status: 'completed', output: [
      {type: 'reasoning', summary: [{type: 'summary_text', text: '核对证据。'}]},
      {type: 'message', role: 'assistant', content: [{type: 'output_text', text: '第一段，第二段。'}]},
    ]}}));
  } else {
    upstream.enqueue(payload({content: '，第二段。'}, 'stop'));
    upstream.enqueue(encoder.encode('data: [DONE]\n\n'));
  }
  upstream.close();
  const result = await run;
  assert.equal(result.status, 'ended');
  assert.deepEqual(result.messages.at(-1).content, [
    {type: 'thinking', thinking: '核对证据。'}, {type: 'text', text: '第一段，第二段。'},
  ]);
});

test('effective stream updates refresh the model deadline', {timeout: 5000}, async () => {
  const encoder = new TextEncoder();
  const frame = (delta, finish_reason = null) =>
    encoder.encode(`data: ${JSON.stringify({choices: [{index: 0, delta, finish_reason}]})}\n\n`);
  const settings = {...settingsFor(process.cwd()), timeout_ms: 350};
  let upstream;
  const response = new ReadableStream({start(controller) { upstream = controller; }});
  const pending = complete(settings, {messages: []}, undefined,
    async () => new Response(response, {headers: {'content-type': 'text/event-stream'}}), {stream: true});
  const send = async () => {
    for (const content of ['first', ' second', ' third']) {
      await delay(145);
      upstream.enqueue(frame({content}));
    }
    upstream.enqueue(frame({}, 'stop'));
    upstream.enqueue(encoder.encode('data: [DONE]\n\n'));
    upstream.close();
  };
  const [result] = await Promise.all([pending, send()]);
  assert.deepEqual(result.content, [{type: 'text', text: 'first second third'}]);
});

test('a stalled SSE body aborts and does not commit an unfinished tool call', {timeout: 5000}, async () => {
  const encoder = new TextEncoder();
  const response = new ReadableStream({start(controller) {
    const delta = {tool_calls: [{index: 0, id: 'tool-1', function: {name: 'write', arguments: '{'}}]};
    controller.enqueue(encoder.encode(`data: ${JSON.stringify({choices: [{index: 0, delta}]})}\n\n`));
  }});
  await assert.rejects(complete({...settingsFor(process.cwd()), timeout_ms: 30, retries: 0}, {messages: []}, undefined,
    async () => new Response(response, {headers: {'content-type': 'text/event-stream'}}), {stream: true}),
  error => {
    assert.equal(error.code, 'provider_timeout');
    assert.deepEqual(modelFailure(error.code, true), {code: 'provider_timeout'});
    return true;
  });
});

test('a known tool timeout stays distinct from a timeout with unknown outcome', () => {
  assert.equal(toolFailure({result: {details: {code: 'tool_timeout'}}}), 'tool_timeout');
  assert.equal(toolFailure({result: {details: {code: 'exec_failed'}}}), 'exec_failed');
  assert.equal(toolFailure({result: {details: {code: 'tool_timeout', unknown: true}}}), 'unknown_outcome');
});
