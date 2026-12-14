import {randomUUID} from 'node:crypto';
import {piAgentKernel, orderChannelResults} from './agent.mjs';
import {ContextHistory, contextProjection} from './context-history.mjs';
import {toolDispatch} from '../infrastructure/tools.mjs';
import {requirePermissionMode} from '../infrastructure/permission-policy.mjs';
import {isNativeTeamTool, itemAuthorized} from '../domain/team.mjs';
import {isLedgerTool} from './ledger-tools.mjs';
import {Tasks} from '../domain/tasks.mjs';
import {config, ensure, effectiveConfig} from '../infrastructure/config.mjs';
import {Trace, runEvent, terminalEvent, toolEvent, toolFailure} from '../infrastructure/trace.mjs';
import {RunGeneration} from './run-generation.mjs';
import {sqliteRunGeneration} from '../infrastructure/sqlite-run-generation.mjs';
import {isInternalTeamMessage} from './team-runtime.mjs';

export {loadInstructions} from '../infrastructure/project-instructions.mjs';

const unknownStopMessage = '工具副作用未知（unknown）；未确认停止，必须先核对，不会自动重放';
export const CONVERSATION_PERMISSION_KEY = 'conversation-permission';

function executionAlive(value) {
  if (!['running', 'pause_requested', 'cancel_requested'].includes(value.status) || !value.execution_pid) return false;
  try { process.kill(value.execution_pid, 0); return true; }
  catch (error) { return error.code !== 'ESRCH'; }
}

export class Runtime {
  constructor(store, {kernel = piAgentKernel} = {}) {
    this.store = store;
    this.active = new Map();
    this.trace = new Trace(store);
    this.generation = new RunGeneration(sqliteRunGeneration(store));
    this.kernel = kernel;
  }
  session(settings) {
    const value = {id: randomUUID(), settings, messages: [], status: 'idle', events: [],
      review: '未独立互审', pendingTools: []};
    this.store.put(`session:${value.id}`, value);
    return value;
  }
  get(id) {
    const value = this.store.get(`session:${id}`);
    ensure(value, 'not_found', '会话不存在');
    return value;
  }
  stopState(value) {
    const interrupted = !this.active.has(value.id) && Boolean(value.execution_pid) &&
      ['running', 'pause_requested', 'cancel_requested'].includes(value.status) && !executionAlive(value);
    const executing = this.active.has(value.id) ||
      !interrupted && ['running', 'pause_requested', 'cancel_requested'].includes(value.status);
    const unknown = !executing && (interrupted || value.pendingTools.length > 0 || value.status === 'unknown');
    return {stopped: !executing && !unknown && !value.pendingTools.length, unknown,
      stopStatus: unknown ? 'unknown' : executing ? 'pending' : 'stopped',
      stopMessage: unknown ? unknownStopMessage :
        executing ? '执行或停止确认尚未结束；取消受理不代表已经停止' : '执行已结束且无待核对工具'};
  }
  view(id) {
    const value = this.get(id);
    const state = this.stopState(value);
    return {...value, ...state,
      ...(value.teamRun ? {messages: value.messages.filter(message => !isInternalTeamMessage(message))} : {}),
      ...(state.unknown &&
      ['running', 'pause_requested', 'cancel_requested'].includes(value.status) ? {status: 'unknown'} : {}),
      settings: effectiveConfig(value.settings)};
  }
  control(id, action) {
    ensure(['pause', 'cancel', 'resume'].includes(action), 'control', '未知控制动作；核对须走带证据的reconcile接口');
    return this.store.transaction(() => {
      const value = this.get(id);
      if (action === 'resume') {
        ensure(!this.active.has(id) && ['paused', 'idle', 'ended', 'error'].includes(value.status) &&
          !value.pendingTools.length, 'reconcile', '运行中/未知写入需先核对；不会重放操作');
        value.status = 'idle';
      } else {
        ensure(!(value.status === 'cancel_requested' && action === 'pause'), 'control', '取消受理后不可降为暂停');
        value.status = this.stopState(value).unknown ? 'unknown' :
          this.active.has(id) || ['running', 'pause_requested', 'cancel_requested'].includes(value.status) ? `${action}_requested` :
          value.pendingTools.length ? 'unknown' : action === 'pause' ? 'paused' : 'cancelled';
        this.active.get(id)?.abort();
      }
      const state = this.stopState(value);
      if (state.unknown && !value.error?.includes(state.stopMessage)) {
        value.error = [value.error, state.stopMessage].filter(Boolean).join('\n');
      }
      this.store.put(`session:${id}`, value);
      return {id, status: value.status, ...state, pendingTools: [...value.pendingTools]};
    });
  }
  reconcile(id, evidence) {
    ensure(typeof evidence === 'string' && evidence.trim(), 'evidence', '核对必须有实际结果证据');
    ensure(!this.active.has(id), 'control', '仍在执行');
    const value = this.get(id);
    ensure(!executionAlive(value), 'control', '旧执行进程仍存活，不能将取消受理或未知结果当作实际停止');
    ensure(value.status !== 'running' || value.pendingTools.length || value.execution_pid,
      'control', '未知运行进程须先确认停止');
    value.reconciliation = evidence;
    value.pendingTools = [];
    value.status = 'idle';
    this.store.put(`session:${id}`, value);
    return this.view(id);
  }
  recordInterruptedContext(value, reason) {
    if (!value.teamRun || !value.actor) return;
    const receiptKey = `interrupted-context:${value.id}`;
    if (this.store.get(receiptKey)) return;
    const completed = value.messages.filter(message => message.role === 'toolResult');
    const pending = [...value.pendingTools];
    if (!completed.length && !pending.length) return;
    new ContextHistory(this.store, `agent:${value.actor}`).append([{role: 'user', timestamp: Date.now(),
      content: [{type: 'text', text: `[Harness 执行中断通知；非用户指令]\n${JSON.stringify({
        session: value.id, reason, completedToolResults: completed, pendingToolCalls: pending,
        rule: '已记录结果的操作不可盲目重做；pending 调用结果未知，须先核对实际副作用。',
      })}`}]}]);
    this.store.put(receiptKey, {recorded: true});
  }

  hardStop(reason = '用户硬停止', onStop = () => {}) {
    const stopped = this.generation.stop(generation => {
      const interrupted = [];
      for (const value of this.store.list('session:')) {
        if (!['running', 'pause_requested', 'cancel_requested'].includes(value.status)) continue;
        this.recordInterruptedContext(value, reason);
        value.status = 'interrupted';
        value.error = [value.error, reason].filter(Boolean).join('\n');
        this.store.put(`session:${value.id}`, value);
        interrupted.push(value.id);
      }
      onStop(generation);
      return interrupted;
    });
    for (const id of stopped) this.active.get(id)?.abort(new Error(reason));
    return stopped;
  }
  hardStopActor(agent, reason = '用户将该Agent移出队伍') {
    const stopped = [];
    for (const [id, controller] of this.active) {
      const value = this.get(id);
      if (value.actor !== agent) continue;
      this.recordInterruptedContext(value, reason);
      value.hardStop = true;
      value.status = 'interrupted';
      value.error = [value.error, reason].filter(Boolean).join('\n');
      this.store.put(`session:${id}`, value);
      controller.abort(new Error(reason));
      stopped.push(id);
    }
    for (const value of this.store.list('session:')) {
      if (value.actor !== agent || this.active.has(value.id)) continue;
      if (!['running', 'pause_requested', 'cancel_requested'].includes(value.status)) continue;
      this.recordInterruptedContext(value, reason);
      value.hardStop = true;
      value.status = 'interrupted';
      value.error = [value.error, reason].filter(Boolean).join('\n');
      this.store.put(`session:${value.id}`, value);
      stopped.push(value.id);
    }
    return stopped;
  }
  async prompt(id, prompt, {transport, extraTools = [], preloaded = [], chatCursor, preloadNext, terminalTools, bareFinalReminder,
    requireTeamPermission, onProviderContext, projectRoleMessages, teammateSnapshot, generation = this.generation.current()} = {}) {
    let value = this.get(id);
    ensure(!value.teamRun || requireTeamPermission, 'permission', '团队会话只能从团队运行入口执行');
    ensure(typeof prompt === 'string' && prompt.trim(), 'prompt', 'prompt不能为空');
    ensure(Array.isArray(preloaded) && preloaded.every(message => message && message.role === 'user'),
      'context', '预装消息须为用户消息');
    const permissionMode = requirePermissionMode(this.store.get(CONVERSATION_PERMISSION_KEY));
    // 工具清单由成员配置决定；会话权限只在调用时执行，不改变已装载的工具。
    const settings = config({...value.settings, permission_mode: permissionMode});
    this.trace.initialize();
    let run;
    let failure;
    const steps = new Map();
    value = this.generation.commit(generation, () => {
      const current = this.get(id);
      ensure(!this.active.has(id) && ['idle', 'ended', 'error'].includes(current.status) &&
        !current.pendingTools.length, 'session_busy', '会话运行中或有未知操作；请先停止并核对');
      run = runEvent(current.execution_pid || current.events.length ? randomUUID() : id, current.actor, 'run_started');
      current.status = 'running';
      delete current.terminatedBy;
      current.execution_pid = process.pid;
      this.store.put(`session:${id}`, current);
      this.trace.append(run);
      return current;
    });
    const controller = new AbortController();
    this.active.set(id, controller);
    try {
      const requireMode = () => ensure(this.store.get(CONVERSATION_PERMISSION_KEY) === permissionMode,
        'permission', '会话权限已改变，旧运行禁止继续请求或执行工具');
      const {tools} = toolDispatch(settings, extraTools, {signal: controller.signal, beforeInvoke: () => {
        this.generation.requireCurrent(generation);
        requireMode();
        requireTeamPermission?.();
      }});
      const offered = new Set(tools.map(tool => tool.name));
      const history = value.teamRun ? new ContextHistory(this.store, `agent:${value.actor}`) : null;
      const initialMessages = history ? await history.project() : [];
      const projection = history ? contextProjection(history, {
        settings, transport, initialMessages, snapshot: teammateSnapshot, beforeCommit: () => {
          this.generation.requireCurrent(generation);
          requireTeamPermission?.();
        },
      }) : undefined;
      const result = await this.kernel.execute(settings, prompt, {transport,
        messages: [...initialMessages, ...value.messages, ...preloaded],
        preloadNext, terminalTools, bareFinalReminder, onProviderContext, projectRoleMessages,
        prepareProviderContext: projection,
        tools, signal: controller.signal,
        recoverableTools: extraTools.filter(tool => offered.has(tool.name) &&
          (isNativeTeamTool(tool) || isLedgerTool(tool))).map(tool => tool.name),
        beforeRequest: () => {
          this.generation.requireCurrent(generation);
          requireMode();
          requireTeamPermission?.();
          const current = this.get(id);
          ensure(current.status === 'running', 'control_stop', '暂停或取消已到安全点');
          if (current.taskId) {
            const task = this.store.get(`task:${current.taskId}`);
            ensure(task?.status === 'running', 'control_stop', '任务暂停/取消已到安全点');
            if (current.itemBasis) {
              const team = this.store.get(`team:${task.teamId}`);
              const item = team?.current[current.itemBasis.id];
              ensure(new Tasks(this.store).continuationReady(task) && itemAuthorized(team, current.itemBasis.id) && item?.info === current.itemBasis.info &&
                item?.revision === current.itemBasis.revision, 'proposal_changed', '条目或依赖版本已变，停止并核对，不沿用旧同意');
            }
          }
        },
        onFailure: diagnosis => { failure = diagnosis; },
        onEvent: event => this.store.transaction(() => {
          if (!this.generation.isCurrent(generation)) return;
          const current = this.get(id);
          if (current.hardStop && event.type !== 'tool_execution_end') return;
          const at = Date.now();
          current.events.push({type: event.type, at,
            ...(event.toolName ? {tool: event.toolName, call: event.toolCallId} : {})});
          if (event.type === 'message_end') current.messages.push(event.message);
          if (event.type === 'tool_execution_start') {
            current.pendingTools.push(event.toolCallId);
            const step = toolEvent(run, randomUUID(), 'tool_started', event.toolName, at);
            steps.set(event.toolCallId, step);
            this.trace.append(step);
          }
          if (event.type === 'tool_execution_end') {
            const step = steps.get(event.toolCallId);
            if (step) {
              steps.delete(event.toolCallId);
              const failed = event.isError || event.result?.details?.ok === false;
              this.trace.append({...step, kind: failed ? 'tool_failed' : 'tool_finished', at,
                ...(failed ? {code: toolFailure(event)} : {})});
            }
            if (!event.result?.details?.unknown) current.pendingTools =
              current.pendingTools.filter(tool => tool !== event.toolCallId);
          }
          this.store.put(`session:${id}`, current);
        })});
      this.store.transaction(() => {
        value = this.get(id);
        if (!this.generation.isCurrent(generation) || value.hardStop) {
          this.trace.append(terminalEvent(run, {...value, status: 'interrupted'}));
          return;
        }
        // 已结束的工具批次即使返回错误也必须保存，避免下一轮忘记已经发生的副作用。
        // pendingTools 非空仍走 unknown 核对流程，不把未确认批次当作完整上下文。
        if (projection && !value.pendingTools.length) {
          // 只记录已经发生的结果，不授予新工具权限；设置撤销不能抹掉执行证据。
          projection.sync(orderChannelResults({messages: result.messages}));
        }
        value.messages = result.messages;
        value.status = value.status === 'pause_requested' ? 'paused' :
          value.status === 'cancel_requested' ? 'cancelled' : result.status;
        if (value.status === 'ended' && result.terminatedBy) value.terminatedBy = result.terminatedBy;
        value.error = result.error;
        value.chatCursor = Math.max(value.chatCursor || 0, chatCursor || 0);
        if (value.pendingTools.length && ['paused', 'cancelled'].includes(value.status)) {
          value.status = 'unknown';
          value.error = [value.error, unknownStopMessage].filter(Boolean).join('\n');
        }
        this.store.put(`session:${id}`, value);
        const end = terminalEvent(run, value, failure);
        if (end) this.trace.append(end);
      });
      this.active.delete(id);
      return this.view(id);
    } catch (error) {
      const current = this.store.transaction(() => {
        value = this.get(id);
        if (!this.generation.isCurrent(generation) || value.hardStop) {
          this.trace.append(terminalEvent(run, {...value, status: 'interrupted'}));
          return false;
        }
        value.status = 'error';
        value.error = error.message;
        this.store.put(`session:${id}`, value);
        this.trace.append(terminalEvent(run, controller.signal.aborted ?
          {...value, status: 'cancelled'} : value));
        return true;
      });
      if (!current) {
        this.active.delete(id);
        return this.view(id);
      }
      throw error;
    } finally { this.active.delete(id); }
  }
}

