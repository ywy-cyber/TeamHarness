import assert from 'node:assert/strict';
import test from 'node:test';
import {runAgent} from '../src/application/agent.mjs';
import {asyncTools} from '../src/prototypes/team-runtime-host/async-tools.mjs';
import {settingsFor} from './fixtures/chat-completions.mjs';

const settings = settingsFor(process.cwd());
const toolReply = (name, args, id) => Response.json({choices: [{message: {tool_calls: [
  {id, type: 'function', function: {name, arguments: JSON.stringify(args)}},
]}}]});

test('a custom tool keeps running across Pi turns and returns one paired tool result', {timeout: 5000}, async () => {
  const release = Promise.withResolvers();
  const published = Promise.withResolvers();
  const ready = [];
  const argsSeen = [];
  const tools = [{
    name: 'custom_check', description: 'Custom check', parameters: {type: 'object',
      properties: {value: {type: 'string'}, async: {type: 'string'}, '--async': {type: 'boolean'}},
      required: ['value'], additionalProperties: false},
    async execute(_callId, args, signal, update) {
      argsSeen.push(args);
      assert.equal(signal.aborted, false);
      update({content: [{type: 'text', text: 'not an async result'}]});
      return release.promise;
    },
  }, {
    name: 'finish', description: 'End', parameters: {type: 'object', additionalProperties: false},
    execute: async () => ({content: [], details: {ok: true}}),
  }];
  const scheduler = asyncTools(tools, {prefix: 8, settings, admit: () => true,
    publish(info, result) {
      ready.push({...info, result});
      published.resolve();
    },
  });
  let requests = 0;
  const customInput = {value: 'one', async: 'custom', '--async': true};
  const result = await runAgent(settings, 'fixture', {
    tools: scheduler.tools, terminalTools: ['custom_check', 'finish'],
    preloadToolResults: () => scheduler.messages(ready.splice(0)),
    transport: async (_url, request) => {
      const wire = JSON.parse(request.body);
      assert.equal(wire.tools.length, tools.length);
      const schema = wire.tools.find(entry => entry.function.name === 'custom_check').function.parameters;
      assert.equal(schema.properties.harness_async.type, 'boolean');
      assert.equal(schema.properties.async.type, 'string');
      if (++requests === 1) return toolReply('custom_check', {...customInput, harness_async: true}, 'custom-one');
      if (requests === 2) {
        assert.deepEqual(wire.messages.at(-2).tool_calls[0].function,
          {name: 'custom_check', arguments: JSON.stringify({...customInput, harness_async: true})});
        assert.deepEqual(JSON.parse(wire.messages.at(-1).content), {status: 'queued', job_id: '8-1'});
        assert.equal(scheduler.pending(), true);
        assert(!wire.messages.some(message => message.content?.includes('custom result')));
        release.resolve({content: [{type: 'text', text: 'custom result'}], details: {ok: true}});
        await published.promise;
        return Response.json({choices: [{message: {content: 'current response completes before the injection'}}]});
      }
      assert.equal(requests, 3);
      const [pair, completion] = wire.messages.slice(-2);
      assert.equal(pair.role, 'assistant');
      assert.equal(completion.role, 'tool');
      assert.equal(completion.tool_call_id, pair.tool_calls[0].id);
      assert.equal(wire.messages.at(-3).content, 'current response completes before the injection');
      assert.match(completion.content, /custom result/);
      assert.equal(wire.messages.filter(message => message.tool_call_id === completion.tool_call_id).length, 1);
      return toolReply('finish', {}, 'final-stop');
    },
  });
  assert.equal(result.status, 'ended', result.error);
  assert.equal(result.terminatedBy, 'finish');
  assert.deepEqual(argsSeen, [customInput]);
  assert.deepEqual(result.messages.find(message => message.content.some?.(block => block.id === 'custom-one'))
    .content[0], {type: 'toolCall', id: 'custom-one', name: 'custom_check', arguments: customInput, async: true});
});

test('a custom tool keeps its own async input', async () => {
  const scheduler = asyncTools([{
    name: 'custom_flag', description: 'Flag', parameters: {type: 'object', properties: {async: {type: 'string'}}},
    execute: async (_callId, args) => args,
  }], {prefix: 10, settings, admit: () => assert.fail('custom async field is not a Harness option')});
  assert.deepEqual(await scheduler.tools[0].execute('custom', {async: 'custom'}), {async: 'custom'});
});

test('native custom tool errors retain their status and code in the async tool result', async () => {
  for (const details of [{code: 'not_found'}, {}]) {
    const results = [];
    const scheduler = asyncTools([{
      name: 'custom_check', description: 'Check', parameters: {type: 'object', properties: {}},
      execute: async () => ({content: [{type: 'text', text: 'missing input'}], details, isError: true}),
    }], {prefix: 11, settings, admit: () => true,
      publish: (info, result) => results.push({...info, result})});
    const args = {};
    scheduler.tools[0].markBackground(args);
    await scheduler.tools[0].execute('native-error', args);
    await scheduler.flush();
    const [, receipt] = scheduler.messages(results);
    assert.equal(receipt.isError, true);
    assert.equal(receipt.teamAsyncError, details.code ?? 'tool_failed');
    assert.match(receipt.content[0].text, /未成功\nmissing input$/);
  }
});

test('custom tool timeout is terminal only for its background job', {timeout: 5000}, async () => {
  const completed = Promise.withResolvers();
  const scheduler = asyncTools([{
    name: 'custom_wait', description: 'Wait', parameters: {type: 'object', properties: {}},
    execute: async (_callId, _args, signal) =>
      new Promise(resolve => signal.addEventListener('abort', resolve, {once: true})),
  }], {prefix: 9, settings, timeoutMs: 15, admit: () => true,
    publish: (_info, result) => completed.resolve(result)});
  const keepAlive = setTimeout(() => {}, 4000);
  try {
    const args = {};
    scheduler.tools[0].markBackground(args);
    const queued = await scheduler.tools[0].execute('custom', args);
    assert.equal(queued.details.asyncQueued, true);
    assert.deepEqual(await completed.promise, {ok: false, error: 'tool_timeout'});
    await scheduler.flush();
  } finally { clearTimeout(keepAlive); }
});
