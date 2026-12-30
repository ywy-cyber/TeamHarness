import assert from 'node:assert/strict';
import test from 'node:test';
import {piAgentKernel} from '../src/application/agent.mjs';
import {validate} from '../src/infrastructure/tool-schema.mjs';
import {chatTools} from '../src/prototypes/team-runtime-host/chat-tools.mjs';
import {goalPreload} from '../src/prototypes/team-runtime-host/context.mjs';
import {callReply, reply, settingsFor} from './fixtures/chat-completions.mjs';

const stop = {reason: 'ready'};

test('normal stops get a reminder, rearmed after more work', async () => {
  const tools = chatTools({actor: 'A', grantedTools: ['broadcast', 'stop_working'], observed: () => 0,
    request: async () => ({})});
  const inputs = [];
  const outcome = await piAgentKernel.execute(settingsFor(process.cwd()), 'hello', {
    tools, terminalTools: ['stop_working'], bareFinalReminder: 'finish explicitly',
    transport: async (_url, request) => {
      inputs.push(JSON.parse(request.body).messages.at(-1).content);
      if (inputs.length === 1) return reply('')();
      if (inputs.length === 2) return callReply('broadcast', {audience: 'user', type: 'chat', subject: 'Hi', text: 'Hello'});
      if (inputs.length === 3) return reply('done')();
      return callReply('stop_working', stop, 'stop');
    },
  });
  assert.equal(outcome.terminatedBy, 'stop_working', outcome.error);
  assert.equal(inputs.length, 4);
  assert.equal(inputs[1], 'finish explicitly');
  assert.equal(inputs[3], 'finish explicitly');
});

test('preload between writes leaves both calls intact and follows both receipts', async () => {
  const pending = [];
  let file = 'old';
  const tools = chatTools({grantedTools: ['bash'], workspaceRead: true, observed: () => 0,
    request: async (name, id, args) => {
      if (id === 'replace') {
        file = args.command;
        pending.push({role: 'user', delivery: 'preload', timestamp: Date.now(),
          content: [{type: 'text', text: 'peer update'}]});
      } else if (id === 'append') file += args.command;
      return {ok: true};
    }});
  const requests = [];
  const outcome = await piAgentKernel.execute(settingsFor(process.cwd()), 'write', {
    tools, terminalTools: ['stop_working'], preloadNext: () => pending.splice(0),
    transport: async (_url, request) => {
      requests.push(JSON.parse(request.body).messages);
      if (requests.length > 1) return callReply('stop_working', stop, 'stop');
      const calls = [['replace', 'head'], ['append', 'tail']].map(([id, command]) => ({
        id, type: 'function', function: {name: 'bash', arguments: JSON.stringify({command})},
      }));
      return Response.json({choices: [{message: {tool_calls: calls}}]});
    },
  });
  assert.equal(outcome.status, 'ended', outcome.error);
  assert.equal(file, 'headtail');
  assert.equal(requests.length, 2);
  assert.deepEqual(requests[1].slice(-3).map(message => message.tool_call_id ?? message.content),
    ['replace', 'append', 'peer update']);
});

test('a synchronous tool receipt releases deferred progress once before the next request', async () => {
  const pending = [];
  const tools = chatTools({actor: 'A', grantedTools: ['bash', 'stop_working'], workspaceRead: true,
    observed: () => 0, request: async (name, id) => {
      if (id === 'first') pending.push({role: 'user', delivery: 'deferred', teamBroadcastSeq: 42,
        timestamp: Date.now(), content: [{type: 'text', text: 'peer progress'}]});
      return {ok: true};
    }});
  const requests = [];
  const outcome = await piAgentKernel.execute(settingsFor(process.cwd()), 'check', {
    tools, terminalTools: ['stop_working'], preloadNext: wake => wake ? pending.splice(0) : [],
    preloadToolResults: () => [],
    transport: async (_url, request) => {
      requests.push(JSON.parse(request.body).messages);
      if (requests.length > 2) return callReply('stop_working', stop, 'stop');
      return callReply('bash', {command: 'pwd'}, requests.length === 1 ? 'first' : 'second');
    },
  });
  assert.equal(outcome.terminatedBy, 'stop_working', outcome.error);
  assert.equal(requests[1].at(-2).tool_call_id, 'first');
  assert.equal(requests[1].at(-1).content, 'peer progress');
  assert.equal(requests[2].filter(message => message.content === 'peer progress').length, 1);
});

test('active Goal treats goal commands as queue notices without hiding ordinary feedback', () => {
  for (const command of ['/goal @A another objective', '/goal pause G-0001']) {
    const message = {role: 'user', streamKind: 'user', teamChatSeq: 12,
      content: [{type: 'text', text: `[user #12] ${command}`}]};
    const preload = goalPreload(message);
    assert.equal(preload.teamChatSeq, 12);
    assert.doesNotMatch(preload.content[0].text, /\/new_task|\/goal/);
  }
  const feedback = {streamKind: 'user', content: [{text: '[user #13] 请核对当前目标的验收条件'}]};
  assert.equal(goalPreload(feedback), feedback);
});

for (const cancelled of [false, true]) {
  test(`long runs continue past the former cap until ${cancelled ? 'cancelled' : 'explicitly ended'}`, async () => {
    const controller = new AbortController();
    const tools = chatTools({actor: 'A', grantedTools: ['bash', 'stop_working'], workspaceRead: true,
      observed: () => 0, request: async () => ({})});
    let requests = 0;
    const outcome = await piAgentKernel.execute({...settingsFor(process.cwd()), max_turns: 1,
      max_context_chars: 600000}, 'continue and finish', {
      tools, terminalTools: ['stop_working'], signal: controller.signal,
      transport: async () => {
        if (++requests <= 105) return callReply('bash', {command: 'pwd'}, `bash-${requests}`);
        if (cancelled) controller.abort();
        return callReply('stop_working', stop, 'stop');
      },
    });
    assert.equal(requests, 106);
    assert.equal(outcome.status, cancelled ? 'cancelled' : 'ended', outcome.error);
    if (!cancelled) assert.equal(outcome.terminatedBy, 'stop_working');
  });
}

  test('stop_working only requires reason and ends without another provider request', async () => {
    const tool = 'stop_working';
    const tools = chatTools({actor: 'A', grantedTools: [tool], observed: () => 0,
      request: async () => ({})});
    const schema = tools.find(item => item.name === tool).parameters;
    assert.deepEqual(schema.required, ['reason']);
    assert.deepEqual(Object.keys(schema.properties), ['reason', 'status']);
    assert.doesNotThrow(() => validate(schema, {...stop, status: 'wait'}));
    for (const silent of [true, false]) assert.throws(() => validate(schema, {...stop, silent}));
    let requests = 0;
    const outcome = await piAgentKernel.execute(settingsFor(process.cwd()), 'finish', {
      tools, terminalTools: ['stop_working'], bareFinalReminder: 'finish explicitly',
      transport: async () => { ++requests; return callReply(tool, stop); },
    });
    assert.equal(requests, 1);
    assert.equal(outcome.status, 'ended', outcome.error);
    assert.equal(outcome.terminatedBy, tool);
  });

