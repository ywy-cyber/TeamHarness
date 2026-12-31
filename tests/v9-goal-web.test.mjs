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
const { filterEvents } = requireWeb('./components/harness/event-filter.ts');
const { AgentActivity, ChatStream, ConversationRow } = requireWeb('./components/harness/chat-stream.tsx');
const { locateMessage, mergeTranscript, transcriptTimeline } = requireWeb('./lib/transcript-location.ts');
const { AGENT_COLOR_PRESETS, AgentColorsContext, agentHue } = requireWeb('./lib/agent-theme.ts');
const { agentLibrary, conversationApi, harnessApi } = requireWeb('./lib/harness-api.ts');
hooks.deregister();

test('stop progress has a fixed title and the reason in both chat views', () => {
  const body = JSON.stringify({type:'update', text:'已向用户回应问候，待用户指派后续工作。'});
  const message = {id:'M-1', external_id:'stop:1:call', body};
  const state = {messages:[message], stream:[{seq:1, kind:'speech', source:'Deepseek', payload:{message}}]};
  const main = renderToStaticMarkup(createElement(ChatStream, {state}));
  const agent = renderToStaticMarkup(createElement(ConversationRow, {entry:{...message, kind:'speech', from:'Deepseek', text:body}}));
  for (const html of [main, agent]) assert.match(html, /进展.*Deepseek暂停当前工作.*已向用户回应问候，待用户指派后续工作。/);
});

test('agent activity counts running members and ignores stale tool names for idle members', () => {
  const state = {running: ['A', 'B'], queued: [], agents: [{agent:'A'}, {agent:'B',active_tool:'bash'}, {agent:'C',active_tool:'read'}]};
  const html = renderToStaticMarkup(createElement(AgentActivity, {state, connected:true}));
  assert.match(html, /<details[^>]*><summary.*2\/3 个 Agent 运行中.*<\/summary><ul aria-label="成员运行状态"/);
  assert.match(html, /思考中.*调用工具 · bash.*空闲/);
  for (const {agent} of state.agents) {
    assert.match(html, new RegExp(`<button[^>]*aria-label="查看 ${agent} 视角的聊天记录"[^>]*>${agent}</button>`));
  }
  assert.doesNotMatch(html, /调用工具 · read/);
});

test('workbench uses the current Rust permission and library contracts only', async t => {
  const signal = new AbortController().signal;
  const permissionPath = '/api/v2/conversations/default/permission';
  const libraryPath = '/api/v2/agent-library?schema=canonical';
  let permission = {mode: 'read-only', available_modes: [{mode: 'read-only', available: true}]};
  let library = {versions: [], profiles: ['fixture']};
  const fetch = t.mock.method(globalThis, 'fetch', async url => {
    if (url === permissionPath) return Response.json(permission);
    assert.equal(url, libraryPath);
    return Response.json(library);
  });
  const api = conversationApi('default');
  assert.deepEqual(await api.permission(signal), permission);
  assert.deepEqual(await agentLibrary.list(signal), library);
  permission = {...permission, available_modes: ['read-only']};
  library = {profiles: ['fixture']};
  await assert.rejects(api.permission(signal), /会话权限回执不完整/);
  await assert.rejects(agentLibrary.list(signal), /Agent 版本库响应无效/);
  assert.deepEqual(fetch.mock.calls.map(call => call.arguments[0]), [
    permissionPath, libraryPath, permissionPath, libraryPath,
  ]);
});

test('Agent history requests an older page in the same conversation and rejects a different Agent', async t => {
  const signal = new AbortController().signal;
  const page = {agent: 'Review + QA', older_cursor: '2.18',
    runs: [{dispatch: 2, entries: [{kind: 'thinking', text: 'older frame'}]}]};
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    assert.equal(url, '/api/v2/conversations/test-session/agents/Review%20%2B%20QA/transcript?before=2.40');
    assert.equal(init.signal, signal);
    return Response.json(page);
  });
  const api = conversationApi('test-session');
  assert.deepEqual(await api.transcriptHistory('Review + QA', '2.40', signal), page);
  page.agent = 'Other';
  await assert.rejects(api.transcriptHistory('Review + QA', '2.40', signal), /历史记录响应无效/);
});

test('V9: a goal batch is one chat request; malformed receipts are rejected', async t => {
  const text = '/goal @A @B 实现\n/goal @B 检查';
  const receipt = { kind: 'goal', deferred: false, goals: [1, 2].map(n => ({
    id: `G-000${n}`, objective: `T-000${n}`, agents: n === 1 ? ['A', 'B'] : ['B'],
    status: 'running', round: 1, max_rounds: n === 1 ? null : 10,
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

test('only agent names navigate from chat, leaving message bodies and labels selectable', () => {
  const state = {participants: ['Build'], stream: [
    {seq: 3, kind: 'speech', source: 'Build', ref_id: 'M-0001', summary: 'copy this'},
    {seq: 4, kind: 'team_broadcast', source: 'Build', ref_id: 'M-0002', summary: 'team'},
    {seq: 5, kind: 'direct_exchange', source: 'Build', payload: {message_id: 'M-0003', body: 'private'}},
    {seq: 6, kind: 'user', source: 'user', summary: 'user'},
    {seq: 7, kind: 'system', source: 'Build', summary: 'notice'},
  ]};
  const html = renderToStaticMarkup(createElement(ChatStream, {state, onOpenMessage() {}}));
  assert.deepEqual([...html.matchAll(/<button[^>]*title="查看 [^"]*发送此消息时的上下文"[^>]*>(.*?)<\/button>/g)].map(match => match[1]),
    ['Build', 'Build', 'Build']);
  assert.match(html, /<p[^>]*>copy this<\/p>/);
  assert.match(html, /<\/button> · 群聊发言/);
  assert.match(html, /<\/button> · 点对点/);
});

test('message details render Markdown without active HTML or image requests', () => {
  const body = JSON.stringify({type:'update', text:'**结果**\n\n|列|\n|---|\n|值|\n\n![图](https://example.org/a)'});
  const state = {participants:['Build'], stream:[
    {seq:1, kind:'speech', source:'Build', payload:{message:{body}}},
    {seq:2, kind:'direct_exchange', source:'Build', payload:{body:'`代码` <img src=x> [链接](javascript:alert)'}},
  ]};
  const html = renderToStaticMarkup(createElement(ChatStream, {state}));
  assert.match(html, /<summary[^>]*>[^]*\*\*结果\*\*[^]*<\/summary>[^]*<strong>结果<\/strong>/);
  assert.match(html, /<td>值<\/td>/);
  assert.match(html, /<code>代码<\/code>/);
  assert.doesNotMatch(html, /<img|href="javascript:/i);
});

test('context jump locates exact dispatch and call across history pages, not duplicate text', async () => {
  const target = {dispatch: 7, messageId: 'M-0003'};
  const entries = [
    {kind: 'tool', name: 'broadcast', call_ref: 1, text: 'repeat'},
    {kind: 'tool', name: 'broadcast', call_ref: 2, text: 'repeat'},
    {kind: 'tool_result', name: 'broadcast', call_ref: 1, text: '{"id":"M-0002"}'},
    {kind: 'tool_result', name: 'broadcast', call_ref: 2, text: '{"id":"M-0003"}'},
  ];
  const page = {runs: [{dispatch: 7, entries}], older_cursor: null};
  const cursors = [];
  const found = await locateMessage(target, {runs: [{dispatch: 11, entries}], older_cursor: '11.4'}, async cursor => {
    cursors.push(cursor);
    return cursor === '11.4' ? {runs: [], older_cursor: '7.40'} : page;
  });
  assert.deepEqual(cursors, ['11.4', '7.40']);
  assert.deepEqual(found, {page, dispatch: 7, index: 1});
  assert.equal(await locateMessage({...target, messageId: 'missing'}, page, assert.fail), null);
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

test('located frames stay in the live timeline with user messages and streamed replacements', () => {
  const page = (frame, at, text, conversation) => ({agent: 'Build', older_cursor: null, conversation,
    runs: [{dispatch: 7, entries: [{frame, position: 0, kind: 'delivery', message_id: conversation[0].id},
      {frame, position: 1, at, kind: 'text', text}]}]});
  const user = {kind: 'user', id: 'M-1', seq: 1, at: 1, text: '用户指令'};
  const reply = {kind: 'speech', id: 'M-2', seq: 2, at: 1, text: '进度'};
  const located = mergeTranscript(page(2, 4, '流', [reply]), page(1, 2, '定位', [user]), true);
  const live = mergeTranscript(located, page(2, 4, '流式更新', [reply]));
  const rows = transcriptTimeline(live.runs, live.conversation);
  assert.deepEqual(rows.map(row => row.entry.text), ['用户指令', '定位', '进度', '流式更新']);
  assert.equal(rows[1].key, '7:1:1');
});

test('Luna sees the second user message after the first receipt even when sent during inference', () => {
  const entries = [
    {kind: 'delivery', message_id: 'M-0009'},
    {kind: 'tool', at: 8134, text: '广播1'},
    {kind: 'tool_result', at: 8157, message_id: 'M-0011', text: '回执1'},
    {kind: 'delivery', message_id: 'M-0010'},
    {kind: 'tool', text: '广播2'},
  ];
  const conversation = [
    {kind: 'user', id: 'M-0009', seq: 9, at: 2600, text: '你们'},
    {kind: 'user', id: 'M-0010', seq: 10, at: 4944, text: '好'},
    {kind: 'speech', id: 'M-0011', seq: 11, at: 8153, text: '你好'},
    {kind: 'speech', id: 'M-0012', seq: 12, text: '尚未装填'},
  ];
  const rows = transcriptTimeline([{dispatch: 2, entries}], conversation);
  assert.deepEqual(rows.map(row => row.entry.text), ['你们', '广播1', '你好', '回执1', '好', '广播2']);
  assert.equal(rows[4].entry.at, 4944);
});

test('main and agent timelines share expandable full private replies', () => {
  const body = '正文'.repeat(90) + '结尾';
  const message = {id: 'M-2', body, targets: ['Review'], points: [{id:'P1', text:'复核点'}], reply_to:'M-1'};
  const state = {messages: [message], stream: [{seq: 2, kind:'direct_exchange', source:'Build', ref_id:'M-2'}]};
  const main = renderToStaticMarkup(createElement(ChatStream, {state}));
  const agent = renderToStaticMarkup(createElement(ConversationRow, {entry: {...message, kind:'reply', from:'Build', to:message.targets, text:body}}));
  assert(main.includes(agent));
  assert.match(agent, /<details[^>]*><summary[^>]*>消息详情.*回复 M-1.*结尾.*复核点/);
});

test('structured reports render only on agent messages and preserve unknown JSON', () => {
  const report = {type:'update', subject:'G-0001 独立复核进展', text:'核查通过\n仍需实测', evidence:['README.md'], references:['M-1']};
  const row = (kind, value) => renderToStaticMarkup(createElement(ConversationRow, {
    entry: {kind, from:'GameReview', text:JSON.stringify(value)},
  }));
  for (const kind of ['speech', 'team_broadcast', 'direct', 'reply']) {
    const html = row(kind, report);
    assert.match(html, /进展.*<strong[^>]*>G-0001 独立复核进展.*核查通过\n仍需实测.*证据.*README.md.*引用.*M-1/s);
    assert(!html.includes('&quot;subject&quot;'));
  }
  assert.match(row('user', report), /&quot;subject&quot;/);
  assert.match(row('speech', report), /ms-4.*消息详情/s);
  assert.match(row('direct', report), /ms-7 sm:ms-10.*消息详情/s);
  assert.match(row('speech', {...report, type:'chat'}), /ms-0.*G-0001 独立复核进展/s);
  assert.match(row('speech', {type:'chat',text:'你好'}), /聊天.*<strong[^>]*>聊天消息.*你好/);
  assert.match(row('speech', {type:'update',text:'已完成'}), /进展.*<strong[^>]*>工作进展.*已完成/);
  assert.match(row('speech', {...report, extra:1}), /&quot;extra&quot;/);
  assert.match(row('speech', {...report, evidence:[null]}), /&quot;evidence&quot;/);
});

test('event filters distinguish user decisions, peer questions, private messages and stop updates', () => {
  const state = {participants:['A','B'], goals:[{id:'G-0001',agents:['A']}],
    questions:[{id:'Q-1',agent:'A',goal:'G-0001',question:'继续？',background:'背景',created_at:2,answer:'继续',answered_at:5}],
    messages:[
      {kind:'direct',source:'A',targets:['B'],created_at:1,body:'{"type":"question","text":"结果？"}'},
      {kind:'private_user',source:'B',targets:[],created_at:3,body:'私信'},
      {kind:'speech',source:'A',targets:['B'],created_at:4,external_id:'stop:1:c',body:'{"type":"update","text":"暂停"}'},
    ]};
  const kinds = (selected, input = '') => filterEvents(state, selected, input).messages.map(message => message.kind);
  assert.deepEqual(kinds([]), ['answer','speech','private_user','confirmation','direct']);
  assert.deepEqual(kinds(['confirmation','answer'], '@A\n/goal G-0001'), ['answer','confirmation']);
  assert.deepEqual(kinds(['question']), ['direct']);
  assert.deepEqual(kinds(['private_user']), ['private_user']);
  assert.deepEqual(kinds(['stop']), ['speech']);
  assert.deepEqual(kinds(['update']), ['speech']);
});

test('event filters combine categories, participants and dispatch goals, one selector per line', () => {
  const state = {participants: ['A', 'B', 'C'], goals: [{id:'G-0001', agents:['A','B']}, {id:'G-0002', agents:['C']}],
    messages: [
      {kind:'user', source:'user', targets:[], goal_ids:['G-0001','G-0002']},
      {kind:'direct', source:'A', targets:['B'], goal_ids:['G-0001'], body:'{"type":"request","text":"check"}'},
      {kind:'speech', source:'C', targets:['A','B'], goal_ids:['G-0002'], body:'G-0001'},
    ]};
  const kinds = (categories, input) => filterEvents(state, categories, input).messages.map(message => message.kind);
  assert.deepEqual(kinds([], '@B'), ['direct','user']);
  assert.deepEqual(kinds(['request','speech'], '@B\n@C\n/goal G-0001'), ['direct']);
  assert.deepEqual(kinds([], '/goal G-0001\n/goal G-0002'), ['speech','direct','user']);
  assert.deepEqual(filterEvents(state, [], '@A @B\n/goal G-0001 G-0002\n@unknown').invalid, [1,2,3]);
  assert.deepEqual(kinds([], '@A /goal G-0001'), []);
});

test('question tab highlights only unanswered questions', () => {
  const panel = questions => renderToStaticMarkup(createElement(WorkTrace, {
    state: {questions, participants: [], messages: []},
  }));
  const answered = {answer: '自行判断'};
  assert.match(panel([{}, answered, {}]), /问题.*motion-safe:animate-pulse.*>2<span[^>]*> 个待处理问题/s);
  assert.doesNotMatch(panel([answered]), /待处理问题|motion-safe:animate-pulse/);
});

test('goal controls work without tasks', () => {
  const goal = { id: 'G-0001', objective: '验收', agents: ['A', 'B'], round: 2, max_rounds: 5 };
  function panel(status) {
    const goals = status ? [{ ...goal, status }, { ...goal, status, id: 'G-0002', objective: 'T-0002' }] : undefined;
    return renderToStaticMarkup(createElement(WorkTrace, { state: { goals, participants: [], messages: [] } }));
  }
  const running = panel('running');
  assert.match(running, /事件流/);
  goal.member_status = {A: 'exhausted', B: 'done'};
  assert.match(panel('paused'), /A（已确认无可推进工作）、B（已确认完成）/);
  delete goal.member_status;
  assert.match(running, /G-0001 · 执行中 · 2\/5 轮/);
  goal.max_rounds = null;
  assert.match(panel('running'), /G-0001 · 执行中 · 第 2 轮/);
  assert.match(running, /A、B/);
  assert.match(running, /暂停/);
  for (const status of ['running','idle','paused','blocked','completed']) assert.match(panel(status), /编辑/);
  for (const status of ['cancelled','limit']) assert.doesNotMatch(panel(status), /编辑/);
  goal.deadline_at = 1800000000000;
  goal.next_review_at = goal.deadline_at - 600000;
  goal.member_status = {A: 'wait', B: 'external'};
  assert.match(panel('idle'), /待命.*截止.*下次复核.*A（待命）、B（等待外部条件）.*恢复.*暂停复核/s);
  assert.match(running, /G-0002/);
  for (const status of ['paused', 'blocked']) assert.match(panel(status), /恢复/);
  for (const status of ['completed', 'cancelled', 'limit', undefined]) assert.doesNotMatch(panel(status), /取消目标|恢复/);
});
