const string = {type: 'string'};
const number = {type: 'number'};
const strings = {type: 'array', items: string};

function definition(name, description, properties, required = ['action']) {
  return {name, label: name, description, parameters: {type: 'object', properties, required, additionalProperties: false}};
}

const message = {text: {...string, minLength: 1}, subject: string, references: strings, evidence: strings,
  type: {...string, enum: ['request', 'feedback', 'proposal', 'decision', 'update', 'question']}};

export const ledgerToolDefinitions = [
  definition('ask_for_confirmation', '向用户提出具体决策问题，提供背景、问题和至少两个选项。系统另提供自行判断和自由回复。还有独立工作时传 async=true，先做不依赖答复的部分，收到定向工具结果后再处理决策点。同步提问会让出执行槽等待答复。禁止提问时在现有权限内自行推进。',
    {background: {...string, minLength: 1}, question: {...string, minLength: 1},
      options: {...strings, minItems: 2, items: {...string, minLength: 1}}}, ['background', 'question', 'options']),
  definition('send_message', '私信并唤醒成员：targets 数组或 reply_to 原私信 ID 二选一。协商时加 type、subject（回复可省略主题），可附 references 和 evidence。',
    {...message, targets: {...strings, minItems: 1}, reply_to: string, points: strings}, ['text']),
  definition('broadcast', '指定 type：非任务交流 chat，任务汇报 update，仅用户可见 private。audience=user 的聊天、进展延迟同步队友；team 通知并唤醒队友。问题用 ask_for_confirmation。目标报告用 update：达成用 [GOAL_DONE] 加证据。非阻塞目标未达成且当前可做工作全部耗尽时，用 [GOAL_EXHAUSTED] 加证据、缺口和继续条件。两类确认分别要求全员一致，跨轮保留。用 [GOAL_RESUME] G-0001 原因 撤回本人确认，替换为实际目标编号。',
    {...message, type: {...string, enum: ['chat', 'update', 'private'],
      description: '请用 subject 提供简短标题，text 写正文。chat：非任务聊天。update：任务进展、决定、反馈、结论，可附证据。private：仅发给用户，不同步队友，仅限 audience=user。问题只用 ask_for_confirmation，问答延迟同步队友。'},
      subject: {...string, minLength: 1, pattern: '\\S', description: '必填：概括本条内容的简短标题，不要只写类别名。'},
      audience: {...string, enum: ['team', 'user']}}, ['audience', 'type', 'subject', 'text']),
  definition('stop_working', '同步调用结束本轮。只填写 reason，系统自动添加标题，作为进展公开广播给用户并延迟同步队友。简述成果、遗留事项和停止原因，不要包含私信或敏感信息。不能代替目标确认。',
    {reason: {...string, minLength: 1}}, ['reason']),
  definition('trace', '默认检索会话原始消息，含自己参与的私信；history 检索执行历史，其他成员仅公开工具名、状态与调用引用。可按 agent、query、kinds 筛选，cursor 翻页。',
    {action: {...string, enum: ['search', 'list', 'history']}, query: string, agent: string, kinds: strings,
      limit: {...number, minimum: 1, maximum: 100}, cursor: number}, []),
];
