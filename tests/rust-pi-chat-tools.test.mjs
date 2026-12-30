import assert from 'node:assert/strict';
import {spawn, spawnSync} from 'node:child_process';
import {once} from 'node:events';
import {mkdirSync, mkdtempSync, readFileSync, writeFileSync} from 'node:fs';
import {createServer} from 'node:https';
import {join, resolve} from 'node:path';
import {createInterface} from 'node:readline';
import {setTimeout as sleep} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';
import test from 'node:test';
import {Ledger} from '../src/infrastructure/ledger.mjs';
import {SqliteDispatch} from '../src/infrastructure/sqlite-dispatch.mjs';
import {Store} from '../src/infrastructure/store.mjs';
import {ContextLog} from '../src/infrastructure/context-log.mjs';
import {Trace} from '../src/infrastructure/trace.mjs';
import {providerConfigEnv} from '../src/prototypes/team-runtime-host/provider-settings.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const build = resolve(root, process.env.R4_CHAT_BUILD ?? 'tmp/g86-build');
const binary = crate => join(build, 'debug', `teamharness-${crate}`);
const crates = ['r5-sealed-api', 'team-runtime-host', 'sqlite-manual-dispatch'];
for (const crate of crates) {
  const result = spawnSync(process.env.CARGO ?? join(process.env.HOME, '.cargo/bin/cargo'),
    ['build', '--offline', '--locked', '--target-dir', build, '--manifest-path', `src/prototypes/${crate}/Cargo.toml`],
    {cwd: root, encoding: 'utf8', timeout: 90_000});
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
}

test('HTTP chat uses default Pi and Rust for query, explicit speech and idle', {timeout: 30_000}, context =>
  chat(context, true));
test('creating a conversation and adding an unrelated library agent leave the active run intact', {timeout: 30_000}, context =>
  chat(context, true, undefined, false, 'C'));
test('changing the running agent still invalidates its scope with a specific reason', {timeout: 30_000}, context =>
  chat(context, true, undefined, false, 'A'));
test('empty optional-tool allowlist preserves required tools, explicit speech and idle', {timeout: 30_000}, context =>
  chat(context, false));
test('automatic compaction persists the retained suffix across removal and rejoin', {timeout: 30_000}, context =>
  chat(context, true, undefined, true));

for (const mode of ['interactive', 'acceptance', 'async', 'exhausted', 'idle', 'slice']) {
  test(`goal confirmation through HTTP and Pi: ${mode}`, {timeout: 30000}, context => chat(context, true, mode));
}

async function chat(context, allowView, mode, compact = false, changeCatalog) {
  const exhausted = mode === 'exhausted';
  const idle = mode === 'idle';
  const slice = mode === 'slice';
  const acceptance = mode === 'acceptance' || exhausted || idle || slice;
  const background = mode === 'async';
  const text = `${idle ? '/goal --duration=4h --hold-until-deadline @A ' : mode ? '/goal @A ' : ''}当前团队在做什么？`;
  const report = exhausted ? '[GOAL_EXHAUSTED] 已完成规则测试，缺少浏览器，无法实玩' : `${mode ? '[GOAL_DONE] ' : ''}当前有一项团队任务`;
  const work = mkdtempSync(join(root, 'tmp/g86-chat-'));
  const runtime = join(work, 'chat.r5-runtime');
  mkdirSync(runtime);
  const file = join(runtime, 'team.manual-dispatch-fixture.sqlite');
  const seed = new Store(file);
  try {
    for (const marker of ['rust-r4-candidate', 'rust-manual-dispatch', 'r5-runtime-writer']) seed.put(`fixture:${marker}`, true);
    seed.put('fixture:rust-r4-recovery-team', 'fixture');
    seed.put('control:run-generation', 7);
    seed.put('conversation-permission', 'read-only');
    seed.put('active-profile', 'local');
    seed.put('agent-library:A:1', {id: 'A', version: 1, profile: 'local', prompt: 'fixture', tools: ['trace']});
    if (!mode && allowView) seed.put('agent-library:B:1', {id: 'B', version: 1, profile: 'local', prompt: 'other', tools: ['trace']});
    if (!allowView) seed.put('agent-settings:A', {tools: []});
    const ledger = new Ledger(seed, {teamId: 'fixture', participants: ['A']});
    new SqliteDispatch(seed);
    new Trace(seed).initialize();
    if (compact) new ContextLog(seed, 'context-history:agent:A').append([
      {type: 'message', id: 'older', parentId: null, timestamp: new Date().toISOString(),
        workspaceChange: {filename:'session',text:'former assignment'},
        harnessSnapshot: {prompt:'old global rules',version:1},
        message: {role: 'user', content: [{type: 'text', text: 'historical marker '.repeat(1800)}], timestamp: 1}},
      {type: 'message', id: 'recent', parentId: 'older', timestamp: new Date().toISOString(),
        workspaceChange: {filename:'session',text:'outdated assignment'},
        message: {role: 'user', content: [{type: 'text', text: 'recent marker'}], timestamp: 2}},
    ]);
  } finally { seed.close(); }

  const key = join(work, 'key.pem');
  const cert = join(work, 'cert.pem');
  const generated = spawnSync('openssl', ['req', '-x509', '-nodes', '-newkey', 'rsa:2048', '-days', '1',
    '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1', '-keyout', key, '-out', cert],
  {encoding: 'utf8'});
  assert.ifError(generated.error);
  assert.equal(generated.status, 0, generated.stderr);

  const calls = [];
  const errors = [];
  const steps = [
    ...(mode ? [['ask_for_confirmation', {background: '试验背景', question: '选哪一个？', options: ['甲', '乙'], ...(background ? {async: true} : {})}]]
      : allowView ? [['trace', {query: '当前团队'}]] : []),
    ...(background ? [['broadcast', {audience: 'user', type: 'update', subject: '独立部分', text: '已推进独立部分'}], ['trace', {query: '选乙并继续'}]] : []),
    ...(acceptance ? [['broadcast', {audience: 'user', type: 'update', subject: '授权', text: '[GOAL_BLOCKED] 需要授权'}]] : []),
    ...(!mode ? [['broadcast', {type: 'private', subject: '私密说明', text: '仅用户可见标记', audience: 'user'}]] : []),
    ...(mode === 'interactive' ? [['stop_working', {reason: '[GOAL_DONE] 仅写在停工理由中'}]] : []),
    ['broadcast', {text: report, type: 'update', subject: '团队任务', audience: 'user'}],
    ['stop_working', {reason: '已回复', ...(idle ? {status: 'wait'} : {})}],
  ];
  if (slice) steps.splice(3, 1, ...Array.from({length: 27}, () => ['trace', {query: '当前团队'}]));
  const server = createServer({cert: readFileSync(cert), key: readFileSync(key)}, async (request, response) => {
    try {
      assert.equal(request.method, 'POST');
      assert.equal(request.url, '/v1/chat/completions');
      assert.equal(request.headers.authorization, 'Bearer g86-synthetic-key');
      let raw = '';
      for await (const chunk of request) raw += chunk;
      const body = JSON.parse(raw);
      if (compact && !body.tools) {
        assert(raw.includes('historical marker'));
        writeFileSync(config, JSON.stringify({...JSON.parse(readFileSync(config)), harness_system_prompt: {prompt:'new global rules',version:2}}));
        return sendReply(response, [], 'condensed marker');
      }
      const runtime = body.messages.find(message => message.role === 'user' && message.content?.startsWith?.('[Harness 运行说明'));
      assert.match(runtime.content, /【Git 认证】.*GIT_ASKPASS.*GIT_TERMINAL_PROMPT=0 git -c credential\.helper= fetch/);
      assert.match(runtime.content, /点对点双方和摘要.*消息详情.*补报讨论双方/);
      if (compact && !raw.includes('Personal prompt: Agent B@')) {
        assert.equal(body.messages[0].content, 'new global rules');
        assert.doesNotMatch(raw,/old global rules|future global rules/);
        writeFileSync(config, JSON.stringify({...JSON.parse(readFileSync(config)), harness_system_prompt: {prompt:'future global rules',version:3}}));
        assert(!raw.includes('historical marker'));
        assert(raw.includes('condensed marker'));
        assert.match(body.messages[1].content,/当前会话指挥官/);
        assert.doesNotMatch(raw,/former assignment|outdated assignment/);
      }
      if (compact && process.platform !== 'win32') {
        assert.match(runtime.content, /内存调度.*80%.*60%.*memory_limit/);
        assert.equal(body.messages.filter(message => message.content?.includes('[Harness 运行状态')).length, 1);
        assert.match(body.messages.pop().content, /当前时间 .*Z；服务进程树 RSS \d+\/4096 MiB.*内存准入：开放/);
      }
      const index = calls.push(body) - 1;
      if (changeCatalog === 'C' && index === 0) {
        const created = await fetch(`http://${address}/api/v2/conversations`, {method: 'POST',
          headers: {'Content-Type': 'application/json'},
          body: JSON.stringify({title: 'Parallel session', agents: ['A'], permission_mode: 'read-only'})});
        assert.equal(created.status, 200, await created.text());
      }
      if (changeCatalog && index === 1) {
        const catalog = new Store(file);
        try { catalog.put(`agent-library:${changeCatalog}:2`, {id: changeCatalog, version: 2, profile: 'local', prompt: 'changed'}); }
        finally { catalog.close(); }
      }
      assert.equal(body.model, 'g86-local');
      assert.equal(body.stream, true);
      if (idle) assert.match(body.messages.at(-1).content, /目标截止 .*Z，剩余 \d+ 秒/);
      if (!mode && allowView && index >= steps.length) {
        if (body.messages.some(message => message.content?.includes('Personal prompt: Agent B@'))) {
          assert(!raw.includes('仅用户可见标记'));
          assert(!body.messages.some(message => message.role === 'assistant' || message.role === 'tool'));
          return sendReply(response, [stop('other-member')]);
        }
        const previous = calls[steps.length - 1].messages;
        assert.deepEqual(body.messages.slice(0, previous.length), previous);
        assert.equal(body.messages[previous.length].tool_calls[0].function.name, 'stop_working');
        assert.equal(body.messages[previous.length + 1].tool_call_id, `call-${steps.length - 1}`);
        assert.equal(body.messages.filter(message => message.role === 'user' && message.content.includes(text)).length, 1);
        assert.match(body.messages.at(-2).content, /全体共享.*点名：A.*你是被点名成员.*重新加入后继续/);
        assert.doesNotMatch(body.messages.at(-1).content, /并向用户答复/);
        return sendReply(response, [['rejoined', 'stop_working', {reason:'重新加入后已完成复核'}]]);
      }
      const names = ['ask_for_confirmation', 'broadcast', 'send_message', 'stop_working', 'trace', 'update_workspace_prompt'];
      assert.deepEqual(body.tools.map(tool => tool.function.name).sort(),
        names);
      assert(body.messages.some(message => message.role === 'user' && message.content.includes('当前团队在做什么')));
      if (background && index === 1) {
        assert.equal(JSON.parse(body.messages.find(message => message.tool_call_id === 'call-0').content).status, 'queued');
      } else if (background && index === 2) {
        const state = await (await fetch(`http://${address}/api/v2/state`)).json();
        assert.equal(state.questions[0].question, '选哪一个？');
        assert.equal(JSON.parse(state.messages.at(-1).body).text, '已推进独立部分');
        assert.equal(state.pending_async_tools, 1);
        assert(!body.messages.some(message => message.tool_call_id?.startsWith('th-result-')));
        const response = await fetch(`http://${address}/api/v2/chat`, {method: 'POST',
          headers: {'Content-Type': 'application/json'}, body: JSON.stringify({text: '/goal answer Q-0001 "选乙并继续"'})});
        assert.equal(response.status, 200, await response.text());
      } else if (background && index === 3) {
        const answers = body.messages.filter(message => message.role === 'tool' && message.tool_call_id?.startsWith('th-result-'));
        assert.equal(answers.length, 1);
        assert.match(answers[0].content, /选乙并继续/);
        assert.deepEqual(JSON.parse(body.messages.find(message => message.tool_call_id === 'call-2').content).hits, []);
      } else if (acceptance && index > 0 && index < 3) {
        const result = body.messages.find(message => message.tool_call_id === `call-${index - 1}`);
        assert(result?.content.includes('当前目标被用户设置为非阻塞目标，请在尽可能推进目标的前提下自行判断'));
      } else if (mode === 'interactive' && index === 1) {
        assert(body.messages.some(message => message.content?.includes('选乙并继续')));
      } else if (mode === 'interactive' && index === 2) {
        assert.match(body.messages.at(-1).content, /goal_report_required.*broadcast/);
      } else if (allowView && index === 1) {
        const result = body.messages.find(message => message.tool_call_id === 'call-0');
        assert(result?.content.includes('当前团队在做什么'));
        assert(!result.content.includes('private fixture body'));
      }
      if (!slice && index === steps.length - 1) {
        const result = body.messages.find(message => message.tool_call_id === `call-${index - 1}`);
        assert.equal(JSON.parse(result.content).source, 'A');
      }
      const [name, args] = steps[index];
      const delta = {content: '内部模型草稿', tool_calls: [
        {index: 0, id: `call-${index}`, type: 'function', function: {name, arguments: JSON.stringify(args)}},
      ]};
      const frame = (value, reason) => `data: ${JSON.stringify({choices: [
        {index: 0, delta: value, finish_reason: reason},
      ]})}\n\n`;
      response.writeHead(200, {'Content-Type': 'text/event-stream'});
      response.end(frame(delta, null) + frame({}, 'tool_calls') + 'data: [DONE]\n\n');
    } catch (error) {
      errors.push(error.message);
      response.destroy();
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  context.after(async () => {
    server.closeAllConnections();
    await new Promise(done => server.close(done));
  });
  const config = join(work, 'provider.json');
  writeFileSync(config, JSON.stringify({active: 'local', providers: {loopback: {
    provider_id: 'loopback', api: 'openai-chat-completions', network: true,
    base_url: `https://127.0.0.1:${server.address().port}/v1`, credential_ref: 'env:G86_PROVIDER_KEY',
  }}, profiles: {local: {
    provider: 'loopback', model: 'g86-local', workspace: work, timeout_ms: 5000, system_prompt: 'fixture',
    ...(compact ? {context_window: 12000, max_output: 2048, compaction: {reserveTokens: 4000, keepRecentTokens: 500}} : {}),
  }}}));

  const candidate = spawn(binary(crates[0]), ['serve-runtime', file, ...crates.slice(1).map(binary), '--pi-node',
    process.execPath], {cwd: root, env: {...process.env, NODE_EXTRA_CA_CERTS: cert,
    ...(compact && process.platform !== 'win32' ? {TEAMHARNESS_MEMORY_LIMIT: '4096', TEAMHARNESS_WORKER_TURNS: '2'} : {}),
    [providerConfigEnv]: config, G86_PROVIDER_KEY: 'g86-synthetic-key', TEAMHARNESS_FIXTURE_EXIT_ON_STDIN_EOF: '1',
    TEAMHARNESS_ACCEPTANCE: acceptance ? '1' : '0'},
  stdio: ['pipe', 'pipe', 'pipe']});
  const lines = createInterface({input: candidate.stdout});
  const closed = once(candidate, 'close');
  let diagnostics = '';
  candidate.stderr.on('data', chunk => { diagnostics += chunk; });
  context.after(async () => {
    candidate.stdin.end();
    const guard = setTimeout(() => candidate.kill(), 3000);
    try { await closed; } finally { clearTimeout(guard); }
  });
  const ready = await Promise.race([once(lines, 'line'), closed.then(() => null)]);
  assert(ready, diagnostics);
  const {address} = JSON.parse(ready[0]);
  assert.match(address, /^127\.0\.0\.1:[1-9]\d*$/);
  assert.notEqual(address, '127.0.0.1:8765');
  const send = await fetch(`http://${address}/api/v2/chat`, {method: 'POST',
    headers: {'Content-Type': 'application/json'}, body: JSON.stringify({text})});
  assert.equal(send.status, 200, await send.clone().text());
  assert.equal((await send.json()).deferred, false);
  let state;
  for (let attempt = 0; attempt < 350; attempt++) {
    const response = await fetch(`http://${address}/api/v2/state`, {signal: AbortSignal.timeout(5000)});
    assert.equal(response.status, 200);
    state = await response.json();
    if (mode === 'interactive' && state.goals[0]?.member_status.A === 'waiting' && !state.questions[0]?.answer) {
      assert.equal(state.questions[0].question, '选哪一个？');
      const answer = await fetch(`http://${address}/api/v2/chat`, {method: 'POST',
        headers: {'Content-Type': 'application/json'}, body: JSON.stringify({text: '/goal answer Q-0001 "选乙并继续"'})});
      assert.equal(answer.status, 200, await answer.text());
    }
    if (errors.length || ((changeCatalog || calls.length === steps.length) && !state.running.length && !state.queued.length)) break;
    await sleep(20);
  }
  assert.deepEqual(errors, [], diagnostics);
  if (changeCatalog === 'A') {
    assert.match(diagnostics, /dispatch_needs_check id=1 reason=tool_permission/);
    assert.equal(calls.length, 2);
    assert.deepEqual(state.messages.map(message => message.kind), ['user']);
    return;
  }
  assert.equal(calls.length, steps.length, diagnostics);
  if (compact && process.platform !== 'win32') assert.match(diagnostics, /worker_resumed dispatch=1 pid=\d+/);
  assert.deepEqual(state.running, []);
  assert.deepEqual(state.queued, []);
  if (slice) {
    assert.equal(calls.length, 30);
    assert.equal(state.goals[0].status, 'idle');
    assert.equal(state.goals[0].member_status.A, 'wait');
    assert.equal(state.dispatch_needs_check?.length ?? 0, 0);
    candidate.stdin.end();
    return;
  }
  if (!mode) {
    assert.equal(state.messages[1].kind, 'private_user');
    assert.deepEqual(state.messages[1].targets, []);
    assert.equal(JSON.parse(state.messages[1].body).text, '仅用户可见标记');
  }
  assert.equal(state.messages.at(-1).kind, 'speech');
  assert.deepEqual(JSON.parse(state.messages.at(-1).body), {type: 'update', subject: 'A暂停当前工作', text: '已回复'});
  assert.equal(JSON.parse(state.messages.at(-2).body).subject, '团队任务');
  assert.deepEqual(state.messages.slice(0, -1).filter(item => item.kind !== 'private_user').map(({kind, source, body}) => [kind, source, kind === 'speech' ? JSON.parse(body).text : body]),
    [['user', 'user', text], ...(background ? [['speech', 'A', '已推进独立部分']] : []), ['speech', 'A', report]]);
  if (mode) {
    assert.deepEqual(state.messages[0].goal_ids, ['G-0001']);
    assert.deepEqual(state.messages.at(-1).goal_ids, ['G-0001']);
    assert.equal(state.goals[0].status, exhausted ? 'blocked' : idle ? 'idle' : 'completed');
    if (idle) {
      assert.equal(state.goals[0].member_status.A, 'wait');
      assert(state.goals[0].next_review_at < state.goals[0].deadline_at);
    }
    if (exhausted) {
      assert.equal(state.goals[0].member_status.A, 'exhausted');
      assert.match(state.goals[0].reason, /缺少浏览器/);
    }
    assert.equal(state.goals[0].round, 1);
    assert.equal(state.goals[0].non_blocking, acceptance);
    assert.deepEqual(state.questions.map(question => question.answer), acceptance ? [] : ['选乙并继续']);
  }
  const reopened = new Store(file);
  try {
    if (background || mode === 'interactive') {
      const ledger = new Ledger(reopened, {teamId: 'fixture'});
      const notices = batch => batch.messages.filter(message => message.streamKind.startsWith('question'));
      const busy = ledger.preload('B', {wake: false});
      assert.deepEqual(notices(busy), []);
      const awake = ledger.preload('B', {...busy, wake: true});
      assert.deepEqual(notices(awake).map(message => message.delivery), ['deferred', 'deferred']);
      assert.match(notices(awake)[0].content[0].text, /选哪一个/);
      assert.match(notices(awake)[1].content[0].text, /选乙并继续/);
      assert.deepEqual(notices(ledger.preload('B', awake)), []);
      assert.deepEqual(notices(ledger.preload('A')), []);
    }
    assert.equal(reopened.database.prepare("SELECT state FROM ledger_agent_state WHERE agent='A'").get().state, 'idle');
    assert.equal(reopened.database.prepare("SELECT count(*) AS count FROM ledger_agent_wait").get().count, 0);
    assert.equal(reopened.database.prepare('SELECT count(*) AS count FROM team_dispatch').get().count, mode === 'interactive' ? 2 : 1);
  } finally { reopened.close(); }
  if (!mode && allowView) {
    for (const command of ['/add_agent @B', '/remove_agent @A', '/add_agent @A', '@A 重新加入后继续']) {
      const response = await fetch(`http://${address}/api/v2/chat`, {method: 'POST',
        headers: {'Content-Type': 'application/json'}, body: JSON.stringify({text: command})});
      assert.equal(response.status, 200, await response.text());
    }
    for (let attempt = 0; attempt < 250; attempt++) {
      const state = await (await fetch(`http://${address}/api/v2/state`)).json();
      if (errors.length || (!state.running.length && !state.queued.length && calls.length > steps.length)) break;
      await sleep(20);
    }
    assert.deepEqual(errors, []);
    assert.equal(calls.length, steps.length + 1, diagnostics);
    const check = new Store(file);
    try {
      const ledger = new Ledger(check, {teamId: 'fixture'});
      const pauses = ledger.listMessages().filter(item => item.kind === 'speech' && item.body.includes('重新加入后已完成复核'));
      assert.equal(pauses.length, 1);
      const pause = ledger.preload('B').messages.find(message => message.teamMessageId === pauses[0].id);
      assert.match(pause.content[0].text, /Agent A 结束本轮工作，公开停工理由/);
      assert.doesNotMatch(pause.content[0].text, /向用户回复/);
      assert.deepEqual(JSON.parse(pauses[0].body), {type:'update', subject:'A暂停当前工作', text:'重新加入后已完成复核'});
      const received = wake => ledger.preload('B', {wake}).messages.some(message =>
        message.content[0].text.includes('你是知悉成员，无需转达') && message.content[0].text.includes('重新加入后继续'));
      assert.equal(received(false), false);
      assert.equal(received(true), true);
    } finally { check.close(); }
  }
  candidate.stdin.end();
  assert.deepEqual(await closed, [0, null]);
  assert(!diagnostics.includes('内部模型草稿') && !diagnostics.includes('g86-synthetic-key'));
}

const speech = (id, text, options = {}) => [id, 'broadcast', {audience: 'user', type: 'chat', subject: '团队公告', text, ...options}];
const stop = id => [id, 'stop_working', {reason: '合成测试结束'}];

function sendReply(response, calls = [], text) {
  const delta = calls.length ? {tool_calls: calls.map(([id, name, args], index) => ({
    index, id, type: 'function', function: {name, arguments: JSON.stringify(args)},
  }))} : {content: text};
  const frame = (value, reason) => `data: ${JSON.stringify({choices: [{index: 0, delta: value, finish_reason: reason}]})}\n\n`;
  response.writeHead(200, {'Content-Type': 'text/event-stream'});
  response.end(frame(delta, null) + frame({}, calls.length ? 'tool_calls' : 'stop') + 'data: [DONE]\n\n');
}

for (const scenario of ['team broadcast', 'team preload', 'user broadcast', 'async broadcast'])
test(`Pi pairs broadcast conflict with publication on ${scenario}`, {timeout: 30_000}, async context => {
  const teamOnly = scenario === 'team broadcast';
  const winningKind = teamOnly ? 'team_broadcast' : 'speech';
  const background = scenario === 'async broadcast';
  const work = mkdtempSync(join(root, 'tmp/g120-channel-'));
  const runtime = join(work, 'channel.r5-runtime');
  mkdirSync(runtime);
  const file = join(runtime, 'team.manual-dispatch-fixture.sqlite');
  const seed = new Store(file);
  try {
    for (const marker of ['rust-r4-candidate', 'rust-manual-dispatch', 'r5-runtime-writer']) seed.put(`fixture:${marker}`, true);
    seed.put('fixture:rust-r4-recovery-team', 'fixture');
    seed.put('control:run-generation', 7);
    seed.put('conversation-permission', 'read-only');
    const ledger = new Ledger(seed, {teamId: 'fixture'});
    for (const agent of ['A', 'B']) {
      ledger.addAgent(agent);
      seed.put(`agent-library:${agent}:1`, {id: agent, version: 1, profile: 'local', prompt: 'fixture',
        tools: ['trace']});
    }
    new SqliteDispatch(seed);
    new Trace(seed).initialize();
  } finally { seed.close(); }
  const key = join(work, 'key.pem');
  const cert = join(work, 'cert.pem');
  const generated = spawnSync('openssl', ['req', '-x509', '-nodes', '-newkey', 'rsa:2048', '-days', '1',
    '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1', '-keyout', key, '-out', cert],
  {encoding: 'utf8'});
  assert.ifError(generated.error);
  assert.equal(generated.status, 0, generated.stderr);

  const winner = '已提交的明确公告';
  const stale = '不允许提交的过时公告';
  const duplicate = '同批重复过时公告';
  const peer = '独立的仅团队预装';
  const bare = ['内部正式回复一', '内部正式回复二'];
  const initial = [];
  const received = [];
  const errors = [];
  const audited = ['trace'];
  const advertised = new Set();
  let speaker;
  const server = createServer({cert: readFileSync(cert), key: readFileSync(key)}, async (request, response) => {
    try {
      assert.equal(request.url, '/v1/chat/completions');
      assert.equal(request.headers.authorization, 'Bearer g120-fixture');
      let raw = '';
      for await (const chunk of request) raw += chunk;
      const {messages, tools, stream} = JSON.parse(raw);
      assert.equal(stream, true);
      for (const name of ['send_message', 'trace', 'stop_working']) assert(tools.some(tool => tool.function.name === name));
      for (const tool of tools) advertised.add(tool.function.name);
      received.push(messages);
      const used = id => messages.some(message => message.tool_call_id === id);
      const conflict = messages.find(message => message.content?.includes('channel_conflict'));
      if (conflict) assert.match(conflict.content, /判断是否需要重发，以及重发时应发送什么内容/);
      if (background && messages.some(message => message.content?.includes('channel_conflict'))) {
        const index = messages.findIndex(message => message.content?.includes('channel_conflict'));
        assert.equal(messages[index].role, 'tool');
        assert.equal(messages[index - 1].tool_calls[0].id, messages[index].tool_call_id);
        assert(messages[index].content.split('channel_conflict')[0].includes(winner));
        return sendReply(response, [stop('after-conflict')]);
      }
      if (used('winner')) {
        assert.equal(initial.length, 2);
        assert(!initial[1].headersSent, JSON.stringify(messages.slice(-5)));
        const reader = new Store(file);
        let publication;
        try { publication = new Ledger(reader, {teamId: 'fixture'}).listMessages().find(message => message.kind === winningKind); }
        finally { reader.close(); }
        assert.equal(JSON.parse(publication.body).text, winner);
        speaker = publication.source;
        assert(!messages.some(message => message.role === 'user' && message.content.includes(winner)));
        sendReply(initial[1], background ? [speech('stale', stale, {async: true})] :
          scenario === 'user broadcast' ? [speech('stale', stale)] :
          [speech('stale', stale), ['sibling', 'trace', {query: ''}],
          speech('stale-repeat', duplicate), ['after-conflict', 'trace', {action: 'list', limit: 1}]]);
        return sendReply(response, [stop('winner-stop')]);
      }
      if (used('stale')) {
        if (background) {
          assert.match(messages.find(message => message.tool_call_id === 'stale').content, /queued/);
          assert(!messages.some(message => message.content?.includes('channel_conflict')));
          return sendReply(response, [stop('background-stop')]);
        }
        const batch = messages.findIndex(message => message.tool_calls?.some(call => call.id === 'stale'));
        assert(batch >= 0);
        if (scenario === 'user broadcast') {
          assert.equal(messages[batch + 1].role, 'tool');
          assert.equal(messages[batch + 1].tool_call_id, 'stale');
          assert.match(messages[batch + 1].content, /channel_conflict.*未发送/);
          assert(messages[batch + 1].content.split('channel_conflict')[0].includes(winner));
          return sendReply(response, [stop('after-conflict')]);
        }
        const results = messages.slice(batch + 1, batch + 5);
        assert.deepEqual(results.map(message => [message.role, message.tool_call_id]),
          [['tool', 'sibling'], ['tool', 'stale-repeat'], ['tool', 'after-conflict'], ['tool', 'stale']]);
        assert.equal(results.filter(message => message.content.includes('channel_conflict')).length, 1);
        assert.match(results.at(-1).content, /channel_conflict.*信道冲突/);
        assert.match(results[1].content, /已跳过/);
        for (const result of [results[0], results[2]]) assert.doesNotThrow(() => JSON.parse(result.content));
        const publication = results.at(-1);
        assert(publication.content.includes(teamOnly ? 'team_broadcast' : `Agent ${speaker} 向用户回复`));
        assert.match(publication.content, teamOnly ? /M-\d+.*向全队广播｜用户可见/ : /M-\d+.*向用户回复｜延迟同步给你/);
        assert(publication.content.split('channel_conflict')[0].includes(winner));
        assert.equal(messages.filter(message => message.role === 'user' && message.content.includes(winner)).length, 0);
        if (scenario === 'team preload') assert(messages.slice(batch + 5).some(message => message.role === 'user' && message.content.includes(peer)));
        if (messages.some(message => message.role === 'user' && message.content.includes('重要信息请显式调用'))) {
          assert.equal(messages.filter(message => message.role === 'user' && message.content.includes('重要信息请显式调用')).length, 1);
          assert.equal(messages.filter(message => message.role === 'tool').length, 4);
          return sendReply(response, [], bare[1]);
        }
        return sendReply(response, [], bare[0]);
      }
      initial.push(response);
      assert(initial.length <= 2);
      if (initial.length === 2) {
        const calls = [speech('winner', winner, {audience: teamOnly ? 'team' : 'user'})];
        if (scenario === 'team preload') calls.push(speech('peer', peer, {audience: 'team'}));
        sendReply(initial[0], calls);
      }
    } catch (error) {
      errors.push(error.stack);
      response.destroy();
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  context.after(async () => {
    server.closeAllConnections();
    await new Promise(done => server.close(done));
  });
  const config = join(work, 'provider.json');
  writeFileSync(config, JSON.stringify({active: 'local', providers: {loopback: {
    provider_id: 'loopback', api: 'openai-chat-completions', network: true,
    base_url: `https://127.0.0.1:${server.address().port}/v1`, credential_ref: 'env:G120_KEY',
  }}, profiles: {local: {
    provider: 'loopback', model: 'g120-local', workspace: work, timeout_ms: 5000, system_prompt: 'fixture',
  }}}));
  const candidate = spawn(binary(crates[0]), ['serve-runtime', file, ...crates.slice(1).map(binary), '--pi-node',
    process.execPath], {cwd: root, env: {HOME: process.env.HOME, PATH: process.env.PATH, NODE_EXTRA_CA_CERTS: cert,
    [providerConfigEnv]: config, G120_KEY: 'g120-fixture', TEAMHARNESS_FIXTURE_EXIT_ON_STDIN_EOF: '1'},
  stdio: ['pipe', 'pipe', 'pipe']});
  candidate.stdin.on('error', () => {});
  const lines = createInterface({input: candidate.stdout});
  const closed = once(candidate, 'close');
  let diagnostics = '';
  candidate.stderr.on('data', chunk => { diagnostics += chunk; });
  context.after(async () => {
    candidate.stdin.end();
    const guard = setTimeout(() => candidate.kill(), 3000);
    try { assert.deepEqual(await closed, [0, null], diagnostics); } finally { clearTimeout(guard); }
  });
  const ready = await Promise.race([once(lines, 'line', {signal: AbortSignal.timeout(6000)}), closed.then(() => null)]);
  assert(ready, diagnostics);
  const {address} = JSON.parse(ready[0]);
  assert.match(address, /^127\.0\.0\.1:[1-9]\d*$/);
  assert.notEqual(address, '127.0.0.1:8765');
  async function request(resource, body) {
    const response = await fetch(`http://${address}/api/v2/${resource}`, {signal: AbortSignal.timeout(5000),
      ...(body && {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(body)})});
    assert.equal(response.status, 200, await response.clone().text());
    return response.json();
  }
  async function chatUntilIdle(text) {
    await request('chat', {text});
    for (let attempt = 0; attempt < 400; attempt++) {
      const state = await request('state');
      assert.deepEqual(errors, [], diagnostics);
      if (!state.running.length && !state.queued.length && !state.pending_async_tools &&
          (!background || received.some(messages => messages.some(message => message.content?.includes('channel_conflict'))))) return state;
      await sleep(20);
    }
    assert.fail('chat did not become idle');
  }
  const state = await chatUntilIdle('请完成当前并行工作');
  assert.deepEqual(errors, [], diagnostics);
  context.diagnostic(`Configured native audit tools absent from actual candidate wire: ${audited.filter(name => !advertised.has(name)).join(', ') || 'none'}`);
  assert.equal(received.length, scenario === 'user broadcast' ? 4 : 5, diagnostics);
  assert.deepEqual(state.running, []);
  assert.deepEqual(state.queued, []);
  assert.equal(state.agents.length, 2);
  assert(state.agents.every(agent => agent.state === 'idle'));
  assert.deepEqual(state.dispatch_needs_check, []);
  assert.deepEqual(state.messages.filter(message => message.kind === 'speech' && !message.external_id.startsWith('stop:')).map(({source, body}) => [source, JSON.parse(body).text]),
    teamOnly ? [] : [[speaker, winner]]);
  for (const hidden of [stale, duplicate, ...bare, '重要信息请显式调用']) assert(!JSON.stringify(state).includes(hidden));
  const reader = new Store(file);
  try {
    const dispatches = reader.database.prepare('SELECT status,context FROM team_dispatch ORDER BY id').all();
    assert(dispatches.every(row => row.status === 'finished'));
    if (background) assert.equal(JSON.parse(dispatches.at(-1).context).asyncWake, true);
    else assert.deepEqual(dispatches.map(row => JSON.parse(row.context).delivery),
      Array(scenario === 'user broadcast' ? 2 : 3).fill('preload'));
  } finally { reader.close(); }
});
