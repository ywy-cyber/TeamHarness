import {ledgerToolDefinitions} from './ledger-tool-definitions.mjs';
import {redactValue, ensure} from '../../infrastructure/config.mjs';

const ledgerToolsViaHost = new Set(['stop_working', 'send_message']);
const unknownOutcomes = new Set(['audit', 'tool_failed', 'control_stop', 'unknown', 'unknown_outcome']);
const actionArgumentHints = new Map([
  ['ask_for_confirmation', '请提供 background、question 和至少两个非空 options。'],
  ['send_message', '请指定 targets 或 reply_to；协商时提供 type 和主题。'],
  ['broadcast', '请指定 audience=user 或 team，type 为 chat、update 或 private，subject 填简短标题，text 填正文。私信用户仅限 user，问题用 ask_for_confirmation。'],
]);

const workspacePath = {type: 'string',
  description: '工作区根目录下的相对路径，如 tests/check.mjs，不含 ..。'};
const fullPath = {type: 'string', description: '绝对路径或相对工作区根目录的路径。父目录须已存在。'};
const readTool = {
  name: 'read', label: 'read',
  description: '读取工作区内的 UTF-8 文本文件，最多 256 KiB，不跟随软链接。',
  parameters: {type: 'object', properties: {path: workspacePath}, required: ['path'], additionalProperties: false},
};
const writeTool = {
  name: 'write', label: 'write',
  description: '创建或整文件覆盖 UTF-8 文本，最多 256 KiB。局部修改用 edit。',
  parameters: {type: 'object', properties: {path: workspacePath, content: {type: 'string'}},
    required: ['path', 'content'], additionalProperties: false},
};
const editTool = {
  name: 'edit', label: 'edit',
  description: '将已有文件中唯一匹配的非空 old 替换为 replacement。修改前后均限 256 KiB UTF-8 文本。',
  parameters: {type: 'object', properties: {path: workspacePath, old: {type: 'string'},
    replacement: {type: 'string'}}, required: ['path', 'old', 'replacement'], additionalProperties: false},
};
export function bashError(code) {
  if (code === 'disk_pressure') return '工作区文件系统空间不足，未执行。请报告阻塞，不要反复重试或删除其他成员的数据。';
  if (code === 'bash_memory_limit') return '命令运行时内存超限，已终止该 Bash 进程组。可能已产生部分效果，请先核对结果，缩小批次或降低并行度后再试。';
  if (code === 'memory_limit') return '内存不足，排队 60 秒超时，命令未启动。请减少并行任务或报告阻塞，不要立即重试。';
  if (code === 'sleep_disabled') return '禁止调用 sleep，整条命令未执行。请直接检查状态，或用 async:true 启动有实际工作的命令，等待完成回执。不要用其他方式空等或反复轮询。';
  if (code === 'credential_in_url') return '命令中的 HTTP(S) URL 含内嵌凭据，已拒绝执行。';
  if (code === 'tool_timeout') return '命令已超时。可能已产生部分效果；先核对结果，不要原样重跑。可以缩小范围或换用其他办法。';
  if (code === 'exec_failed') return '命令未能启动或以非零状态退出。先检查原因及可能产生的部分效果，再决定下一步。';
  if (code === 'arguments') return 'command 须为非空 Bash 命令文本（UTF-8 最多 32 KiB，不含 NUL）；较长内容先用 write 写入工作区，再用短命令执行。可选 timeout 为 1–600 秒（默认 120 秒）。';
  if (code === 'tool_permission') return '当前会话或成员未获 Bash 授权，或工作区已失效。';
  if (code === 'sandbox_unavailable') return '当前执行后端不可用；宿主未改用无沙箱执行。';
}

const bashTool = {
  name: 'bash', label: 'bash',
  description: '在工作区根目录运行非交互式 Bash 命令。',
  parameters: {type: 'object', properties: {command: {type: 'string',
    description: '非空命令，UTF-8 最多 32 KiB。直接调用 sleep 会被拒绝；耗时任务可用 async:true。'},
    timeout: {type: 'integer', minimum: 1, maximum: 600, description: '超时秒数，默认 120。'}}, required: ['command'], additionalProperties: false},
};
const fileTools = [readTool, writeTool, editTool, bashTool];
const fileToolNames = new Set(fileTools.map(({name}) => name));

function describeFileTool(tool, mode) {
  if (tool.name === 'bash') {
    const scope = mode === 'full-access'
      ? '当前 full-access：本机执行，可联网和访问 localhost。HOME 指向工作区，不继承终端的代理和凭据环境变量。'
      : mode === 'workspace-write'
        ? '当前 workspace-write：沙箱内执行，不能访问宿主网络或 localhost；临时文件用 "$TMPDIR"。macOS 沙箱禁止本地监听。'
        : '网络能力取决于会话权限。';
    return {...tool, description: tool.description + scope};
  }
  if (tool.name !== 'write' && tool.name !== 'edit') return tool;
  if (mode === 'read-only') return {...tool, description: `${tool.description}当前只读，不可写入。`};
  if (mode === 'workspace-write' && tool.name === 'write') {
    return {...tool, description: `${tool.description}自动创建缺少的父目录。`};
  }
  if (mode !== 'full-access') return tool;
  const {parameters} = tool;
  return {...tool, parameters: {...parameters, properties: {...parameters.properties, path: fullPath}}};
}

export function chatTools({grantedTools, mode, view, request, observed,
  workspaceRead = false}) {
  if (!Array.isArray(grantedTools)) throw new TypeError('grantedTools must be the host-computed grant list');
  const granted = new Set(grantedTools);
  const allowed = name => granted.has(name);
  const files = workspaceRead ? fileTools.filter(tool => allowed(tool.name)).map(tool => describeFileTool(tool, mode)) : [];
  const definitions = [...ledgerToolDefinitions, ...files]
    .filter(tool => fileToolNames.has(tool.name) || ['broadcast', 'send_message', 'stop_working', 'ask_for_confirmation', 'update_workspace_prompt'].includes(tool.name) || allowed(tool.name));
  return definitions.map(tool => {
    if (tool.name === 'trace' || actionArgumentHints.has(tool.name)) {
      return {...tool, execute: async (callId, args) => {
        try {
          let result;
          if (tool.name === 'trace') {
            const actions = tool.parameters.properties.action.enum;
            ensure(args.action === undefined || actions.includes(args.action),
              'arguments', `trace 的 action 可省略，或使用 ${actions.join('/')}`);
            result = view({...(args.action === 'history' ? {action: 'history'} : {}), query: args.query || '', kinds: args.kinds || null,
              agent: args.agent || null,
              limit: args.limit ?? 20, cursor: args.cursor ?? null, agentContext: true});
          } else {
            result = await request(tool.name, callId, redactValue(args), observed());
            if (result?.decision) return decisionResult(result);
            if (tool.name === 'ask_for_confirmation' && result?.waiting) {
              return {content: [{type: 'text', text: JSON.stringify(result)}], details: {ok: true, endTurn: true}};
            }
            if (result?.channelConflict) {
              const {source, seq} = result.channelConflict;
              return {content: [{type: 'text', text: `channel_conflict: 信道冲突，本次未发送。请先阅读 ${source} 的广播 #${seq}，再结合最新信息判断是否需要重发，以及重发时应发送什么内容。`}],
                details: {ok: false, code: 'channel_conflict', delivery: 'preload', channelMessage: seq}};
            }
          }
          return {content: [{type: 'text', text: JSON.stringify(result)}], details: {ok: true}};
        } catch (error) {
          const code = error.code || error.name;
          const message = code === 'arguments' && actionArgumentHints.has(tool.name) ? actionArgumentHints.get(tool.name) : error.message;
          return {content: [{type: 'text', text: `${code}: ${message}`}],
            details: {ok: false, code, unknown: unknownOutcomes.has(code)}};
        }
      }};
    }
    return {
      ...tool,
      execute: async (callId, args) => {
        try {
          const clean = ledgerToolsViaHost.has(tool.name) ? redactValue(args) : args;
          const result = await request(tool.name, callId, clean, observed());
          if (result?.decision) return decisionResult(result);
          if (tool.name === 'bash' && Number.isInteger(result?.exit) && result.exit !== 0) {
            return {content: [{type: 'text', text: `exec_failed: 命令非零退出；输出可能不完整。\n${JSON.stringify(redactValue(result))}`}],
              details: {ok: false, code: 'exec_failed'}};
          }
          return {content: [{type: 'text', text: JSON.stringify(tool.name === 'bash' ? redactValue(result) : result)}],
            details: {ok: true}};
        } catch (error) {
          const code = error.code ?? 'tool_permission';
          const toolError = code === 'goal_report_required' ? '尚未停止。先用 broadcast（audience=user，type=update，subject 写标题，text 写进展）成功报告当前目标。全目标已达成才在 text 开头写 [GOAL_DONE] 加证据；停工理由和私信不计确认。再同步调用 stop_working。' :
            tool.name === 'stop_working' && code === 'arguments' ? '必须传非空 reason；目标可附 status，暂停理由会公开。' :
            tool.name === 'update_workspace_prompt' && code === 'tool_permission' ? '只能修改自己的工作规范；仅当前会话指挥官可指定其他在场成员。' :
            tool.name === 'bash' || code === 'disk_pressure' ? bashError(code) :
              code === 'path' && ['read', 'write', 'edit'].includes(tool.name) ? tool.parameters.properties.path.description :
              tool.name === 'read' && code === 'not_found' ? '工作区路径不存在，请核对相对路径。' :
              tool.name === 'edit' && code === 'edit_mismatch' ? '旧文本未在当前文件中精确匹配一次。请重新读取文件，再选择包含足够上下文的唯一片段。' :
              code === 'output_limit' && ['read', 'write', 'edit'].includes(tool.name)
                ? '文本文件超过 256 KiB。请将内容按模块分成较小文件；不要原样重复请求。' : undefined;
          return {content: [{type: 'text', text: `${code}: ${toolError ?? '工具请求失败'}`}],
          details: {ok: false, code, unknown: unknownOutcomes.has(code)}};
        }
      },
    };
  });
}

function decisionResult(result) {
  return {content: [{type: 'text', text: result.decision}], details: result.rejected
    ? {ok: false, code: result.code ?? 'non_blocking'} : {ok: true}};
}

export function toolActorView(reader, options) {
  ensure(options?.agentContext === true, 'tool_permission', '只能读取 Agent 视图');
  return reader.readAgentView(options);
}
