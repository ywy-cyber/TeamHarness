import {randomUUID} from 'node:crypto';
import path from 'node:path';
import {ensure} from '../infrastructure/config.mjs';
import {itemAuthorized} from './team.mjs';

const overlap = (left, right) => left === '.' || right === '.' ||
  left === right || left.startsWith(`${right}/`) || right.startsWith(`${left}/`);

export class Tasks {
  constructor(store) { this.store = store; }
  get(id) {
    const task = this.store.get(`task:${id}`);
    ensure(task && !task.deleted, 'not_found', '任务不存在');
    return task;
  }
  list() { return this.store.list('task:').filter(task => !task.deleted); }
  create(input) {
    return this.store.transaction(() => this.createRecord(input));
  }
  createRecord(input) {
      const task = {id: randomUUID(), goal: '', acceptance: '', owner: '', deps: [], priority: 0,
        resources: [], status: 'todo', evidence: [], result: '', authorized: false, items: [],
        created: Date.now(), sequence: this.store.get('task-sequence') || 0, ...input};
      ensure(Object.keys(input).every(key => ['goal', 'acceptance', 'owner', 'deps', 'priority',
        'resources', 'authorized', 'items'].includes(key)), 'task', '创建时不能自定系统字段');
      this.validate(task);
      this.store.put('task-sequence', task.sequence + 1);
      this.store.put(`task:${task.id}`, task);
      return task;
  }
  validate(task) {
    for (const field of ['goal', 'acceptance', 'owner']) ensure(typeof task[field] === 'string' && task[field].trim(), 'task', `缺少 ${field}`);
    ensure(Number.isInteger(task.priority), 'task', 'priority须为整数');
    ensure(Array.isArray(task.deps) && new Set(task.deps).size === task.deps.length, 'dependency', '依赖须唯一');
    ensure(Array.isArray(task.resources) && task.resources.every(value => typeof value === 'string' &&
      value && !path.isAbsolute(value) && !value.split('/').includes('..')), 'resource', '资源须为工作区内相对路径');
    task.resources = [...new Set(task.resources.map(value =>
      path.normalize(value).replace(/\\/g, '/').replace(/\/$/, '') || '.'))];
    ensure(typeof task.authorized === 'boolean', 'permission', '授权须明确布尔值，仅用户入口可设');
    ensure(Array.isArray(task.items), 'task', 'items须为列表');
    const ids = task.items.map(item => item.id);
    ensure(ids.every(id => typeof id === 'string' && id) && new Set(ids).size === ids.length, 'task', '任务条目编号须唯一');
    const visit = (id, chain) => {
      ensure(!chain.includes(id), 'cycle', `依赖环: ${[...chain, id].join('→')}`);
      const next = id === task.id ? task : this.get(id);
      next.deps.forEach(dependency => visit(dependency, [...chain, id]));
    };
    visit(task.id, []);
    const visitItem = (id, chain) => {
      ensure(!chain.includes(id), 'cycle', '条目依赖环');
      const item = task.items.find(value => value.id === id);
      ensure(item, 'dependency', `未知条目依赖 ${id}`);
      ensure(Array.isArray(item.deps || []), 'dependency', '条目依赖须为数组');
      (item.deps || []).forEach(dependency => visitItem(dependency, [...chain, id]));
    };
    ids.forEach(id => visitItem(id, []));
  }
  update(id, patch) {
    const allowed = ['goal', 'acceptance', 'owner', 'deps', 'priority', 'resources'];
    return this.store.transaction(() => {
      const old = this.get(id);
      ensure(['todo', 'paused', 'blocked'].includes(old.status), 'task_busy', '运行/待停止/待验收/终态任务不能直接改动');
      ensure(Object.keys(patch).every(field => allowed.includes(field)), 'task', '不能通过修改字段伪造状态/权限/证据');
      ensure(!old.teamId || Object.keys(patch).every(field => ['priority', 'owner'].includes(field)),
        'scope_changed', '已有互审，改变原任务范围须建立新任务，不能沿用旧同意');
      ensure(!old.sessionId || Object.keys(patch).every(field => ['priority', 'owner'].includes(field)),
        'scope_changed', '已有执行会话，改变目标/验收/依赖/资源须新建任务，不能沿用旧上下文');
      const task = {...old, ...patch};
      this.validate(task);
      this.store.put(`task:${id}`, task);
      return task;
    });
  }
  ready() {
    const active = this.list().filter(task => ['running', 'pause_requested', 'cancel_requested'].includes(task.status));
    return this.list().filter(task => task.status === 'todo' && task.authorized && this.continuationReady(task) &&
      task.deps.every(id => this.get(id).status === 'done') &&
      !active.some(other => other.resources.some(left => task.resources.some(right => overlap(left, right)))))
      .sort((left, right) => right.priority - left.priority || left.sequence - right.sequence);
  }
  continuationReady(task) {
    if (!task.continuation) return true;
    const source = this.get(task.continuation.taskId);
    return task.continuation.waitFor.every(id => this.itemCurrent(source, id) &&
      source.itemResults[id].validation?.passed === true &&
      (!task.continuation.basis || task.continuation.basis[id] === source.itemResults[id].session));
  }
  claim(id) {
    return this.store.transaction(() => {
      const selected = this.ready()[0];
      ensure(selected && (!id || id === selected.id), 'not_ready', '任务非当前可派发项（依赖/优先级/对象锁）');
      selected.status = 'running';
      if (selected.continuation && !selected.continuation.basis) {
        const source = this.get(selected.continuation.taskId);
        selected.continuation.basis = Object.fromEntries(selected.continuation.waitFor.map(itemId =>
          [itemId, source.itemResults[itemId].session]));
      }
      selected.executedBy = selected.owner;
      this.store.put(`task:${selected.id}`, selected);
      return selected;
    });
  }
  control(id, action) {
    return this.store.transaction(() => {
      const task = this.get(id);
      ensure(['pause', 'resume', 'cancel', 'delete', 'rework'].includes(action), 'control', '未知任务动作');
      if (action === 'delete') {
        ensure(!['running', 'pause_requested', 'cancel_requested'].includes(task.status), 'task_busy', '运行项先取消并确认停止，删除卡片不会停止执行');
        ensure(!this.list().some(other => other.deps.includes(id)), 'dependency', '仍被其他任务依赖');
        task.deleted = true;
      } else if (action === 'resume' || action === 'rework') {
        ensure(['paused', 'blocked', 'review'].includes(task.status), 'control', '当前状态不可恢复/返工');
        task.status = 'todo';
      } else if (['pause_requested', 'cancel_requested'].includes(task.status)) {
        ensure(!(task.status === 'cancel_requested' && action === 'pause'), 'control', '取消受理后不能降为暂停');
        if (action === 'cancel') task.status = 'cancel_requested';
      } else if (task.status === 'running') {
        task.status = `${action}_requested`;
      } else {
        ensure(!['done', 'cancelled'].includes(task.status), 'control', '终态任务不能用暂停/取消重新打开');
        task.status = action === 'pause' ? 'paused' : 'cancelled';
      }
      this.store.put(`task:${id}`, task);
      return task;
    });
  }
  stopped(id, status) {
    const task = this.get(id);
    ensure(['paused', 'cancelled', 'blocked'].includes(status), 'state', '非法停止状态');
    task.status = status;
    this.store.put(`task:${id}`, task);
    return task;
  }
  itemCurrent(task, itemId) {
    const team = task.teamId && this.store.get(`team:${task.teamId}`);
    const result = task.itemResults?.[itemId];
    const current = team?.current[itemId];
    return Boolean(this.continuationReady(task) && itemAuthorized(team, itemId) && result && current && !result.stale &&
      result.info === current.info && result.revision === current.revision);
  }
  teamReady(task) {
    const team = task.teamId && this.store.get(`team:${task.teamId}`);
    return Boolean(team && (team.state === 'agreed' || team.unresolved.every(id =>
      team.decisions?.[id]?.action === 'accept' && !team.decisions[id].superseded)) && task.items.length &&
      task.items.every(item => this.itemCurrent(task, item.id) && task.itemResults[item.id].validation?.passed === true));
  }
  reviewItem(id, itemId, {reviewer, evidence, passed}) {
    return this.store.transaction(() => {
      const task = this.get(id);
      ensure(['todo', 'blocked'].includes(task.status), 'task_busy', '先等待当前执行实际停止，再验收条目');
      ensure(task.items.some(item => item.id === itemId) && this.itemCurrent(task, itemId),
        'stale_result', '条目未交付、未获同意或版本/依赖已变，不能沿用旧验收');
      const result = task.itemResults[itemId];
      ensure(typeof reviewer === 'string' && reviewer.trim() && reviewer !== result.executor,
        'self_review', '独立验收者不能是执行者');
      ensure(typeof evidence === 'string' && evidence.trim() && typeof passed === 'boolean',
        'evidence', '须提供实际核对证据及布尔passed；同意不替代验证');
      const session = this.store.get(`session:${result.session}`);
      ensure(session?.status === 'ended' && !session.pendingTools.length, 'reconcile', '条目执行未正常结束或有未知操作');
      result.validation = {reviewer, evidence, passed};
      result.review = passed ? '独立验收通过' : '独立验收驳回，待返工';
      if (this.teamReady(task)) {
        task.status = 'review';
        task.result = '全部授权条目已交付并逐项独立验收；等待整体验收';
        task.evidence = task.items.map(item => `${item.id} session:${task.itemResults[item.id].session} ${task.itemResults[item.id].validation.evidence}`);
      }
      this.store.put(`task:${id}`, task);
      return task;
    });
  }
  reworkItem(id, itemId, reason) {
    return this.store.transaction(() => {
      const task = this.get(id);
      ensure(['todo', 'blocked', 'review'].includes(task.status), 'task_busy', '当前执行未停止或任务已终结');
      ensure(typeof reason === 'string' && reason.trim(), 'evidence', '返工须说明核对结果与原因');
      const result = task.itemResults?.[itemId];
      ensure(result, 'not_found', '没有此条目的交付记录');
      const session = this.store.get(`session:${result.session}`);
      ensure(session && ['ended', 'error', 'paused', 'cancelled'].includes(session.status) &&
        !session.pendingTools.length, 'reconcile', '旧执行未停止或未知操作未核对');
      task.itemHistory ??= [];
      task.itemHistory.push({itemId, reason, previous: result});
      delete task.itemResults[itemId];
      if (task.continuation) {
        delete task.continuation.basis;
        for (const previous of Object.values(task.itemResults)) previous.stale = true;
      }
      const affected = new Set([itemId]);
      let expanded = true;
      while (expanded) {
        expanded = false;
        for (const item of task.items) if (!affected.has(item.id) &&
          (item.deps || []).some(dependency => affected.has(dependency))) {
          affected.add(item.id); expanded = true;
        }
      }
      for (const affectedId of affected) if (task.itemResults[affectedId]) task.itemResults[affectedId].stale = true;
      task.status = 'todo';
      this.store.put(`task:${id}`, task);
      return task;
    });
  }
  submit(id, result, evidence) {
    return this.store.transaction(() => {
      const task = this.get(id);
      ensure(task.status === 'running', 'state', '只有执行中的任务可提交');
      ensure(!task.teamId || this.teamReady(task), 'team_not_ready', 'Team仍有未决或未独立验收条目，不能总提交');
      ensure(typeof result === 'string' && result.trim() && Array.isArray(evidence) && evidence.length &&
        evidence.every(item => typeof item === 'string' && item.trim()), 'evidence', '结果及实际证据不可为空');
      task.result = result; task.evidence = evidence; task.status = 'review';
      this.store.put(`task:${id}`, task);
      return task;
    });
  }
  accept(id, {reviewer, evidence, passed}) {
    return this.store.transaction(() => {
      const task = this.get(id);
      ensure(task.status === 'review', 'state', '任务尚未提交验收');
      ensure(!task.teamId || this.teamReady(task), 'team_not_ready', 'Team版本/依赖或逐项验收不满足，不能完成');
      ensure(typeof reviewer === 'string' && reviewer && reviewer !== (task.executedBy || task.owner) &&
        (!task.teamId || !Object.values(task.itemResults || {}).some(result => result.executor === reviewer)),
      'self_review', '独立验收者不能是执行者；重新分配负责人不改变交付来源');
      ensure(typeof evidence === 'string' && evidence.trim(), 'evidence', '同意不能代替实际验证证据');
      ensure(typeof passed === 'boolean', 'evidence', 'passed须为布尔值');
      task.status = passed === true ? 'done' : 'blocked';
      task.validation = {reviewer, evidence, passed: passed === true};
      this.store.put(`task:${id}`, task);
      return task;
    });
  }
}
