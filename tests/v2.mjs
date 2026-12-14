import assert from 'node:assert/strict';
import path from 'node:path';
import {Store} from '../src/infrastructure/store.mjs';
import {Ledger} from '../src/infrastructure/ledger.mjs';
import {ledgerTools} from '../src/application/ledger-tools.mjs';
import {isInternalTeamMessage, teamSettings, TEAM_INSTRUCTION} from '../src/application/team-runtime.mjs';
import {Runtime} from '../src/application/runtime.mjs';
import {TeamService} from '../src/application/team-service.mjs';
import {parseCommand} from '../src/application/commands.mjs';
import {config} from '../src/infrastructure/config.mjs';
import {validate} from '../src/infrastructure/tools.mjs';
import {callReply, reply, settingsFor} from './accept.mjs';

export async function v2Tests(stage, test, directory) {
  if (stage === 'all') {
    await v1Tests(test, directory);
    await v2GrantTests(test, directory);
    await v3MessageTests(test, directory);
    await v4SpeechTests(test, directory);
    await v5HardStopTests(test, directory);
    await v6FreeTalkTests(test, directory);
    await v7ReviewTests(test, directory);
    await v8StopViewTests(test, directory);
    await v9CommandTests(test, directory);
    return;
  }
  if (stage === 'V1') return v1Tests(test, directory);
  if (stage === 'V2') return v2GrantTests(test, directory);
  if (stage === 'V3') return v3MessageTests(test, directory);
  if (stage === 'V4') return v4SpeechTests(test, directory);
  if (stage === 'V5') return v5HardStopTests(test, directory);
  if (stage === 'V6') return v6FreeTalkTests(test, directory);
  if (stage === 'V7') return v7ReviewTests(test, directory);
  if (stage === 'V8') return v8StopViewTests(test, directory);
  if (stage === 'V9') return v9CommandTests(test, directory);
}

async function v1Tests(test, directory) {
  const store = new Store(path.join(directory, 'v2-ledger.sqlite'));
  const ledger = new Ledger(store);
  try {
    await test('V1 任务/事项/计划创建与解耦', () => {
      const grant = ledger.issueGrant({kind: 'new_task', message: '用户要求建立协作闭环'});
      const task = ledger.createTask({title: '人工智能协作', goal: '建立多智能体审查闭环',
        acceptance: '事件独立结项', owner: 'A', participants: ['B'], createdBy: 'user', grantId: grant.id});
      assert.equal(task.id, 'T-0001');
      assert.equal(task.status, 'active');
      const item = ledger.createEvent({kind: 'item', taskId: task.id, title: '事项评审',
        spec: '多智能体互审并给出证据', assignee: ['A', 'B'], createdBy: 'A'});
      const plan = ledger.createEvent({kind: 'plan', parentEventId: item.id,
        title: '计划拆分', spec: '按事件粒度拆分', assignee: ['B'], createdBy: 'A'});
      assert.equal(plan.task_id, task.id);
      ledger.closeEvent(plan.id, {status: 'done', evidence: '计划核对完成', by: 'B'});
      assert.equal(ledger.getTask(task.id).status, 'active');
      const standalone = ledger.createEvent({kind: 'item', title: '独立事项', createdBy: 'A'});
      assert.equal(standalone.task_id, null);
      assert.equal(ledger.view({query: 'E-0003'}).hits.length, 1);
    });

    await test('V1 中文全文检索与两字回退', () => {
      const broad = ledger.view({query: '人工智能'});
      assert(broad.hits.length >= 1);
      const three = ledger.view({query: '智能体'});
      assert(three.hits.length >= 1);
      const two = ledger.view({query: '事项'});
      assert(two.hits.length >= 1);
      const byTask = ledger.view({query: '事项', taskId: 'T-0001'});
      assert(byTask.hits.every(hit => hit.task_id === 'T-0001'));
      const byKind = ledger.view({query: '人工智能', kinds: ['task_created']});
      assert(byKind.hits.every(hit => hit.kind === 'task_created'));
    });

    await test('V1 索引可由 stream 重建且结果一致', () => {
      const before = ledger.view({query: '智能体', limit: 100}).hits.map(hit => hit.seq).sort();
      const rebuilt = ledger.rebuildIndex();
      assert.equal(rebuilt.stream, rebuilt.index);
      const after = ledger.view({query: '智能体', limit: 100}).hits.map(hit => hit.seq).sort();
      assert.deepEqual(after, before);
    });

    await test('V1 归属校验与消息挂载', () => {
      assert.throws(() => ledger.createEvent({kind: 'plan', title: '无父计划', createdBy: 'A'}),
        /计划必须挂在事项下/);
      assert.throws(() => ledger.createEvent({kind: 'item', title: '错挂', parentEventId: 'E-0001',
        createdBy: 'A'}), /只有计划可以挂在事项下/);
      const message = ledger.appendMessage({kind: 'direct', source: 'A', targets: ['B'],
        taskId: 'T-0001', eventId: 'E-0001', points: ['先核对证据', {id: 'P2', text: '再给出结论'}],
        text: '请审查这一版方案'});
      assert.equal(message.task_id, 'T-0001');
      assert.equal(message.event_id, 'E-0001');
      const hit = ledger.view({query: '发送消息'});
      assert(hit.hits.some(row => row.ref_id === message.id));
      assert.equal(ledger.view({query: '审查这一版'}).hits.length, 0);
      assert.throws(() => ledger.appendMessage({kind: 'direct', source: 'A', targets: [],
        text: '没有目标'}), /至少需要一个目标Agent/);
      assert.throws(() => ledger.appendMessage({kind: 'direct', source: 'A', targets: ['A'],
        text: '发给自己'}), /不能向自己发送/);
      assert.throws(() => ledger.appendMessage({kind: 'direct', source: 'A', targets: ['B'],
        taskId: 'T-9999', text: '错挂'}), /任务不存在/);
      const stream = ledger.streamSince(0, {kinds: ['direct_exchange']});
      assert.equal(stream.length, 1);
    });

    await test('V1 更新版本与过滤分页', () => {
      const updated = ledger.updateTask('T-0001', {priority: 8, title: '人工智能协作（修订）'});
      assert.equal(updated.revision, 2);
      assert.equal(updated.priority, 8);
      const page = ledger.view({query: '', limit: 2});
      assert.equal(page.hits.length, 2);
      assert(page.next_cursor);
      const next = ledger.view({query: '', limit: 2, cursor: page.next_cursor});
      assert(next.hits.every(hit => hit.seq < page.next_cursor));
    });
  } finally {
    store.close();
  }
}

async function v2GrantTests(test, directory) {
  const store = new Store(path.join(directory, 'v2-grant.sqlite'));
  const ledger = new Ledger(store);
  const build = grantId => ({title: '授权任务', goal: '验证授权闭环',
    acceptance: '无授权不能建单', owner: 'A', participants: ['B'], createdBy: 'A', grantId});
  try {
    await test('V2 无用户授权不能建单', () => {
      assert.throws(() => ledger.createTask(build()), /缺少用户授权/);
      assert.throws(() => ledger.issueGrant({kind: 'new_task', message: '伪造', by: 'A'}), /用户/);
    });

    await test('V2 授权一次性且可溯源', () => {
      const grant = ledger.issueGrant({kind: 'new_task', message: '用户：建立任务'});
      const task = ledger.createTask(build(grant.id));
      const used = ledger.getGrant(grant.id);
      assert(used.used_at);
      assert.equal(used.used_by, 'A');
      assert.equal(used.message, '用户：建立任务');
      assert.throws(() => ledger.createTask(build(grant.id)), /授权已使用/);
      assert.equal(task.status, 'active');
    });

    await test('V2 授权过期、类型与目标校验', async () => {
      const expired = ledger.issueGrant({kind: 'new_task', message: '过期授权', ttlMs: 1});
      await new Promise(done => setTimeout(done, 5));
      assert.throws(() => ledger.createTask(build(expired.id)), /授权已过期/);
      const first = ledger.createTask({...build(), grantId:
        ledger.issueGrant({kind: 'new_task', message: '建第一个任务'}).id});
      const second = ledger.createTask({...build(), grantId:
        ledger.issueGrant({kind: 'new_task', message: '建第二个任务'}).id});
      const wrongKind = ledger.issueGrant({kind: 'new_task', message: '类型不匹配'});
      assert.throws(() => ledger.closeTask(first.id, {evidence: '用户确认', by: 'A',
        grantId: wrongKind.id}), /授权类型不匹配/);
      const wrongTarget = ledger.issueGrant({kind: 'satisfy_task', taskId: first.id,
        message: '结项第一个任务'});
      assert.throws(() => ledger.closeTask(second.id, {evidence: '用户确认', by: 'A',
        grantId: wrongTarget.id}), /结项授权与任务不匹配/);
    });

    await test('V2 任务结项须授权，事件结项仍不影响任务', () => {
      const task = ledger.createTask({...build(), grantId:
        ledger.issueGrant({kind: 'new_task', message: '建立解耦任务'}).id});
      const item = ledger.createEvent({kind: 'item', taskId: task.id, title: '独立事项',
        createdBy: 'A'});
      ledger.closeEvent(item.id, {status: 'done', evidence: '事项证据', by: 'A'});
      assert.equal(ledger.getTask(task.id).status, 'active');
      assert.throws(() => ledger.closeTask(task.id, {evidence: '没有授权', by: 'A'}),
        /缺少用户授权/);
      ledger.issueGrant({kind: 'satisfy_task', taskId: task.id, message: '用户：任务可以结项'});
      const closed = ledger.closeTask(task.id, {outcome: 'done', evidence: '用户确认', by: 'A'});
      assert.equal(closed.status, 'done');
      assert.equal(closed.close_evidence, '用户确认');
    });

    await test('V2 用户任务原语不注册为 Agent 工具', () => {
      const names = ledgerTools(ledger, {actor: 'A'}).map(tool => tool.name);
      for (const name of ['new_task', 'satisfy_task']) assert(!names.includes(name));
      for (const name of ['team_task', 'team_event', 'satisfy_item', 'review_item', 'view']) assert(names.includes(name));
    });

    await test('V2 team_event 工具创建事项与计划', async () => {
      const toolStore = new Store(path.join(directory, 'v2-event-tools.sqlite'));
      const toolLedger = new Ledger(toolStore);
      const task = toolLedger.createTask({...build(), grantId:
        toolLedger.issueGrant({kind: 'new_task', message: '建立事件工具任务'}).id});
      const tools = ledgerTools(toolLedger, {actor: 'A'});
      const event = tools.find(tool => tool.name === 'team_event');
      const created = await event.execute('call-4', {action: 'create', kind: 'item',
        task_id: task.id, title: '工具事项'});
      assert.equal(created.details.ok, true);
      const item = JSON.parse(created.content[0].text);
      const plan = await event.execute('call-5', {action: 'create', kind: 'plan',
        parent_event_id: item.id, title: '工具计划'});
      assert.equal(plan.details.ok, true);
      assert.equal(JSON.parse(plan.content[0].text).task_id, task.id);
      const mismatch = await event.execute('call-6', {action: 'create', kind: 'plan',
        parent_event_id: item.id, task_id: 'T-9999', title: '错挂计划'});
      assert.equal(mismatch.details.ok, false);
      toolStore.close();
    });
  } finally {
    store.close();
  }
}

async function v3MessageTests(test, directory) {
  const store = new Store(path.join(directory, 'v3-message.sqlite'));
  const ledger = new Ledger(store);
  let original;
  let repliedMessage;
  const setup = () => {
    const task = ledger.createTask({title: '消息总线', goal: '点对点投递',
      acceptance: '不打断且可预装', owner: 'A', participants: ['B', 'C'], createdBy: 'A',
      grantId: ledger.issueGrant({kind: 'new_task', message: '用户：建立消息总线任务'}).id});
    const item = ledger.createEvent({kind: 'item', taskId: task.id, title: '消息事项',
      createdBy: 'A'});
    return {task, item};
  };
  const textOf = messages => messages.map(message => message.content[0].text).join('\n');
  try {
    const {task, item} = setup();
    await test('V3 点对点投递与隐私广播', () => {
      const message = original = ledger.appendMessage({kind: 'direct', source: 'A', targets: ['B', 'C'],
        taskId: task.id, eventId: item.id, points: ['先核对证据'], text: '这是内部秘密内容'});
      assert.deepEqual(message.targets, ['B', 'C']);
      assert.equal(ledger.inbox('B').length, 1);
      assert.equal(ledger.inbox('C').length, 1);
      assert.equal(ledger.inbox('A').length, 0);
      const rendered = ledger.renderInbox(ledger.inbox('B')[0]);
      assert(rendered.includes(task.id));
      assert(rendered.includes(item.id));
      assert(rendered.includes('这是内部秘密内容'));
      assert.equal(ledger.view({query: '内部秘密'}).hits.length, 0);
      const exchange = ledger.view({query: '发送消息'});
      assert(exchange.hits.some(hit => hit.kind === 'direct_exchange'));
      const row = ledger.getStream(exchange.hits.find(hit => hit.kind === 'direct_exchange').seq);
      assert(!JSON.stringify(row.payload).includes('内部秘密'));
    });

    await test('V3 预装上下文与游标推进', () => {
      const first = ledger.preload('B', {chatCursor: 0, inboxCursor: 0});
      assert(textOf(first.messages).includes('这是内部秘密内容'));
      assert(textOf(first.messages).includes('点对点'));
      const second = ledger.preload('B', {chatCursor: first.chatCursor,
        inboxCursor: first.inboxCursor});
      assert(!textOf(second.messages).includes('这是内部秘密内容'));
      const sender = ledger.preload('A', {chatCursor: 0, inboxCursor: 0});
      assert(!textOf(sender.messages).includes('这是内部秘密内容'));
    });

    await test('V3 回复回到原发送者', () => {
      const message = ledger.inbox('B')[0];
      const reply = repliedMessage = ledger.appendMessage({kind: 'reply', source: 'B', targets: [message.source],
        taskId: message.task_id, eventId: message.event_id, replyTo: message.id,
        points: ['已核对'], text: '证据在事项里'});
      assert.equal(reply.reply_to, message.id);
      const inbox = ledger.inbox('A');
      assert(inbox.some(entry => entry.id === reply.id && entry.reply_to === message.id));
      assert.equal(ledger.inbox('C').filter(entry => entry.id === reply.id).length, 0);
    });

    await test('V3 工具幂等与队伍成员校验', async () => {
      const tools = ledgerTools(ledger, {actor: 'A', participants: ['A', 'B', 'C']});
      const send = tools.find(tool => tool.name === 'send_message_to_team_member');
      const first = await send.execute('call-fixed', {action: 'send', targets: ['B'],
        task_id: task.id, text: '幂等消息'});
      assert.equal(first.details.ok, true);
      const second = await send.execute('call-fixed', {action: 'send', targets: ['B'],
        task_id: task.id, text: '幂等消息'});
      const one = JSON.parse(first.content[0].text).id;
      const two = JSON.parse(second.content[0].text).id;
      assert.equal(one, two);
      assert.equal(ledger.inbox('B').filter(entry => entry.body === '幂等消息').length, 1);
      const outside = await send.execute('call-outside', {action: 'send', targets: ['Z'],
        text: '越界'});
      assert.equal(outside.details.ok, false);
    });

    await test('V3 回复工具与越权拒绝', async () => {
      const incoming = ledger.inbox('B').find(entry => entry.id === original.id);
      const bTools = ledgerTools(ledger, {actor: 'B', participants: ['A', 'B', 'C']});
      const replyTool = bTools.find(tool => tool.name === 'reply_message');
      const replied = await replyTool.execute('call-reply', {action: 'reply',
        message_id: incoming.id, text: '收到，开始核对'});
      assert.equal(replied.details.ok, true);
      assert.equal(JSON.parse(replied.content[0].text).reply_to, incoming.id);
      const cTools = ledgerTools(ledger, {actor: 'C', participants: ['A', 'B', 'C']});
      const cReply = cTools.find(tool => tool.name === 'reply_message');
      const denied = await cReply.execute('call-denied', {action: 'reply',
        message_id: repliedMessage.id, text: '越权回复'});
      assert.equal(denied.details.ok, false);
    });
  } finally {
    store.close();
  }
}

async function v4SpeechTests(test, directory) {
  const store = new Store(path.join(directory, 'v4-speech.sqlite'));
  const ledger = new Ledger(store);
  const task = ledger.createTask({title: '广播任务', goal: '正式回复入流',
    acceptance: '全文且去重', owner: 'A', participants: ['B'], createdBy: 'A',
    grantId: ledger.issueGrant({kind: 'new_task', message: '用户：建立广播任务'}).id});
  const item = ledger.createEvent({kind: 'item', taskId: task.id, title: '广播事项',
    createdBy: 'A'});
  try {
    await test('V4 显式用户公告对用户保留全文，不进入 Agent 预装或共享检索', () => {
      const message = ledger.appendMessage({kind: 'speech', source: 'A', taskId: task.id,
        eventId: item.id, text: '这是正式回复正文'});
      assert.equal(message.kind, 'speech');
      assert.equal(message.body, '这是正式回复正文');
      assert(ledger.view({query: '正式回复正文'}).hits.some(hit => hit.ref_id === message.id));
      const preloaded = ledger.preload('B', {chatCursor: 0, inboxCursor: 0});
      assert(!preloaded.messages.map(entry => entry.content[0].text).join('\n')
        .includes('这是正式回复正文'));
      assert.deepEqual(ledger.view({query: '正式回复正文', agentContext: true}).hits, []);
      const own = ledger.preload('A', {chatCursor: 0, inboxCursor: 0});
      assert(!own.messages.map(entry => entry.content[0].text).join('\n')
        .includes('这是正式回复正文'));
    });

    await test('V4 内部提醒与裸回复从公开运行记录过滤', () => {
      assert(isInternalTeamMessage({role: 'assistant', content: [{type: 'text', text: 'bare'}]}));
      assert(isInternalTeamMessage({role: 'user', teamInternal: true, content: [{type: 'text', text: 'reminder'}]}));
      assert(!isInternalTeamMessage({role: 'assistant', content: [{type: 'toolCall', id: 'call'}]}));
    });

    await test('V4 长回复不截断且提示词要求简洁', () => {
      const long = '长'.repeat(5000);
      const message = ledger.appendMessage({kind: 'speech', source: 'A', taskId: task.id, text: long});
      assert.equal(message.body.length, 5000);
      const stream = ledger.getStream(ledger.view({query: '', kinds: ['speech'], limit: 1}).hits[0].seq);
      assert.equal(stream.payload.message.body.length, 5000);
      const settings = teamSettings({system_prompt: 'base'});
      assert(settings.system_prompt.includes(TEAM_INSTRUCTION));
      assert(settings.system_prompt.includes('audience=user'));
    });
  } finally {
    store.close();
  }
}

async function v5HardStopTests(test, directory) {
  const store = new Store(path.join(directory, 'v5-hardstop.sqlite'));
  store.put('conversation-permission', 'full-access');
  const runtime = new Runtime(store);
  const settings = config({provider_id: 'fixture', base_url: 'https://example.invalid/v1',
    api: 'openai-chat-completions', model: 'fixture-model',
    credential_ref: 'env:HARNESS_TEST_MISSING_KEY', system_prompt: 'fixture system',
    workspace: directory, network: false, tools: [], timeout_ms: 2000, max_output: 100});
  const waiting = () => (url, {signal}) => new Promise((resolve, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason), {once: true});
  });
  try {
    await test('V5 硬停止立即中断运行中的会话', async () => {
      const session = runtime.session(settings);
      const pending = runtime.prompt(session.id, '长时间运行', {transport: waiting()});
      await new Promise(done => setTimeout(done, 20));
      assert.equal(runtime.active.size, 1);
      const stopped = runtime.hardStop('用户硬停止');
      assert(stopped.includes(session.id));
      const result = await pending;
      assert.equal(result.status, 'interrupted');
      assert(result.error.includes('用户硬停止'));
      assert.equal(runtime.active.size, 0);
    });

    await test('V5 硬停止补停孤儿会话', () => {
      store.put('session:orphan', {id: 'orphan', settings, messages: [], events: [],
        status: 'running', pendingTools: [], chatCursor: 0});
      const stopped = runtime.hardStop('补停孤儿会话');
      assert(stopped.includes('orphan'));
      assert.equal(store.get('session:orphan').status, 'interrupted');
    });

    await test('V5 用户广播插到上下文末尾并唤醒目标', () => {
      const ledger = new Ledger(store);
      ledger.appendMessage({kind: 'speech', source: 'A', targets: [], text: '旧的进度汇报'});
      const message = ledger.userBroadcast({text: '立即停止并回答我', targets: ['A', 'B']});
      assert.equal(message.kind, 'user');
      assert.equal(message.source, 'user');
      const preloaded = ledger.preload('A', {chatCursor: 0, inboxCursor: 0});
      assert(preloaded.messages.at(-1).content[0].text.includes('立即停止并回答我'));
      assert.equal(ledger.agentState('A').state, 'idle');
      assert.equal(ledger.agentState('B').state, 'idle');
    });
  } finally {
    store.close();
  }
}

function makeTask(ledger, title = '自由讨论') {
  return ledger.createTask({title, goal: '对等讨论', acceptance: '无握手也能收敛',
    owner: 'A', participants: ['B', 'C'], createdBy: 'A',
    grantId: ledger.issueGrant({kind: 'new_task', message: `用户：建立${title}任务`}).id});
}

async function v6FreeTalkTests(test, directory) {
  const store = new Store(path.join(directory, 'v6-free-talk.sqlite'));
  const ledger = new Ledger(store);
  const task = makeTask(ledger);
  const item = ledger.createEvent({kind: 'item', taskId: task.id, title: '自由讨论事项',
    createdBy: 'A'});
  try {
    await test('V6 十轮自由讨论不设握手与升级', () => {
      for (let round = 0; round < 10; round += 1) {
        ledger.appendMessage({kind: 'direct', source: 'A', targets: ['B'],
          taskId: task.id, eventId: item.id, points: [`第${round}轮`],
          text: `第${round}轮方案`, externalId: `a-${round}`});
        const last = ledger.inbox('B').at(-1);
        ledger.appendMessage({kind: 'reply', source: 'B', targets: ['A'],
          taskId: task.id, eventId: item.id, replyTo: last.id,
          text: `第${round}轮回复`, externalId: `b-${round}`});
      }
      assert.equal(ledger.listReviews().length, 0);
      assert.equal(store.database.prepare(
        "SELECT name FROM sqlite_master WHERE name LIKE '%escalat%'").all().length, 0);
      assert(!Object.hasOwn(ledger.getMessage('M-0001'), 'round'));
      assert.equal(ledger.inbox('B').length, 10);
      assert.equal(ledger.inbox('A').length, 10);
    });

    await test('V6 不要求观点表完整性，也不接受握手字段', () => {
      const tools = ledgerTools(ledger, {actor: 'A', participants: ['A', 'B', 'C']});
      const send = tools.find(tool => tool.name === 'send_message_to_team_member');
      assert.throws(() => validate(send.parameters, {action: 'send', targets: ['B'],
        text: '只有正文' , agree_to_execute: true}), /未知/);
      assert.throws(() => validate(send.parameters, {action: 'send', targets: ['B'],
        text: '只有正文', points: [], opinions: []}), /未知/);
    });

    await test('V6 任意对等方向都能发起讨论', async () => {
      const tools = ledgerTools(ledger, {actor: 'C', participants: ['A', 'B', 'C']});
      const send = tools.find(tool => tool.name === 'send_message_to_team_member');
      const result = await send.execute('c-1', {action: 'send', targets: ['A', 'B'],
        task_id: task.id, text: '我也提出一个方案'});
      assert.equal(result.details.ok, true);
      assert.equal(ledger.inbox('A').at(-1).body, '我也提出一个方案');
      assert.equal(ledger.inbox('B').at(-1).body, '我也提出一个方案');
    });
  } finally {
    store.close();
  }
}

async function v7ReviewTests(test, directory) {
  const store = new Store(path.join(directory, 'v7-review.sqlite'));
  const ledger = new Ledger(store);
  const task = makeTask(ledger, '核查闭环');
  const item = ledger.createEvent({kind: 'item', taskId: task.id, title: '待核查事项',
    createdBy: 'A'});
  const second = ledger.createEvent({kind: 'item', taskId: task.id, title: '自审事项',
    createdBy: 'A'});
  try {
    await test('V7 申请、驳回、改派、通过', () => {
      const first = ledger.requestReview(item.id, {requester: 'A', reviewer: 'B',
        evidence: '已完成实现'});
      assert.equal(first.event.status, 'review_pending');
      assert.throws(() => ledger.requestReview(item.id, {requester: 'A', reviewer: 'C',
        evidence: '重复申请'}), /已有待核查申请/);
      assert.throws(() => ledger.decideReview(first.review.id, {reviewer: 'A',
        passed: true, evidence: '自审'}), /只有指定核查者/);
      const rejected = ledger.decideReview(first.review.id, {reviewer: 'B',
        passed: false, evidence: '证据不足'});
      assert.equal(rejected.event.status, 'working');
      assert.equal(rejected.review.verdict, 'rejected');
      assert.equal(ledger.getTask(task.id).status, 'active');
      const secondReview = ledger.requestReview(item.id, {requester: 'A', reviewer: 'C',
        evidence: '补充了证据'});
      const passed = ledger.decideReview(secondReview.review.id, {reviewer: 'C',
        passed: true, evidence: '已复现证据'});
      assert.equal(passed.event.status, 'done');
      assert.equal(passed.review.verdict, 'passed');
      assert.equal(ledger.getTask(task.id).status, 'active');
      assert.throws(() => ledger.requestReview(item.id, {requester: 'A', reviewer: 'B',
        evidence: '已结项'}), /不能申请结项/);
    });

    await test('V7 不能自审', () => {
      assert.throws(() => ledger.requestReview(second.id, {requester: 'A', reviewer: 'A',
        evidence: '自审'}), /不能核查自己/);
    });

    await test('V7 原生工具完成一次申请与核查', async () => {
      const toolStore = new Store(path.join(directory, 'v7-tools.sqlite'));
      const toolLedger = new Ledger(toolStore);
      const toolTask = makeTask(toolLedger, '工具核查');
      const toolItem = toolLedger.createEvent({kind: 'item', taskId: toolTask.id,
        title: '工具待核查', createdBy: 'A'});
      const a = ledgerTools(toolLedger, {actor: 'A', participants: ['A', 'B', 'C']});
      const b = ledgerTools(toolLedger, {actor: 'B', participants: ['A', 'B', 'C']});
      const request = a.find(tool => tool.name === 'satisfy_item');
      const decide = b.find(tool => tool.name === 'review_item');
      const requested = await request.execute('call-r1', {action: 'request',
        event_id: toolItem.id, reviewer: 'B', evidence: '工具证据'});
      assert.equal(requested.details.ok, true);
      const reviewId = JSON.parse(requested.content[0].text).review.id;
      const decided = await decide.execute('call-d1', {action: 'decide',
        review_id: reviewId, passed: true, evidence: '工具复核通过'});
      assert.equal(decided.details.ok, true);
      assert.equal(JSON.parse(decided.content[0].text).event.status, 'done');
      toolStore.close();
    });

    await test('V7 申请与裁决自动唤醒对方', async () => {
      const wakeStore = new Store(path.join(directory, 'v7-wake.sqlite'));
      const wakeLedger = new Ledger(wakeStore);
      const wakeTask = makeTask(wakeLedger, '唤醒核查');
      const wakeItem = wakeLedger.createEvent({kind: 'item', taskId: wakeTask.id,
        title: '待核查事项', createdBy: 'A'});
      const calls = [];
      const notify = by => (targets, context) => calls.push({by, targets, context});
      const a = ledgerTools(wakeLedger, {actor: 'A', participants: ['A', 'B'],
        onMessage: notify('A'), waitDeadline: () => Date.now() + 5000});
      const b = ledgerTools(wakeLedger, {actor: 'B', participants: ['A', 'B'],
        onMessage: notify('B')});
      const request = await a.find(tool => tool.name === 'satisfy_item').execute('wake-1',
        {action: 'request', event_id: wakeItem.id, reviewer: 'B', evidence: '申请证据'});
      assert.equal(request.details.ok, true);
      assert.equal(request.details.endTurn, true);
      assert.deepEqual(calls[0].targets, ['B']);
      const reviewId = JSON.parse(request.content[0].text).review.id;
      assert.equal(wakeLedger.agentWait('A').ref_id, reviewId);
      wakeLedger.putAgentState('A', {state: 'waiting'});
      wakeLedger.resolveWait('A', 'review', 'unrelated');
      assert.equal(wakeLedger.agentState('A').state, 'waiting');
      const decided = await b.find(tool => tool.name === 'review_item').execute('wake-2',
        {action: 'decide', review_id: reviewId, passed: true, evidence: '复核通过'});
      assert.equal(decided.details.ok, true);
      assert.deepEqual(calls[1].targets, ['A']);
      assert.equal(wakeLedger.agentWait('A'), undefined);
      assert.equal(wakeLedger.agentState('A').state, 'idle');
      assert.match(JSON.stringify(wakeLedger.preload('A').messages), new RegExp(reviewId));
      assert.doesNotMatch(JSON.stringify(wakeLedger.preload('C').messages), new RegExp(reviewId));
      wakeStore.close();
    });
  } finally {
    store.close();
  }
}

async function v8StopViewTests(test, directory) {
  const store = new Store(path.join(directory, 'v8-stop-view.sqlite'));
  store.put('conversation-permission', 'full-access');
  const ledger = new Ledger(store, {participants: ['A', 'B', 'C']});
  const task = makeTask(ledger, '停止与检索');
  const item = ledger.createEvent({kind: 'item', taskId: task.id, title: '检索事项',
    createdBy: 'A'});
  try {
    await test('V8 stop_working 清除等待并立即空闲', () => {
      ledger.putAgentState('A', {state: 'waiting'});
      ledger.beginWait('A', 'review', 'fixture', Date.now() + 5000);
      const state = ledger.stopWorking('A', '停止当前工作');
      assert.equal(state.state, 'idle');
      assert.equal(ledger.agentWait('A'), undefined);
    });

    await test('V8 stop_working 工具', async () => {
      const tools = ledgerTools(ledger, {actor: 'A', participants: ['A', 'B']});
      const stop = tools.find(tool => tool.name === 'stop_working');
      const result = await stop.execute('call-stop', {action: 'stop', reason: '等待新指令'});
      assert.equal(result.details.ok, true);
      assert.equal(ledger.agentState('A').state, 'idle');
    });

    await test('V8 view 检索并附加指定 Agent 会话', async () => {
      const sessions = {latest: name => ({id: `S-${name}`, messages: [
        {role: 'assistant', content: [{type: 'text', text: `${name} 的会话内容`}]}]})};
      const tools = ledgerTools(ledger, {actor: 'A', participants: ['A', 'B', 'C'],
        sessions});
      const view = tools.find(tool => tool.name === 'view');
      const result = await view.execute('call-view', {action: 'query', query: '检索事项',
        include_session: ['A', 'C']});
      assert.equal(result.details.ok, true);
      const body = JSON.parse(result.content[0].text);
      assert(body.hits.length >= 1);
      assert.equal(body.sessions.length, 2);
      assert(body.sessions[0].messages[0].text.includes('A 的会话内容'));
      const friendly = await view.execute('call-view-friendly',
        {kinds: ['item'], event_id: item.id});
      assert.equal(friendly.details.ok, true);
      assert(JSON.parse(friendly.content[0].text).hits
        .some(hit => hit.kind === 'event_created' && hit.ref_id === item.id));
      const aliased = await view.execute('call-view-aliased',
        {action: 'search', query: '检索事项', kinds: ['item']});
      assert.equal(aliased.details.ok, true);
    });

    await test('V8 会话超限被截断且无会话时报错', async () => {
      const huge = {latest: name => ({id: `S-${name}`, messages: Array.from({length: 100},
        (_, index) => ({role: 'assistant', content: [{type: 'text', text: `${index}:` + '长'.repeat(1000)}]}))})};
      const tools = ledgerTools(ledger, {actor: 'A', participants: ['A', 'B'], sessions: huge});
      const view = tools.find(tool => tool.name === 'view');
      const result = await view.execute('call-huge', {action: 'query', query: '检索事项',
        include_session: ['A']});
      const body = JSON.parse(result.content[0].text);
      assert.equal(body.truncated, true);
      assert(body.sessions[0].messages.length < 50);
      const noSessions = ledgerTools(ledger, {actor: 'A', participants: ['A', 'B']});
      const denied = await noSessions.find(tool => tool.name === 'view').execute('call-no',
        {action: 'query', query: '检索事项', include_session: ['A']});
      assert.equal(denied.details.ok, false);
    });

    await test('V8 缺少可选会话可继续，真实失败写入任务流及运行记录', async () => {
      const settings = {...settingsFor(directory), tools: ledgerTools(ledger, {actor: 'A'}).map(tool => tool.name)};
      let requests = 0;
      const service = new TeamService({store, ledger, runtime: new Runtime(store),
        settingsOf: () => settings, participants: ['A', 'B', 'C'], transport: async (url, request) => {
          if (++requests === 1) return callReply('view', {kinds: ['item'], include_session: ['default', 'C', 'A']});
          const result = JSON.parse(JSON.parse(request.body).messages.find(message => message.role === 'tool').content);
          assert.deepEqual(result.missing_sessions, ['default', 'C']);
          assert.equal(result.sessions[0].agent, 'A');
          assert(result.hits.some(hit => hit.ref_id === item.id));
          return callReply('stop_working', {action: 'stop', reason: '检索后正常结束'}, 'v8-complete');
        }});
      assert.equal((await service.run('A', {taskId: task.id})).status, 'ended');
      assert.equal(requests, 2);
      service.transport = async () => ({ok: true, json: async () => ({choices: [{
        message: {tool_calls: [{id: 'invalid', function: {name: 'view', arguments: '{'}}]}
      }]})});
      const failed = await service.run('A', {taskId: task.id, eventId: item.id});
      assert.equal(failed.status, 'error');
      assert.match(failed.error, /^malformed_tool_arguments:/);
      assert.equal(service.runtime.view(failed.session).error, failed.error);
      assert(ledger.recentStream({limit: 20}).some(entry => entry.kind === 'system' &&
        entry.task_id === task.id && entry.event_id === item.id && entry.payload.session_id === failed.session &&
        entry.payload.error === failed.error));
    });
  } finally {
    store.close();
  }
}

async function v9CommandTests(test, directory) {
  const store = new Store(path.join(directory, 'v9-commands.sqlite'));
  const ledger = new Ledger(store, {participants: ['A', 'B', 'C']});
  const runtime = new Runtime(store);
  const service = new TeamService({store, ledger, runtime,
    settingsOf: () => ({network: false}), participants: ['A', 'B', 'C'], transport: null});
  try {
    await test('V9 原语解析与错误边界', () => {
      const parsed = parseCommand('/new_task 标题 | 目标 | 验收 @A, @B');
      assert.equal(parsed.name, 'new_task');
      assert.deepEqual(parsed.agents, ['A', 'B']);
      assert.equal(parsed.title, '标题');
      assert.equal(parsed.goal, '目标');
      assert.equal(parsed.acceptance, '验收');
      const auto = parseCommand('/new_task 第一行目标\n第二行细节 @C');
      assert.equal(auto.title, '第一行目标');
      assert.equal(auto.goal, '第一行目标\n第二行细节');
      const event = parseCommand('/event 事项 | 说明 @B --task T-0001');
      assert.equal(event.taskId, 'T-0001');
      assert.deepEqual(event.agents, ['B']);
      const embedded = parseCommand('/new_task 说明 @分配 的语义 @A, @B');
      assert.deepEqual(embedded.agents, ['A', 'B']);
      assert.equal(embedded.goal, '说明 @分配 的语义');
      assert.throws(() => parseCommand('普通消息'), /不是原语/);
      assert.throws(() => parseCommand('/unknown x'), /未知原语/);
      assert.throws(() => parseCommand('/satisfy_task T-1 x'), /用法/);
      assert.equal(parseCommand('/list_agent').name, 'list_agent');
      assert.throws(() => parseCommand('/list_agent @A'), /用法：\/list_agent/);
      assert.equal(parseCommand('/stop').name, 'stop');
      assert.throws(() => parseCommand('/stop @A'), /用法：\/stop/);
    });

    await test('V9 /new_task 创建、@分配、授权消费与广播', async () => {
      const result = await service.command(
        '/new_task 核对原语 | 验证用户原语闭环 | 用户确认 @A, @B');
      assert.equal(result.kind, 'new_task');
      assert.equal(result.task.title, '核对原语');
      assert.equal(result.task.goal, '验证用户原语闭环');
      assert.equal(result.task.acceptance, '用户确认');
      assert.equal(result.task.owner, 'A');
      assert.deepEqual(result.task.participants, ['A', 'B']);
      assert.deepEqual(result.agents, ['A', 'B']);
      assert.equal(result.deferred, true);
      assert.equal(result.message.body, '/new_task 核对原语 | 验证用户原语闭环 | 用户确认 @A, @B');
      assert(ledger.getGrant(result.grant.id).used_at > 0);
      assert(ledger.recentStream({limit:50})
        .some(entry => entry.kind === 'task_created' && entry.ref_id === result.task.id));
    });

    await test('V9 无@默认全员，未知Agent拒绝', async () => {
      const result = await service.command('/new_task 全员任务');
      assert.deepEqual(result.agents, ['A', 'B', 'C']);
      assert.deepEqual(result.task.participants, ['A', 'B', 'C']);
      assert.equal(result.task.title, '全员任务');
      await assert.rejects(service.command('/new_task 坏目标 @Z'), /目标不是队伍成员/);
      await assert.rejects(service.command('/new_task @A'), /用法/);
    });

    await test('V9 Agent工具拒绝未知成员', async () => {
      const tools = ledgerTools(ledger, {actor: 'A', participants: ['A', 'B', 'C']});
      const task = tools.find(tool => tool.name === 'team_task');
      const event = tools.find(tool => tool.name === 'team_event');
      const send = tools.find(tool => tool.name === 'send_message_to_team_member');
      const own = ledger.listTasks({status: 'active'})[0];

      const badEvent = await event.execute('call-v9-event', {action: 'create',
        kind: 'item', title: '越界事项', assignee: ['Ghost']});
      assert.equal(badEvent.details.ok, false);
      assert.equal(badEvent.details.code, 'targets');

      const badTask = await task.execute('call-v9-task', {action: 'update',
        task_id: own.id, participants: ['Ghost']});
      assert.equal(badTask.details.ok, false);
      assert.equal(badTask.details.code, 'targets');

      const badSend = await send.execute('call-v9-send', {action: 'send',
        targets: ['Ghost'], text: '越界消息'});
      assert.equal(badSend.details.ok, false);
      assert.equal(badSend.details.code, 'targets');

      const readAlias = await task.execute('call-v9-read', {action: 'read', task_id: own.id});
      assert.equal(readAlias.details.ok, true);
      assert.equal(JSON.parse(readAlias.content[0].text).id, own.id);
      const aliasEvent = ledger.createEvent({kind: 'item', title: '别名事项', createdBy: 'A'});
      const eventAlias = await event.execute('call-v9-event-read',
        {action: 'read', event_id: aliasEvent.id});
      assert.equal(eventAlias.details.ok, true);
      assert.equal(JSON.parse(eventAlias.content[0].text).id, aliasEvent.id);

      const statusTask = await task.execute('call-v9-status-task',
        {action: 'update', task_id: own.id, status: 'done'});
      assert.equal(statusTask.details.ok, false);
      assert.equal(statusTask.details.code, 'arguments');
      const statusEvent = await event.execute('call-v9-status-event',
        {action: 'update', event_id: aliasEvent.id, status: 'done'});
      assert.equal(statusEvent.details.ok, false);
      assert.equal(statusEvent.details.code, 'arguments');
    });

    await test('V9 默认满工具且固定团队工具始终授予', async () => {
      store.put('conversation-permission', 'read-only');
      const guarded = new TeamService({store, ledger, runtime,
        settingsOf: () => ({...settingsFor(directory), tools: []}),
        participants: ['A', 'B', 'C'], transport: async (url, request) => {
          assert.deepEqual(JSON.parse(request.body).tools.map(tool => tool.function.name).sort(),
            [...ledgerTools(ledger, {actor: 'A'}).map(tool => tool.name), 'read', 'write', 'edit', 'exec'].sort());
          return callReply('stop_working', {action: 'stop', reason: '完成'}, 'v9-fixed');
        }});
      assert.equal((await guarded.run('A')).status, 'ended');
      assert.equal(ledger.agentState('A').state, 'idle');
    });

    await test('V9 /add_agent 与 /remove_agent 改变会话成员', async () => {
      const added = await service.command('/add_agent @D');
      assert.deepEqual(added.participants, ['A', 'B', 'C', 'D']);
      assert(ledger.recentStream({limit:80})
        .some(entry => entry.kind === 'agent_added' && entry.ref_id === 'D'));
      const assigned = await service.command('/new_task D任务 @D');
      assert.equal(assigned.task.owner, 'D');
      assert.deepEqual(assigned.task.participants, ['D']);
      const removed = await service.command('/remove_agent @D');
      assert.deepEqual(removed.participants, ['A', 'B', 'C']);
      assert(!service.state().queued.some(([agent]) => agent === 'D'));
      assert(ledger.recentStream({limit:80})
        .some(entry => entry.kind === 'agent_removed' && entry.ref_id === 'D'));
      assert(!service.state().participants.includes('D'));
    });

    await test('V9 最后一名Agent不可移除', async () => {
      const soloStore = new Store(path.join(directory, 'v9-solo.sqlite'));
      const soloLedger = new Ledger(soloStore, {participants: ['Solo']});
      const soloRuntime = new Runtime(soloStore);
      const solo = new TeamService({store: soloStore, ledger: soloLedger, runtime: soloRuntime,
        settingsOf: () => ({network: false}), participants: ['Solo'], transport: null});
      try {
        await assert.rejects(solo.command('/remove_agent @Solo'), /最后一名Agent/);
        assert.deepEqual(solo.state().participants, ['Solo']);
      } finally {
        soloStore.close();
      }
    });

    await test('V9 事项可挂任务或独立，结项不影响任务', async () => {
      const task = ledger.listTasks({status: 'active'})[0];
      const mounted = await service.command(`/event 事项A | 需要证据 @B --task ${task.id}`);
      assert.equal(mounted.event.task_id, task.id);
      assert.deepEqual(mounted.event.assignee, ['B']);
      ledger.closeEvent(mounted.event.id, {status: 'done', evidence: '事项证据', by: 'B'});
      assert.equal(ledger.getTask(task.id).status, 'active');
      const loose = await service.command('/event 独立事项 @A');
      assert.equal(loose.event.task_id, null);
    });

    await test('V9 /satisfy_task 结项并消费授权', async () => {
      const task = ledger.listTasks({status: 'active'})[0];
      const result = await service.command(`/satisfy_task ${task.id} 用户核对通过`);
      assert.equal(result.kind, 'satisfy_task');
      assert.equal(result.task.status, 'done');
      assert.equal(result.task.close_evidence, '用户核对通过');
      assert(ledger.getGrant(result.grant.id).used_at > 0);
      await assert.rejects(service.command(`/satisfy_task ${task.id} 重复结项`), /已结束/);
      await assert.rejects(service.command('/satisfy_task T-9999 证据'), /指向已有任务/);
    });

    await test('V9 聊天入口识别原语与帮助', async () => {
      const routed = await service.chat('/add_agent @E');
      assert.equal(routed.kind, 'add_agent');
      const help = await service.chat('/help');
      assert.equal(help.kind, 'help');
      for (const command of ['new_task', 'satisfy_task', 'event', 'add_agent', 'remove_agent', 'list_agent', 'help']) {
        assert(help.help.includes(`/${command}`));
      }
      assert(help.help.includes('示例：/event'));
      assert(ledger.recentStream({limit:10})
        .some(entry => entry.kind === 'system' && entry.ref_id === 'help' && entry.payload.help === help.help));
      await service.command('/remove_agent @E');
    });

    await test('V9 /list_agent 读取当前会话名单，查询不打断或派发工作', async () => {
      await service.command('/add_agent @D');
      await service.command('/remove_agent @B');
      const controller = new AbortController();
      const sessionId = 'v9-query-running';
      store.put(`session:${sessionId}`, {id: sessionId, actor: 'A', status: 'running'});
      runtime.active.set(sessionId, controller);
      const messages = ledger.listMessages();
      try {
        const result = await service.chat('/list_agent');
        assert.equal(result.kind, 'list_agent');
        assert.deepEqual(result.participants, ['A', 'C', 'D']);
        assert.deepEqual(result.help.split('\n').slice(1), ['@A', '@C', '@D']);
        assert(ledger.recentStream({limit: 10}).some(entry => entry.kind === 'system' &&
          entry.ref_id === 'list_agent' && entry.payload.help === result.help));
        for (const response of [result, await service.chat('/help')]) {
          assert.deepEqual(response.stopped, []);
          assert.equal(response.dispatched, false);
        }
        assert.equal(controller.signal.aborted, false);
        assert.equal(store.get(`session:${sessionId}`).status, 'running');
        assert.deepEqual(service.state().queued, []);
        assert.deepEqual(ledger.listMessages(), messages);
      } finally {
        runtime.active.delete(sessionId);
      }
    });
  } finally {
    store.close();
  }
}
