import assert from "node:assert/strict";
import test from "node:test";
import {piAgentKernel} from '../src/application/agent.mjs';
import {toolFailure} from '../src/infrastructure/trace.mjs';
import {validate} from '../src/infrastructure/tool-schema.mjs';
import {callReply, reply, settingsFor} from './fixtures/chat-completions.mjs';
import {chatTools} from "../src/prototypes/team-runtime-host/chat-tools.mjs";

test('nonzero command exits retain partial output without reporting success', async () => {
  const bash = chatTools({actor: 'A', grantedTools: ['bash'], workspaceRead: true,
    observed: () => 0, request: async () => ({exit: 1, stdout: '12 cache', stderr: 'permission denied'})})
    .find(tool => tool.name === 'bash');
  const result = await bash.execute('partial', {command: 'du -h .'});
  assert.equal(result.details.ok, false);
  assert.equal(result.details.code, 'exec_failed');
  assert.match(result.content[0].text, /12 cache/);
  assert.match(result.content[0].text, /permission denied/);
});

test('two corrected Bash argument errors do not make a later nonzero exit fatal', async () => {
  const tools = chatTools({actor: 'A', grantedTools: ['bash'], workspaceRead: true,
    observed: () => 0, request: async (_, id, args) => ({exit: args.command === 'pwd' ? 0 : 128})});
  const commands = [{}, {}, {command: 'pwd', timeout: 60}, {command: 'git status', timeout: 60}];
  const outcome = await piAgentKernel.execute(settingsFor(process.cwd()), 'test recovery', {
    tools, transport: async () => commands.length
      ? callReply('bash', commands.shift()) : reply('目录不是仓库')(),
  });
  assert.equal(outcome.status, 'ended');
  assert.deepEqual(outcome.events.filter(event => event.type === 'tool_execution_end').map(event =>
    event.invalidArguments ? 'invalid' : event.result.details.code ?? 'ok'), ['invalid', 'invalid', 'ok', 'exec_failed']);
});

test('repeated invalid calls return errors without forcing retry or ending the run', async () => {
  const tools = chatTools({grantedTools: ['bash'], workspaceRead: true, observed: () => 0});
  let turns = 0;
  const outcome = await piAgentKernel.execute(settingsFor(process.cwd()), 'test', {
    tools, transport: async () => ++turns <= 6 ? callReply('bash', {}, `bad-${turns}`) : reply('参数不正确，未执行')(),
  });
  assert.equal(outcome.status, 'ended');
  assert.equal(outcome.messages.filter(message => message.role === 'toolResult' && message.isError).length, 6);
  assert.equal(turns, 7);
});

test('provider deadline survives the kernel as its own safe error code', async () => {
  const keepAlive = setTimeout(() => {}, 1000);
  try {
    const result = await piAgentKernel.execute({...settingsFor(process.cwd()), timeout_ms: 20, retries: 0}, 'test', {
      transport: async (_url, {signal}) => new Promise((_, reject) => {
        if (signal.aborted) reject(signal.reason);
        else signal.addEventListener('abort', () => reject(signal.reason), {once: true});
      }),
    });
    assert.equal(result.status, 'error');
    assert.match(result.error, /^provider_timeout:/);
  } finally { clearTimeout(keepAlive); }
});

test('only Bash is advertised and shell text is forwarded without interpretation', async () => {
  const tools = chatTools({actor: 'A', mode: 'workspace-write', grantedTools: ['bash', 'exec', 'list_directory'], workspaceRead: true,
    observed: () => 0, request: (_, id, args) => {
      if (id !== 'ok') throw Object.assign(new Error(), {code: id});
      return args;
    }});
  assert(!tools.some(tool => ['exec', 'list_directory'].includes(tool.name)));
  const tool = tools.find(tool => tool.name === 'bash');
  assert.match(tool.description, /workspace-write.*不能访问宿主网络.*localhost.*\$TMPDIR.*macOS.*禁止本地监听/);
  assert.match(tool.parameters.properties.command.description, /UTF-8 最多 32 KiB/);
  const args = {command: 'ls -la | head -5', timeout: 60};
  assert.deepEqual(JSON.parse((await tool.execute('ok', args)).content[0].text), args);
  for (const [code, hint] of [['arguments', /命令文本.*32 KiB.*write/], ['tool_permission', /授权/],
    ['sleep_disabled', /禁止调用 sleep.*未执行.*async:true/], ['sandbox_unavailable', /无沙箱/]]) {
    const result = await tool.execute(code, {command: 'ls'});
    assert.equal(result.details.code, code);
    assert.match(result.content[0].text, hint);
  }
});

test('tool descriptions follow the effective mode without changing grants or leaking across sessions', async () => {
  const toolsFor = mode => Object.fromEntries(chatTools({mode, workspaceRead: true,
    grantedTools: ['read', 'write', 'edit', 'bash'], observed: () => 0,
    request: async () => { throw Object.assign(new Error(), {code: 'path'}); },
  }).map(tool => [tool.name, tool]));
  const full = toolsFor('full-access');
  const restricted = toolsFor('workspace-write');
  assert.deepEqual(Object.keys(full), Object.keys(restricted));
  assert.match(full.bash.description, /full-access.*可联网.*localhost.*不继承.*凭据/);
  assert.doesNotMatch(full.bash.description, /沙箱|不能访问|离线测试/);
  assert.doesNotMatch(toolsFor(undefined).bash.description, /可联网|不能访问/);
  assert.match(full.read.parameters.properties.path.description, /相对路径/);
  assert.match(restricted.write.description, /自动创建/);
  for (const name of ['write', 'edit']) {
    assert.match(full[name].parameters.properties.path.description, /绝对路径.*父目录须已存在/);
    assert.match((await full[name].execute('bad', {})).content[0].text, /父目录须已存在/);
    assert.match(restricted[name].parameters.properties.path.description, /相对路径.*\.\./);
    assert.match(toolsFor('read-only')[name].description, /当前只读/);
  }
});

test('workspace file errors tell the model how to correct a rejected path', async () => {
  const tools = chatTools({actor: 'A', grantedTools: ['read', 'write', 'edit'], workspaceRead: true,
    observed: () => 0, request: async () => { throw Object.assign(new Error('private path detail'), {code: 'path'}); }});
  const argsByTool = {read: {path: '/tmp/probe.mjs'}, write: {path: '/tmp/probe.mjs', content: 'probe'},
    edit: {path: '/tmp/probe.mjs', old: 'probe', replacement: 'updated'}};
  for (const [name, args] of Object.entries(argsByTool)) {
    const tool = tools.find(tool => tool.name === name);
    assert.match(tool.parameters.properties.path.description, /工作区.*相对路径/);
    const result = await tool.execute('invalid-path', args);
    assert.equal(result.details.code, 'path');
    assert.equal(result.details.unknown, false);
    assert.match(result.content[0].text, /工作区.*相对路径.*\.\./);
    assert.doesNotMatch(result.content[0].text, /private path detail/);
  }
});

test('Bash deadline validation accepts only bounded integers', () => {
  const tool = chatTools({actor: 'A', grantedTools: ['bash'], workspaceRead: true}).find(tool => tool.name === 'bash');
  for (const timeout of [1, 60, 600]) assert.doesNotThrow(() => validate(tool.parameters, {command: 'pwd', timeout}));
  for (const timeout of [0, 1.5, 601, '60']) {
    assert.throws(() => validate(tool.parameters, {command: 'pwd', timeout}), {code: 'arguments'});
  }
});

test('trace lists recent records with the advertised read-only actions', async () => {
  const seen = [];
  const view = chatTools({actor: 'A', grantedTools: ['trace'], observed: () => 0,
    view: options => { seen.push(options); return {hits: []}; }})
    .find(tool => tool.name === 'trace');
  const filters = {kinds: ['user'], limit: 7};
  for (const args of [{...filters, action: 'list'}, filters]) {
    const result = await view.execute('recent', args);
    assert.equal(result.details.ok, true);
  }
  assert(view.parameters.properties.action.enum?.includes('list'));
  assert(!Object.hasOwn(view.parameters.properties, 'include_session'));
  assert.deepEqual(seen, Array(2).fill({
    query: '', kinds: ['user'],
    agent: null, limit: 7, cursor: null, agentContext: true,
  }));
  const rejected = await view.execute('unknown', {...filters, action: 'delete'});
  assert.equal(rejected.details.code, 'arguments');
  assert.equal(rejected.details.unknown, false);
  assert.equal(seen.length, 2);
});

for (const code of ['tool_timeout', 'memory_limit', 'bash_memory_limit', 'exec_failed', 'tool_permission', 'sandbox_unavailable', 'audit', 'tool_failed']) {
  test(`Pi ${code}: only known tool failures reach the next model turn`, async () => {
    const canContinue = !['audit', 'tool_failed'].includes(code);
    const tools = chatTools({actor: 'A', grantedTools: ['bash'], workspaceRead: true,
      observed: () => 0, request: async () => { throw Object.assign(new Error(code), {code}); }});
    let calls = 0;
    let failure;
    const outcome = await piAgentKernel.execute(settingsFor(process.cwd()), 'test recovery', {
      tools,
      onEvent(event) {
        if (event.type === 'tool_execution_end') failure = event;
      },
      transport: async (_url, request) => {
        if (++calls === 1) return callReply('bash', {command: 'pwd', timeout: 60});
        const tool = JSON.parse(request.body).messages.find(message => message.role === 'tool');
        assert.match(tool.content, new RegExp(code));
        return reply('改用其他方法')();
      },
    });
    assert.equal(calls, canContinue ? 2 : 1);
    assert.equal(outcome.status, canContinue ? 'ended' : 'error');
    assert.equal(failure?.invalidArguments, undefined);
    if (code === 'exec_failed' || code === 'tool_timeout') assert.equal(toolFailure(failure), code);
  });
}
