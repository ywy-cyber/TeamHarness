import {ledgerTools} from '../../application/ledger-tools.mjs';
import {redact, redactValue, ensure} from '../../infrastructure/config.mjs';

const directTools = new Set(['send_message_to_team_member', 'reply_message']);
const ledgerToolsViaHost = new Set(['team_event', 'team_task', 'satisfy_item', 'review_item',
  'stop_working', 'handoff', ...directTools]);
// 与 Node guarded 工具同一 recoverable 集合：这些前置校验失败不应终止整轮运行。
const recoverableToolCodes = new Set(['grant', 'grant_used', 'grant_expired', 'grant_kind', 'grant_target',
  'arguments', 'task', 'event', 'points', 'targets', 'message', 'review', 'self_review', 'review_pending',
  'view', 'handoff', 'greeting_reply_required', 'agent_blocked']);
const handoffErrors = new Map([
  ['arguments', 'handoff只支持handoff'],
  ['handoff', '交还控制权须说明Agent与原因'],
  ['message', '消息正文不能超过20000字符'],
]);

const readTool = {
  name: 'read', label: 'read',
  description: '读取宿主授权工作区内的文本文件（只读、限长、不跟随软链）',
  parameters: {type: 'object', properties: {path: {type: 'string'}}, required: ['path'], additionalProperties: false},
};
const writeTool = {
  name: 'write', label: 'write',
  description: '在宿主工作区根内创建或覆盖文本文件（workspace-write 及以上档位）',
  parameters: {type: 'object', properties: {path: {type: 'string'}, content: {type: 'string'}},
    required: ['path', 'content'], additionalProperties: false},
};
const editTool = {
  name: 'edit', label: 'edit',
  description: '旧内容精确且唯一匹配时编辑宿主工作区内的文件（workspace-write 及以上档位）',
  parameters: {type: 'object', properties: {path: {type: 'string'}, old: {type: 'string'},
    replacement: {type: 'string'}}, required: ['path', 'old', 'replacement'], additionalProperties: false},
};
const execPaths = new Map(['/bin/pwd', '/bin/echo', '/usr/bin/true', '/usr/bin/false']
  .map(path => [path.split('/').pop(), path]));
const execUsage = 'command 填可执行文件绝对路径，不拼接参数；args 为字符串数组，无参数传 []。示例：{"command":"/bin/pwd","args":[]}';
const execPolicy = `workspace-write 仅允许 ${[...execPaths.values()].join('、')}，仅 echo 可带参数。`;
function execError(code) {
  if (code === 'tool_timeout') return '命令已超时。可能已产生部分效果；先核对结果，不要原样重跑。可以缩小范围或换用其他办法。';
  if (code === 'exec_failed') return '命令未能启动或以非零状态退出。先检查原因及可能产生的部分效果，再决定下一步。';
  if (code === 'arguments') return `${execUsage} 路径最多 1024 字节，参数最多 64 个、合计 2000 字节，不能含 NUL。`;
  if (code === 'tool_permission' || code === 'exec_denied') return `命令或参数被执行策略拒绝。${execPolicy}`;
}

const execTool = {
  name: 'exec', label: 'exec',
  description: `在宿主工作区执行命令。${execUsage} ${execPolicy}`,
  parameters: {type: 'object', properties: {command: {type: 'string'},
    args: {type: 'array', items: {type: 'string'}}}, required: ['command', 'args'], additionalProperties: false},
};
const updateWorkspacePromptTool = {
  name: 'update_workspace_prompt', label: 'update_workspace_prompt',
  description: '整篇改写本 Agent 在本会话声明的 workspace 提示词文件（自动版本化、可回滚、上限 10000 字符）',
  parameters: {type: 'object', properties: {content: {type: 'string'}, reason: {type: 'string'}},
    required: ['content', 'reason'], additionalProperties: false},
};
const selfReviewTool = {
  name: 'self_review', label: 'self_review',
  description: '提交结构化自我反省（观察 + 提示词规则）；宿主把它写成 workspace 提示词的新版本并返回版本号与 diff 摘要',
  parameters: {type: 'object', properties: {
    observations: {type: 'array', items: {type: 'string'}},
    prompt_rules: {type: 'array', items: {type: 'string'}},
    reason: {type: 'string'}},
    required: ['observations', 'prompt_rules', 'reason'], additionalProperties: false},
};
const fileTools = [readTool, writeTool, editTool, execTool, updateWorkspacePromptTool, selfReviewTool];
// 副作用之前的拒绝码：参数/发言校验、档位/归属、路径/大小。模型可修正重试，也可说明后收尾。
const ADVISORY_CODES = new Set(['arguments', 'message', 'targets', 'handoff', 'tool_permission',
  'path', 'output_limit', 'not_text', 'edit_mismatch', 'exec_denied', 'prompt_target_missing']);

export function chatTools({actor, settings, memberSettings, grantedTools, view, request, observed,
  workspaceRead = false}) {
  if (!Array.isArray(grantedTools)) throw new TypeError('grantedTools must be the host-computed grant list');
  const granted = new Set(grantedTools);
  const allowed = name => granted.has(name) &&
    (memberSettings?.tools === undefined || Array.isArray(memberSettings.tools) && memberSettings.tools.includes(name));
  const definitions = [...ledgerTools({view}, {
    actor,
    broadcast: (text, callId, audience) => request('broadcast_to_team', callId, {text: redact(text), audience}, observed()),
  }), ...(workspaceRead ? fileTools.filter(tool => allowed(tool.name)) : [])]
    .filter(tool => ['read', 'write', 'edit', 'exec', 'update_workspace_prompt', 'self_review',
      'broadcast_to_team', 'stop_working', 'handoff']
      .includes(tool.name) || directTools.has(tool.name)
      || ((tool.name === 'view' || ledgerToolsViaHost.has(tool.name)) && allowed(tool.name)));
  return definitions.map(tool => {
    if (tool.name === 'view') return tool;
    if (tool.name === 'broadcast_to_team') {
      // ledgerTools 已经返回 {content, details}；这里只在"发言校验失败"上补 advisory，
      // 不改发言正文，也不把成功的 speech 包装成另一条路径。
      const execute = tool.execute;
      return {...tool, execute: async (callId, args) => {
        const result = await execute(callId, args);
        const details = result?.details;
        if (details?.ok === false && ADVISORY_CODES.has(details.code)) {
          return {...result, details: {...details, advisory: true}};
        }
        return result;
      }};
    }
    return {
      ...tool,
      execute: async (callId, args) => {
        try {
          const clean = directTools.has(tool.name) ? {...args, text: redact(args.text),
            ...(args.points ? {points: args.points.map(redact)} : {})} :
            tool.name === 'handoff' || ledgerToolsViaHost.has(tool.name) ? redactValue(args) :
            tool.name === 'exec' && execPaths.has(args.command)
              ? {...args, command: execPaths.get(args.command)} : args;
          const result = await request(tool.name, callId, clean, observed());
          const endTurn = tool.name === 'satisfy_item' && result.wait != null;
          return {content: [{type: 'text', text: JSON.stringify(result)}], details: {ok: true, endTurn}};
        } catch (error) {
          const code = error.code ?? 'tool_permission';
          const required = code === 'greeting_reply_required';
          const toolError = tool.name === 'handoff' ? handoffErrors.get(code) :
            tool.name === 'exec' ? execError(code) : undefined;
          const ledgerError = ledgerToolsViaHost.has(tool.name) && recoverableToolCodes.has(code);
          const readError = ['read', 'write', 'edit', 'exec'].includes(tool.name);
          // 提示词工具的前置条件/授权/大小类拒绝是可解释、可恢复的：模型应能向用户说明后收尾，
          // 不能因为一次 self_review 被拒就让整轮运行失败。`audit` 失败不在此列（审计缺失须停）。
          const promptError = ['update_workspace_prompt', 'self_review'].includes(tool.name) &&
            ['prompt_target_missing', 'tool_permission', 'path', 'output_limit', 'arguments', 'not_text'].includes(code);
          // 发言/交还控制权的校验失败同样在副作用之前：模型可以修正后重试，也可以直接说明收尾。
          const communicationError = ['broadcast_to_team', 'handoff'].includes(tool.name);
          const advisory = ((readError || promptError || communicationError) && ADVISORY_CODES.has(code)) ||
            (tool.name === 'exec' && ['tool_timeout', 'exec_failed'].includes(code));
          const unknown = ['audit', 'tool_failed', 'control_stop', 'unknown'].includes(code);
          const statusWrite = args.status !== undefined && ['create', 'update', 'edit'].includes(args.action);
          return {content: [{type: 'text', text: required
            ? 'greeting_reply_required: 先调用 broadcast_to_team（audience=user）简短回应用户问候，再停止。'
            : `${code}: ${toolError ?? (ledgerError && statusWrite ? 'status 仅用于列表筛选，状态由结项或核查流程管理' : '工具请求失败')}`}],
          details: {ok: false, code, unknown, recoverable: !unknown &&
            (required || ledgerError || advisory || toolError !== undefined), advisory}};
        }
      },
    };
  });
}

export function toolActorView(reader, options) {
  ensure(options?.agentContext === true, 'tool_permission', '只能读取 Agent 视图');
  return reader.readAgentView(options);
}
