const string = {type: 'string'};
const number = {type: 'number'};
const strings = {type: 'array', items: string};

function definition(name, description, properties, required = ['action']) {
  return {name, label: name, description, parameters: {type: 'object', properties, required, additionalProperties: false}};
}

const message = {text: {...string, minLength: 1}, subject: string, references: strings, evidence: strings,
  type: {...string, enum: ['request', 'feedback', 'proposal', 'decision', 'update', 'question']}};

export const ledgerToolDefinitions = [
  definition('update_workspace_prompt', '替换成员在当前会话的工作规范。不改变权限，也不唤醒成员；派任务用 send_message。',
    {agent: {...string, minLength: 1, description: '默认自己。指挥官可指定其他成员 ID，不含 @。'},
      content: {...string, maxLength: 10000, description: '新规范全文，空串清空。'}}, ['content']),
  definition('ask_for_confirmation', '向用户提出一个需要决定的问题，附背景和至少两个选项。同步调用等待答复；异步调用可继续其他工作。',
    {background: {...string, minLength: 1}, question: {...string, minLength: 1},
      options: {...strings, minItems: 2, items: {...string, minLength: 1}}}, ['background', 'question', 'options']),
  definition('send_message', '给指定队友发消息，用户可展开查看。新消息用 targets，回复原发送人用 reply_to（收到的 M-编号），二选一。结构化协商填 type 和 subject。',
    {...message, targets: {...strings, minItems: 1}, reply_to: string, points: strings}, ['text']),
  definition('broadcast', '向用户汇报或通知全队。目标报告用 user + update，标记放在 text 开头。channel_conflict 表示未发出，先读最新广播再决定是否重发。',
    {...message, type: {...string, enum: ['chat', 'update', 'private'],
      description: 'chat 非任务聊天；update 任务进展或结论；private 仅用户可见，不同步队友，限 audience=user。'},
      subject: {...string, minLength: 1, pattern: '\\S', description: '必填：概括本条内容的简短标题，不要只写类别名。'},
      audience: {...string, enum: ['team', 'user'], description: 'user 发给用户，非私信延迟同步队友；team 通知并唤醒队友。'}}, ['audience', 'type', 'subject', 'text']),
  definition('stop_working', '同步结束自己的本轮工作，reason 会公开。异步调用不会结束本轮。',
    {reason: {...string, minLength: 1, pattern: '\\S'}, status: {...string, enum: ['continue', 'wait', 'done', 'blocked'],
      description: '普通聊天省略。目标轮在 reason 写明：continue 下一步，wait 唤醒条件，done 整体达成证据，blocked 外部依赖。'}}, ['reason']),
  definition('trace', '查当前会话的可见消息或执行记录。默认查消息，含自己参与的私信；action=history 查执行记录，队友的工具参数和输出不可见。用 cursor 翻页。',
    {action: {...string, enum: ['search', 'list', 'history']}, query: string, agent: string, kinds: strings,
      limit: {...number, minimum: 1, maximum: 100}, cursor: number}, []),
];
