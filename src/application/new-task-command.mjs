import {createHash} from 'node:crypto';
import {ensure} from '../infrastructure/config.mjs';

export function newTaskFingerprint(text, run) {
  return createHash('sha256').update(JSON.stringify([text.trim(), run])).digest('hex');
}

export function validateRequestId(requestId) {
  ensure(typeof requestId === 'string' && /^[A-Za-z0-9._:-]{1,128}$/.test(requestId),
    'request_id', 'request_id 须为 1–128 个字母、数字或 . _ : -');
}

class ReplayReceipt extends Error {
  constructor(receipt) {
    super('重放已提交的任务回执');
    this.receipt = receipt;
  }
}

export function executeNewTask({ledger, receipts, stop, persistDispatch, scheduleDispatch, runStatusFor},
  {parsed, requestId, fingerprint, run}) {
  let generation;
  let receipt;
  let stopped;
  try {
    stopped = stop('用户消息硬停止', next => {
      if (requestId !== undefined) {
        const previous = receipts.read(requestId);
        if (previous) {
          ensure(previous.fingerprint === fingerprint,
            'idempotency_conflict', '此 request_id 已用于不同的 /new_task 请求');
          throw new ReplayReceipt(previous.result);
        }
      }

      generation = next;
      const roster = ledger.listRoster().map(entry => entry.agent);
      const members = parsed.agents.length ? parsed.agents : roster;
      ensure(members.length, 'agent', '队伍中没有可用的Agent');
      for (const agent of members) ensure(roster.includes(agent), 'targets', `目标不是队伍成员: ${agent}`);

      const message = ledger.userBroadcast({text: parsed.raw, targets: members});
      const grant = ledger.issueGrant({kind: 'new_task', message: parsed.raw});
      const task = ledger.createTask({title: parsed.title, goal: parsed.goal,
        acceptance: parsed.acceptance, owner: members[0], participants: members,
        createdBy: 'user', grantId: grant.id});
      const status = runStatusFor(members);
      receipt = {kind: 'new_task', message, task, agents: members, grant,
        deferred: !(run && status === 'ready'), run_status: status};
      if (!receipt.deferred) persistDispatch(members, {taskId: task.id}, next);
      if (requestId !== undefined) receipts.write(requestId, {fingerprint, result: receipt});
    });
  } catch (error) {
    if (!(error instanceof ReplayReceipt)) throw error;
    return {...error.receipt, stopped: [], dispatched: false, replayed: true};
  }

  if (!receipt.deferred) scheduleDispatch(generation);
  return {...receipt, stopped, dispatched: !receipt.deferred};
}
