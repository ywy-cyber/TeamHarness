import {ensure} from '../infrastructure/config.mjs';

const MENTION = /@([A-Za-z0-9_\-\u4e00-\u9fa5]{1,32})/g;
const DEFAULT_ACCEPTANCE = '用户确认目标达成；相关事项经队友核查通过并留有证据。';

export const COMMAND_HELP = [
  '会话成员',
  '  /list_agent  查看当前会话的 Agent 名单。也可以用它确认增删结果。',
  '  /add_agent @Agent名  从 Agents 管理库把已建的 Agent 加入当前会话；库外名字会被拒绝。',
  '    示例：/add_agent @A @B',
  '  /remove_agent @成员名  将 Agent 移出当前会话并清除其待执行工作。至少保留一名成员。',
  '    示例：/remove_agent @B',
  '',
  '任务与事项',
  '  /new_task 标题 | 目标 | 验收 @成员  创建任务，首个成员负责，所有指定成员参与。',
  '    示例：/new_task 核对方案 | 找出缺失的验收步骤 | 给出证据 @A @B',
  '    简写：/new_task 核对方案 @A。简写以首行为标题，采用默认验收标准。',
  '  /satisfy_task 任务ID 结项证据  由用户确认结项，证据必填。',
  '    示例：/satisfy_task T-0001 已核对全部结果并确认通过',
  '  /event 事项标题 | 说明 @成员 --task 任务ID  创建事项，省略 --task 可创建独立事项。',
  '    示例：/event 查验日志 | 汇总失败记录 @A --task T-0001',
  '    事项和任务独立结项。',
  '',
  '上下文',
  '  /compact @Agent [摘要侧重点]  压缩空闲成员的旧上下文，保留原始历史；摘要调用模型会消耗 token。',
  '',
  '使用规则',
  '  /stop  停止当前会话的执行并清空待派发工作。已生效的操作保留。',
  '  任务或事项末尾的 @成员 用空格或逗号分隔，省略时分配给当前会话全员。/event 的 --task 可写在提及之后。',
  '  普通消息广播给当前会话全员：空闲成员立即处理，忙碌成员不中断，下一次模型请求带上新消息。',
  '  @Agent 只硬停止并重新派发给被点名的成员；可点名多人。@all 硬停止并重新派发给当前会话全员。',
  '  修改类命令仍会先硬停止当前工作；建任务和建事项按各自原语派发。',
  '  /help  显示本帮助。/help 和 /list_agent 只在会话中显示系统结果，不中断工作，也不调用模型。'
].join('\n');

function detachMentions(value) {
  const trailing = /(?:[ \t,，;；]*@[A-Za-z0-9_\-\u4e00-\u9fa5]{1,32})+[ \t,，;；]*$/.exec(value);
  if (!trailing) return {agents: [], rest: value.trim()};
  const block = value.slice(trailing.index);
  const agents = [...block.matchAll(MENTION)].map(match => match[1]);
  const rest = value.slice(0, trailing.index).replace(/[ \t,，;；]+$/g, '').trim();
  return {agents: [...new Set(agents)], rest};
}

function takeTaskFlag(value) {
  const match = /(?:^|\s)--task(?:=|\s+)(T-\d{4,})(?=\s|$)/.exec(value);
  if (!match) return {taskId: null, rest: value};
  return {taskId: match[1], rest: `${value.slice(0, match.index)} ${value.slice(match.index + match[0].length)}`};
}

function splitFields(value) {
  return value.split('|').map(field => field.trim()).filter(Boolean);
}

export function parseCommand(input) {
  const raw = String(input ?? '').trim();
  ensure(raw.startsWith('/'), 'command', '不是原语命令');
  const head = /^\/([a-z_]+)(?:\s+([\s\S]*))?$/i.exec(raw);
  ensure(head, 'command', '原语命令格式不合法');
  const name = head[1].toLowerCase();
  const body = (head[2] || '').trim();

  if (name === 'help') return {name, raw};

  if (name === 'list_agent' || name === 'stop') {
    ensure(!body, 'command', `用法：/${name}`);
    return {name, raw};
  }

  if (name === 'compact') {
    const match = /^@([A-Za-z0-9_\-\u4e00-\u9fa5]{1,32})(?:\s+([\s\S]*))?$/.exec(body);
    ensure(match, 'command', '用法：/compact @Agent [摘要侧重点]');
    const instructions = (match[2] || '').trim();
    ensure(instructions.length <= 4000, 'command', '摘要侧重点不能超过4000字符');
    return {name, agent: match[1], instructions, raw};
  }

  if (name === 'add_agent' || name === 'remove_agent') {
    const {agents} = detachMentions(body);
    ensure(agents.length, 'command', `用法：/${name} @Agent`);
    return {name, agents, raw};
  }

  if (name === 'satisfy_task') {
    const match = /^(T-\d{4,})\s+([\s\S]+)$/.exec(body);
    ensure(match, 'command', '用法：/satisfy_task T-0001 结项证据');
    return {name, taskId: match[1], evidence: match[2].trim(), raw};
  }

  if (name === 'new_task') {
    const {agents, rest} = detachMentions(body);
    ensure(rest, 'command', '用法：/new_task 目标描述 @A @B');
    const fields = splitFields(rest);
    let title;
    let goal;
    let acceptance = DEFAULT_ACCEPTANCE;
    if (fields.length >= 3) {
      [title, goal] = fields;
      acceptance = fields.slice(2).join(' | ');
    } else if (fields.length === 2) {
      [title, goal] = fields;
    } else {
      const first = rest.split('\n')[0].trim();
      title = first.length > 48 ? `${first.slice(0, 48)}…` : first;
      goal = rest;
    }
    ensure(title && goal && acceptance, 'command', '任务标题、目标与验收不能为空');
    return {name, agents, title, goal, acceptance, raw};
  }

  if (name === 'event') {
    const flag = takeTaskFlag(body);
    const {agents, rest} = detachMentions(flag.rest);
    ensure(rest, 'command', '用法：/event 事项标题 | 说明 @A @B [--task T-0001]');
    const fields = splitFields(rest);
    const title = fields[0];
    const spec = fields.slice(1).join('\n');
    ensure(title, 'command', '事项标题不能为空');
    return {name, agents, taskId: flag.taskId, title, spec, raw};
  }

  ensure(false, 'command', `未知原语：/${name}\n可用命令：\n${COMMAND_HELP}`);
}
