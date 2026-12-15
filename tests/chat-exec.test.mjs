import assert from "node:assert/strict";
import test from "node:test";
import {chatTools} from "../src/prototypes/team-runtime-host/chat-tools.mjs";

test('exec expands only fixed names and preserves host rejection codes', async () => {
  const tool = chatTools({actor: 'A', grantedTools: ['exec'], workspaceRead: true,
    observed: () => 0, request: (_, id, args) => {
      if (id !== 'ok') throw Object.assign(new Error(), {code: id});
      return args;
    }}).find(t => t.name === 'exec');
  for (const [command, expected] of [['pwd', '/bin/pwd'], ['echo', '/bin/echo'], ['true', '/usr/bin/true'],
    ['false', '/usr/bin/false'], ['pwd extra', 'pwd extra'], ['./pwd', './pwd'], ['/bin/ls', '/bin/ls']]) {
    const args = command === 'echo' ? ['a b'] : [];
    const result = await tool.execute('ok', {command, args});
    assert.deepEqual(JSON.parse(result.content[0].text), {command: expected, args});
  }
  for (const [code, hint] of [['arguments', /绝对路径/], ['tool_permission', /执行策略/], ['exec_denied', /执行策略/]]) {
    const result = await tool.execute(code, {command: 'ls', args: []});
    assert.equal(result.details.code, code);
    assert.match(result.content[0].text, hint);
  }
});
