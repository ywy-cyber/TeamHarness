// 成员工具投影（member-tool-projection.mjs）在 P3 三档契约下的单元验收。
//
// 入参只剩一个来源：宿主按档位算好的 `policyTools`。用户可配的成员设置只能在这个集合内收窄，
// 本模块不再读 `conversationPermission`（旧两态 `legacy`/`read-only` 已被 Rust 三档取代）。
// 这里覆盖投影的组合面：三档授予集、成员收窄、未注册工具、核心工具不随档位变化、
// 以及不可信入参一律 TypeError；端到端档位语义见 tests/p3-permission-tiers.mjs。

import assert from 'node:assert/strict';
import test from 'node:test';
import {chatTools} from '../src/prototypes/team-runtime-host/chat-tools.mjs';
import {memberToolProjection} from '../src/prototypes/team-runtime-host/member-tool-projection.mjs';

const actor = 'A';
const settings = {tools: ['view', 'read', 'write', 'edit', 'exec', 'bash', 'team_task', 'review_item', 'web_search']};
// 宿主 granted_tools 的真实输出：read-only 收紧写工具，三档都不含 bash。
const grants = {
  'read-only': ['read', 'team_task', 'view'],
  'workspace-write': ['read', 'write', 'edit', 'exec', 'team_task', 'view'],
  'full-access': ['read', 'write', 'edit', 'exec', 'team_task', 'view'],
};
const project = (policyTools, extra = {}) => memberToolProjection({actor, settings, workspaceRead: true,
  policyTools, ...extra});
const WRITE_TOOLS = ['write', 'edit', 'exec'];

test('read-only grants keep write tools out and report them as restricted, bash never appears', () => {
  const result = project(grants['read-only']);
  assert.deepEqual(result.tools, ['view', 'read', 'team_task']);
  assert.deepEqual(result.defaults.tools, ['view', 'read', 'team_task']);
  assert.deepEqual(result.available_tools, ['view', 'read', 'team_task']);
  assert.deepEqual(result.unsupported_tools, []);
  assert.deepEqual(result.restricted_tools, ['write', 'edit', 'exec', 'review_item', 'web_search']);
  assert.deepEqual(WRITE_TOOLS.filter(name => result.tools.includes(name)), []);
  assert(!JSON.stringify(result).includes('bash'));
});

test('workspace-write and full-access keep write tools in tools but never offer them as optional', () => {
  for (const mode of ['workspace-write', 'full-access']) {
    const result = project(grants[mode]);
    assert.deepEqual(result.tools, ['view', 'read', 'write', 'edit', 'exec', 'team_task'], mode);
    assert.deepEqual(result.restricted_tools, ['review_item', 'web_search'], mode);
    // available_tools 是给成员自由勾选的可选项：写工具属于档位闸门，不能由成员自行放开。
    assert.deepEqual(result.available_tools, ['view', 'read', 'team_task'], mode);
    assert.deepEqual(WRITE_TOOLS.filter(name => result.available_tools.includes(name)), [], mode);
  }
});

test('a host grant list containing bash still never leaks bash', () => {
  const granted = [...grants['full-access'], 'bash'];
  const result = project(granted);
  assert(!JSON.stringify(result).includes('bash'));
  assert.deepEqual(result.tools, ['view', 'read', 'write', 'edit', 'exec', 'team_task']);
});

test('member settings can only narrow the host grant list', () => {
  const narrowed = project(grants['full-access'], {memberSettings: {tools: ['read', 'write']}});
  assert.deepEqual(narrowed.tools, ['read', 'write']);
  const empty = project(grants['full-access'], {memberSettings: {tools: []}});
  assert.deepEqual(empty.tools, []);
  assert.deepEqual(empty.available_tools, ['view', 'read', 'team_task']);
  // 成员设置本身不可信：非数组时 fail-closed，收不到任何可选工具。
  assert.deepEqual(project(grants['full-access'], {memberSettings: {tools: 'read'}}).tools, []);
});

test('grant-list entries the registry does not register are reported as unsupported', () => {
  const result = project(['read', 'team_task', 'view', 'web_search']);
  assert.deepEqual(result.unsupported_tools, ['web_search']);
  assert(!result.tools.includes('web_search'));
  assert(!result.available_tools.includes('web_search'));
  assert(!result.defaults.tools.includes('web_search'));
});

test('core tools are identical across tiers and disjoint from the per-tier optional tools', () => {
  const results = Object.values(grants).map(granted => project(granted));
  assert(results[0].core_tools.length > 0);
  for (const result of results) assert.deepEqual(result.core_tools, results[0].core_tools);
  const registered = new Set(chatTools({actor, settings: {...settings, tools: []}, grantedTools: [],
    workspaceRead: true}).map(tool => tool.name));
  for (const name of results[0].core_tools) assert(registered.has(name), name);
  for (const result of results) {
    assert.deepEqual(result.core_tools.filter(name => result.tools.includes(name)), []);
  }
});

test('the retired two-state key no longer influences the projection', () => {
  const withoutKey = project(grants['full-access']);
  const withLegacyKey = memberToolProjection({actor, settings, workspaceRead: true,
    policyTools: grants['full-access'], conversationPermission: 'read-only'});
  assert.deepEqual(withLegacyKey, withoutKey);
  assert.deepEqual(withLegacyKey.tools, ['view', 'read', 'write', 'edit', 'exec', 'team_task']);
});

test('untrusted or missing grant state is rejected instead of defaulting to a permissive projection', () => {
  const invalid = [
    {actor, settings, workspaceRead: true}, // 旧入参：没有宿主授予集
    {actor, settings, workspaceRead: true, conversationPermission: 'read-only'},
    {actor, settings, workspaceRead: true, policyTools: 'read'},
    {actor, settings, workspaceRead: true, policyTools: ['read', 1]},
    {actor, workspaceRead: true, policyTools: ['read']},
    {actor, settings: {tools: null}, workspaceRead: true, policyTools: ['read']},
    {actor, settings: {tools: ['read', 1]}, workspaceRead: true, policyTools: ['read']},
  ];
  for (const input of invalid) {
    assert.throws(() => memberToolProjection(input), {name: 'TypeError', message: 'Invalid trusted member tool state'});
  }
});
