const string = {type: 'string'};
const number = {type: 'number'};
const strings = {type: 'array', items: string};

function definition(name, description, properties, required = ['action']) {
  return {name, label: name, description, parameters: {type: 'object', properties, required, additionalProperties: false}};
}

const message = {text: {...string, minLength: 1}, subject: string, references: strings, evidence: strings,
  type: {...string, enum: ['request', 'feedback', 'proposal', 'decision', 'update', 'question']}};

export const ledgerToolDefinitions = [
  definition('update_workspace_prompt', '随任务阶段更新当前会话的工作规范，如工作方法、协作边界和验收标准。content 完整替换原文，需保留仍适用的规则，空串清空。默认修改自己，仅指挥官可指定其他成员 agent（不含 @）。不改个人提示词、权限或文件，不唤醒成员。下次请求追加更新，分派工作另用 send_message。',
    {agent: {...string, minLength: 1}, content: {...string, maxLength: 10000}}, ['content']),
  definition('ask_for_confirmation', '创建用户决策卡：说明背景、一个具体问题和至少两个选项。系统另加「自行判断」和自由回复。同步调用让出执行槽等待答复，异步调用可继续其他工作。问答延迟同步队友。',
    {background: {...string, minLength: 1}, question: {...string, minLength: 1},
      options: {...strings, minItems: 2, items: {...string, minLength: 1}}}, ['background', 'question', 'options']),
  definition('send_message', '点对点联系队友；用户可展开全文。新消息用 targets 数组，回复用 reply_to 填收到的 M-编号，仅发给原发送人。结构化协商需 type 和 subject，回复可省标题。向用户汇报结论用 broadcast。',
    {...message, targets: {...strings, minItems: 1}, reply_to: string, points: strings}, ['text']),
  definition('broadcast', '发布消息。audience=user 延迟同步队友，team 唤醒队友。信道冲突表示未发送，先读最新广播，再决定是否重发及内容。补交目标确认用 user + update，text 以 [GOAL_DONE] 实际目标编号 证据 开头。',
    {...message, type: {...string, enum: ['chat', 'update', 'private'],
      description: 'chat 非任务聊天；update 任务进展或结论；private 仅用户可见，不同步队友，限 audience=user。'},
      subject: {...string, minLength: 1, pattern: '\\S', description: '必填：概括本条内容的简短标题，不要只写类别名。'},
      audience: {...string, enum: ['team', 'user']}}, ['audience', 'type', 'subject', 'text']),
  definition('stop_working', '同步结束本轮。reason 公开，不得包含私密信息。按目标指令选择 status：continue 说明具体下一步，wait 说明唤醒条件，done 提供全目标达成证据，blocked 说明外部依赖。普通聊天省略 status。',
    {reason: {...string, minLength: 1, pattern: '\\S'}, status: {...string, enum: ['continue', 'wait', 'done', 'blocked']}}, ['reason']),
  definition('trace', '默认检索会话原始消息，含自己参与的私信；history 检索执行历史，其他成员仅公开工具名、状态与调用引用。可按 agent、query、kinds 筛选，cursor 翻页。',
    {action: {...string, enum: ['search', 'list', 'history']}, query: string, agent: string, kinds: strings,
      limit: {...number, minimum: 1, maximum: 100}, cursor: number}, []),
];
