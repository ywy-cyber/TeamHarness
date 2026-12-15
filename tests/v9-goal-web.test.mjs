// Offline smoke tests for React workspace components and their API calls.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire, registerHooks } from 'node:module';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const web = new URL('../src/interfaces/web/', import.meta.url);
const requireWeb = createRequire(new URL('package.json', web));
const ts = requireWeb('typescript');
const { createElement } = requireWeb('react');
const { renderToStaticMarkup } = requireWeb('react-dom/server');
const hooks = registerHooks({
  resolve(name, context, next) {
    const alias = name.startsWith('@/');
    const relative = name.startsWith('./') && !/\.[a-z]+$/i.test(name) && context.parentURL?.startsWith(web.href) && /\.tsx?$/.test(context.parentURL);
    if (!alias && !relative) return next(name, context);
    const base = fileURLToPath(alias ? new URL(name.slice(2), web) : new URL(name, context.parentURL));
    for (const ext of ['.ts', '.tsx']) {
      try { return next(base + ext, context); }
      catch (err) { if (err.code !== 'MODULE_NOT_FOUND') throw err; }
    }
    throw new Error(`Cannot resolve ${name}`);
  },
  load(url, context, next) {
    if (!url.startsWith(web.href) || !/\.tsx?$/.test(url)) return next(url, context);
    const source = ts.transpileModule(readFileSync(new URL(url), 'utf8'), {
      fileName: fileURLToPath(url),
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
    }).outputText;
    return { format: 'commonjs', source, shortCircuit: true };
  },
});
const { WorkTrace } = requireWeb('./components/harness/work-trace.tsx');
const { goalTaskCompletion } = requireWeb('./lib/goal-completion.ts');
const { ChatStream } = requireWeb('./components/harness/chat-stream.tsx');
const { AGENT_COLOR_PRESETS, AgentColorsContext, agentHue } = requireWeb('./lib/agent-theme.ts');
const { conversationApi, harnessApi } = requireWeb('./lib/harness-api.ts');
hooks.deregister();

test('V9: a goal batch is one chat request; malformed receipts are rejected', async t => {
  const text = '/goal @A @B --T-0001\n/goal @B --T-0002';
  const receipt = { kind: 'goal', deferred: false, goals: [1, 2].map(n => ({
    id: `G-000${n}`, task_id: `T-000${n}`, agents: n === 1 ? ['A', 'B'] : ['B'],
    status: 'running', round: 1, max_rounds: 10,
  })) };
  const fetch = t.mock.method(globalThis, 'fetch', async (url, init) => {
    assert.equal(url, '/api/v2/conversations/default/chat');
    assert.deepEqual(JSON.parse(init.body), { text, run: true });
    return Response.json(receipt);
  });
  const api = conversationApi('default');
  assert.deepEqual(await api.chat(text), receipt);
  assert.equal(fetch.mock.callCount(), 1);
  delete receipt.goals;
  await assert.rejects(api.chat(text), /回执不完整/);
});

test('V9: only active tasks complete after executors, preserving other lines', () => {
  const text = '/goal @符华 @千音 --T-00\n/goal @A --T-0003';
  const tasks = [{ id: 'T-0001', status: 'active', title: '验收' }, { id: 'T-0002', status: 'closed' }];
  const result = goalTaskCompletion(text, text.indexOf('\n'), tasks);
  assert.deepEqual(result.matches, [{ name: 'T-0001', arguments: '验收' }]);
  assert.equal(text.slice(0, result.start) + result.matches[0].name + result.tail, '/goal @符华 @千音 --T-0001\n/goal @A --T-0003');
  assert.equal(goalTaskCompletion('/goal --', 8, tasks), undefined);
  assert.equal(goalTaskCompletion('chat @A --', 10, tasks), undefined);
  assert.deepEqual(goalTaskCompletion(text + '\n/goal @B --T-0001', Infinity, tasks).matches, []);
});

test('Agent colors use distinct defaults and honor Harness overrides in the chat stream', () => {
  assert.equal(AGENT_COLOR_PRESETS.length, 16);
  assert.notEqual(agentHue('Fuhua'), agentHue('Qianyin'));
  assert.equal(agentHue('Fuhua', {Fuhua: 360}), agentHue('Fuhua'));
  assert.equal(agentHue('Fuhua', {Fuhua: 0}), 0);
  const state = {stream: [
    {seq: 1, kind: 'speech', source: 'Fuhua', summary: 'hi'},
    {seq: 2, kind: 'speech', source: 'Qianyin', summary: 'hello'},
    {seq: 3, kind: 'system', source: 'system', summary: 'ok'},
  ]};
  const html = renderToStaticMarkup(createElement(AgentColorsContext.Provider, {value: {Fuhua: 45, system: 25}},
    createElement(ChatStream, {state})));
  assert.match(html, /data-agent-theme="Fuhua" style="--agent-hue:45"/);
  assert.match(html, new RegExp(`data-agent-theme="Qianyin" style="--agent-hue:${agentHue('Qianyin')}"`));
  assert.doesNotMatch(html, /data-agent-theme="system"/);
});

test('Harness color PATCH saves or resets only the selected Agent', async t => {
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    assert.equal(url, '/api/v2/harness');
    assert.equal(init.method, 'PATCH');
    requests.push(JSON.parse(init.body));
    return Response.json({agent_colors: {Qianyin: 65}});
  });
  await harnessApi().saveAgentColor('Fuhua', 45, 'before');
  await harnessApi().saveAgentColor('Fuhua', null, 'after');
  assert.deepEqual(requests, [{agent_colors: {Fuhua: 45}, expected_revision: 'before'},
    {agent_colors: {Fuhua: null}, expected_revision: 'after'}]);
});

test('V9: goal controls follow the matching task and execution status', () => {
  const task = { id: 'T-0001', status: 'active', title: '验收', goal: '目标', acceptance: '检查', owner: 'A' };
  const goal = { id: 'G-0001', task_id: task.id, agents: ['A', 'B'], round: 2, max_rounds: 5 };
  function panel(status) {
    const goals = status ? [{ ...goal, status }, { ...goal, status, id: 'G-0002', task_id: 'T-0002' }] : undefined;
    return renderToStaticMarkup(createElement(WorkTrace, { state: { tasks: [task], events: [], goals, participants: [] } }));
  }
  const running = panel('running');
  assert.match(running, /G-0001 · 执行中 · 2\/5 轮/);
  assert.match(running, /A、B/);
  assert.match(running, /暂停/);
  assert.doesNotMatch(running, /G-0002/);
  for (const status of ['paused', 'blocked']) assert.match(panel(status), /恢复/);
  for (const status of ['completed', 'cancelled', 'limit', undefined]) assert.doesNotMatch(panel(status), /取消目标|恢复/);
});
