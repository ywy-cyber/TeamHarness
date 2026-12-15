import {ensure} from '../infrastructure/config.mjs';

const nativeLedgerTools = new Set();
const recoverable = new Set(['grant', 'grant_used', 'grant_expired', 'grant_kind', 'grant_target',
  'arguments', 'task', 'event', 'points', 'targets', 'message', 'review', 'self_review',
  'review_pending', 'view', 'handoff', 'greeting_reply_required', 'agent_blocked']);

export const USER_TASK_COMMANDS = new Set(['new_task', 'satisfy_task']);

const string = {type: 'string'};
const number = {type: 'number'};
const boolean = {type: 'boolean'};
const strings = {type: 'array', items: string};
const directTools = new Set(['send_message_to_team_member', 'reply_message']);

function schema(properties, required = ['action']) {
  return {type: 'object', properties, required, additionalProperties: false};
}

function definition(name, description, parameters, run) {
  const tool = {
    name, label: name, description, parameters,
    execute: async (id, args) => {
      try {
        const result = await run(args, id);
        if (result?.channelConflict) {
          const {source, message} = result.channelConflict;
          return {content: [{type: 'text', text: `channel_conflict: 信道冲突，Agent ${source} 已向用户发言。请阅读紧随本结果的发言，再决定是否重试。`}],
            details: {ok: false, code: 'channel_conflict', recoverable: true, channelMessage: message}};
        }
        return {content: [{type: 'text', text: JSON.stringify(result)}],
          details: {ok: true, ...(result?.wait ? {endTurn: true} : {})}};
      } catch (error) {
        return {content: [{type: 'text', text: `${error.code || error.name}: ${error.message}`}],
          details: {ok: false, code: error.code || error.name, recoverable: recoverable.has(error.code)}};
      }
    }
  };
  nativeLedgerTools.add(tool);
  return tool;
}

export const isLedgerTool = tool => nativeLedgerTools.has(tool);

function peerTranscriptText(message, content, transcript, index) {
  if (message.role === 'toolResult' && directTools.has(message.toolName)) return '';
  if (message.role === 'assistant') {
    const calls = content.filter(block => block.type === 'toolCall');
    if (message.stopReason !== 'toolUse' || !calls.length ||
      calls.some(call => !call.id || call.name === 'stop_working' || directTools.has(call.name))) return '';
    const received = new Set();
    let continued = false;
    for (const next of transcript.slice(index + 1)) {
      if (next.role === 'toolResult') received.add(next.toolCallId);
      else {
        continued = next.role === 'assistant';
        break;
      }
    }
    if (!continued || !calls.every(call => received.has(call.id))) return '';
  }
  const body = content.filter(block => block.type === 'text').map(block => block.text).join('\n').trim();
  if (message.role === 'user' && /^\[(?:speech #\d+|点对点 M-\d+)\]/.test(body)) return '';
  if (message.role === 'toolResult' && message.toolName === 'view' && body) {
    try {
      const result = JSON.parse(body);
      if (Object.hasOwn(result, 'sessions')) {
        delete result.sessions;
        return JSON.stringify(result);
      }
    } catch { return ''; }
  }
  return body;
}

export function ledgerTools(ledger, {actor, participants = null, sessions = null, onMessage = null,
  persistMessageDispatch = null, broadcast = null, beforeStop, waitDeadline = null,
  messageExternalId = callId => callId, commit = write => write()}) {
  ensure(typeof actor === 'string' && actor.trim(), 'permission', '工具需要明确的Agent身份');
  const checkTargets = targets => {
    if (!participants) return;
    for (const target of targets) ensure(participants.includes(target), 'targets',
      `目标不是队伍成员: ${target}`);
  };
  const guarded = (name, description, parameters, run) => definition(name, description, parameters, (args, callId) => {
    const notifications = [];
    const notify = (targets, context) => notifications.push({targets, context});
    const result = commit(() => {
      const value = run(args, callId, notify);
      for (const {targets, context} of notifications) persistMessageDispatch?.(targets, context);
      return value;
    });
    for (const {targets, context} of notifications) onMessage?.(targets, context);
    return result;
  });
  return [
    definition('broadcast_to_team', '唯一面向用户发言的工具。audience=user 将问候、答复、澄清或进度发到用户聊天。audience=team（默认）共享给队友。均不唤醒队友。',
      schema({text: string, audience: {type: 'string', enum: ['team', 'user']}}, ['text']), (args, callId) => {
        ensure(broadcast, 'permission', '广播需要已认证的会话运行');
        return broadcast(args.text, callId, args.audience ?? 'team');
      }),
    guarded('team_task', '读取或更新任务；仅用户可用 /new_task 创建、/satisfy_task 结项',
      schema({action: string, task_id: string, title: string, goal: string, acceptance: string,
        owner: string, participants: strings, priority: number, status: string}),
      args => {
        const action = ({read: 'get', search: 'list', edit: 'update'})[args.action] || args.action;
        if (action === 'get') return ledger.getTask(args.task_id);
        if (action === 'list') return ledger.listTasks({status: args.status});
        if (action === 'update') {
          ensure(args.status === undefined, 'arguments',
            '任务状态由结项流程管理，update不接受status');
          const patch = {};
          for (const field of ['title', 'goal', 'acceptance', 'owner', 'participants', 'priority']) {
            if (args[field] !== undefined) patch[field] = args[field];
          }
          if (patch.participants) checkTargets(patch.participants);
          return ledger.updateTask(args.task_id, patch);
        }
        ensure(false, 'arguments', 'team_task只支持get/list/update');
      }),
    guarded('team_event', '创建、读取或更新事项与计划；计划必须挂在事项下',
      schema({action: string, event_id: string, kind: {type: 'string', enum: ['item', 'plan']},
        task_id: string, parent_event_id: string, title: string, spec: string, assignee: strings,
        status: string}),
      args => {
        const action = ({read: 'get', search: 'list', edit: 'update'})[args.action] || args.action;
        if (action === 'create') {
          checkTargets(args.assignee || []);
          return ledger.createEvent({kind: args.kind || 'item', taskId: args.task_id || null,
            parentEventId: args.parent_event_id || null, title: args.title, spec: args.spec || '',
            assignee: args.assignee || [], createdBy: actor});
        }
        if (action === 'get') return ledger.getEvent(args.event_id);
        if (action === 'list') return ledger.listEvents({taskId: args.task_id,
          parentEventId: args.parent_event_id, kind: args.kind, status: args.status});
        if (action === 'update') {
          ensure(args.status === undefined, 'arguments',
            '事项状态由结项/核查流程管理，update不接受status');
          const patch = {};
          for (const field of ['title', 'spec', 'assignee']) {
            if (args[field] !== undefined) patch[field] = args[field];
          }
          if (patch.assignee) checkTargets(patch.assignee);
          return ledger.updateEvent(args.event_id, patch);
        }
        ensure(false, 'arguments', 'team_event只支持create/get/list/update');
      }),
    guarded('send_message_to_team_member', '异步发送点对点消息。收件人在下一可用模型轮收到，发送者继续本轮。',
      schema({action: string, targets: strings, task_id: string, event_id: string,
        points: strings, text: string}, ['action', 'targets', 'text']),
      (args, callId, notify) => {
        ensure(args.action === 'send', 'arguments', 'send_message_to_team_member只支持send');
        checkTargets(args.targets);
        const message = ledger.appendMessage({kind: 'direct', source: actor, targets: args.targets,
          taskId: args.task_id || null, eventId: args.event_id || null,
          points: args.points || [], text: args.text, externalId: messageExternalId(callId)});
        notify(message.targets, {taskId: message.task_id, eventId: message.event_id, inboxSeq: message.seq});
        return message;
      }),
    guarded('reply_message', '回复一条点对点消息，回到原发送者的收件箱；正文不进入群聊',
      schema({action: string, message_id: string, points: strings, text: string},
        ['action', 'message_id', 'text']),
      (args, callId, notify) => {
        ensure(args.action === 'reply', 'arguments', 'reply_message只支持reply');
        const original = ledger.getMessage(args.message_id);
        ensure(original, 'not_found', `消息不存在: ${args.message_id}`);
        ensure(['direct', 'reply'].includes(original.kind), 'message', '只能回复点对点消息');
        ensure(original.targets.includes(actor), 'permission', '只能回复发给自己的消息');
        const message = ledger.appendMessage({kind: 'reply', source: actor, targets: [original.source],
          taskId: original.task_id, eventId: original.event_id, replyTo: original.id,
          points: args.points || [], text: args.text, externalId: messageExternalId(callId)});
        notify(message.targets, {taskId: message.task_id, eventId: message.event_id, inboxSeq: message.seq});
        return message;
      }),
    guarded('handoff', '把控制权交还用户并说明原因；不用于普通进度汇报',
      schema({action: string, reason: string}, ['action', 'reason']),
      args => {
        ensure(args.action === 'handoff', 'arguments', 'handoff只支持handoff');
        return ledger.handoff(actor, args.reason);
      }),
    guarded('satisfy_item', '申请对事项结项，须指定另一 Agent 核查。默认结束本轮并等待这次核查或超时；wait_for_review=false 可继续工作。',
      schema({action: string, event_id: string, reviewer: string, evidence: string, wait_for_review: boolean},
        ['action', 'event_id', 'reviewer', 'evidence']),
      (args, callId, notify) => {
        ensure(args.action === 'request', 'arguments', 'satisfy_item只支持request');
        if (participants) ensure(participants.includes(args.reviewer), 'targets',
          `核查者不是队伍成员: ${args.reviewer}`);
        ensure(!ledger.isAgentBlocked(args.reviewer), 'agent_blocked', `Agent ${args.reviewer} 已暂停活动，不能接收核查邀请`);
        const result = ledger.requestReview(args.event_id, {requester: actor,
          reviewer: args.reviewer, evidence: args.evidence});
        notify([args.reviewer], {taskId: result.event.task_id, eventId: result.event.id});
        return args.wait_for_review !== false && waitDeadline ? {...result,
          wait: ledger.beginWait(actor, 'review', result.review.id, waitDeadline())} : result;
      }),
    guarded('review_item', '作为指定核查者裁决事项结项；通过则事项结项，驳回则回到工作中',
      schema({action: string, review_id: string, passed: boolean, evidence: string},
        ['action', 'review_id', 'passed', 'evidence']),
      (args, callId, notify) => {
        ensure(args.action === 'decide', 'arguments', 'review_item只支持decide');
        const result = ledger.decideReview(args.review_id, {reviewer: actor,
          passed: args.passed, evidence: args.evidence});
        notify([result.review.requester], {taskId: result.event.task_id,
          eventId: result.event.id});
        return result;
      }),
    guarded('stop_working', '立即结束本轮并进入空闲；不等待当前请求，不交还控制权。',
      schema({action: string, reason: string}, ['action', 'reason']),
      args => {
        ensure(args.action === 'stop', 'arguments', 'stop_working只支持stop');
        beforeStop?.();
        return ledger.stopWorking(actor, args.reason);
      }),
    guarded('view', '按倒排索引检索任务、事项、聊天与点对点消息，返回流摘要与引用ID，不返回事项/任务正文。action可省略或取query/search/read/view；kinds支持task/item/event/chat/message/agent或原始流类型；可只用task_id/event_id过滤，不加query时返回最近记录；正文用team_task/team_event的get读取。include_session可选，只填当前成员的实际Agent名称；缺失名称列在missing_sessions',
      schema({action: string, query: string, kinds: strings, task_id: string, event_id: string,
        agent: string, include_session: strings, limit: number, cursor: number}, []),
      args => {
        ensure(args.action === undefined || ['query', 'search', 'read', 'view'].includes(args.action),
          'arguments', 'view的action只能是query/search/read/view或省略');
        const result = ledger.view({query: args.query || '', kinds: args.kinds || null,
          taskId: args.task_id || null, eventId: args.event_id || null,
          agent: args.agent || null, limit: args.limit || 20,
          cursor: args.cursor === undefined ? null : args.cursor, agentContext: true});
        if (!args.include_session?.length) return result;
        ensure(sessions, 'view', '当前没有可读取的会话');
        const blocks = [];
        const missing = [];
        for (const name of new Set(args.include_session)) {
          const session = !participants || participants.includes(name) ? sessions.latest(name) : null;
          if (!session) {
            missing.push(name);
            continue;
          }
          const messages = [];
          const transcript = session.messages.slice(-50);
          for (const [index, message] of transcript.entries()) {
            if (message.teamInternal) continue;
            const content = Array.isArray(message.content) ? message.content : [];
            const body = name === actor ? content.filter(block => block.type === 'text')
              .map(block => block.text).join('\n').trim() : peerTranscriptText(message, content, transcript, index);
            if (body) messages.push({role: message.role, text: body});
          }
          blocks.push({agent: name, session_id: session.id, messages});
        }
        const size = () => JSON.stringify(blocks).length;
        let truncated = false;
        while (size() > 20000 && blocks.some(block => block.messages.length)) {
          const largest = blocks.reduce((left, right) =>
            left.messages.length >= right.messages.length ? left : right);
          largest.messages.shift();
          truncated = true;
        }
        return {...result, sessions: blocks, truncated, ...(missing.length ? {missing_sessions: missing} : {})};
      })
  ];
}
