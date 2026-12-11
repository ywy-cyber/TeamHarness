import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {payload, row, taskInput} from './coordination.mjs';
import {recoveryCli} from './recovery.mjs';
import {settingsFor} from './accept.mjs';

export async function protocolDiagnosticTests(stage, test, settings, directory, root) {
  if (!['P6', 'all'].includes(stage)) return;
  await test('P6 正式CLI拒绝诊断含具体ID/计数；整任务/交互/执行快照不变，重试不重复', async () => {
    const folder = fs.mkdtempSync(path.join(directory, 'diagnostics-'));
    fs.writeFileSync(path.join(folder, 'config.json'), JSON.stringify({active: 'fixture',
      profiles: {fixture: settingsFor(folder)}}));
    const api = (method, route, body, expected) => recoveryCli(root, folder, method, route, body, expected);
    const task = await api('POST', '/api/tasks', taskInput({items: [
      {id: 'I001', independent: true}, {id: 'I002', independent: true}
    ]}));
    const rows = [row('I001', 'one'), row('I002', 'two')];
    const openBody = {task_id: task.id, actor: 'A', peer: 'B', submission_id: 'open', payload: payload(rows)};
    const before = await api('GET', `/api/tasks/${task.id}`);
    const first = await api('POST', '/api/team/open', {...openBody, payload: payload(rows, ['I001'])}, 1);
    assert.equal(first.error, 'opinion_ids');
    assert.match(first.message, /预期0实际1.*未知ID:I001.*首条观点必须\[\]/);
    assert.deepEqual(await api('GET', `/api/tasks/${task.id}`), before);
    const opened = await api('POST', '/api/team/open', openBody);
    const route = `/api/team/${opened.id}/reply`;
    const snapshot = async () => ({
      task: await api('GET', `/api/tasks/${task.id}`),
      team: await api('GET', `/api/team/${opened.id}`),
      sessions: await api('GET', '/api/sessions')
    });
    const errors = [];
    const reject = async (label, body, code, pattern) => {
      const initial = await snapshot();
      const error = await api('POST', route, body, 1);
      assert.equal(error.error, code, label);
      assert.match(error.message, pattern, label);
      assert.deepEqual(JSON.parse(error.message.split('\n当前前表:')[1]), {
        version: initial.team.version, previous: initial.team.messages.at(-1)
      }, `${label}返回当前前表供修正`);
      assert.deepEqual(await snapshot(), initial, `${label}不得改变正式消息/任务/执行/轮次`);
      errors.push({label, ...error});
    };
    const body = {actor: 'B', previous_version: 1, submission_id: 'retry-after-errors', payload: payload(rows, ['I001', 'I002'])};
    await reject('数量相等但重复抵消漏项', {...body, payload: payload(rows, ['I001', 'I001'])},
      'duplicate_id', /预期2实际2.*重复ID:I001.*缺失ID:I002.*未知ID:无/);
    await reject('数量相等混入外来ID', {...body, payload: payload(rows, ['I001', 'I099'])},
      'opinion_ids', /预期2实际2.*缺失ID:I002.*未知ID:I099/);
    await reject('漏项', {...body, payload: payload(rows, ['I001'])},
      'opinion_ids', /预期2实际1.*缺失ID:I002.*未知ID:无/);
    for (const attitude of ['maybe', 'yes', 'AGREE', '']) {
      const invalid = payload(rows, ['I001', 'I002']);
      invalid.观点表[0].态度 = attitude;
      await reject(`态度${JSON.stringify(attitude)}`, {...body, payload: invalid}, 'attitude', /非法态度.*只允许agree\/disagree/);
    }
    await reject('过期前序版本', {...body, previous_version: 0}, 'stale_version', /过期前表；预期1实际0/);
    const accepted = await api('POST', route, body);
    const acceptedSnapshot = await snapshot();
    assert.equal(acceptedSnapshot.team.rounds, 1);
    assert.equal(acceptedSnapshot.team.messages.length, 2);
    assert.deepEqual(await api('POST', route, body), accepted);
    assert.deepEqual(await snapshot(), acceptedSnapshot);
    await reject('同ID异内容', {...body, payload: {...body.payload, 自由信息: 'changed'}},
      'idempotency', /同一提交ID的内容发生变化/);
    fs.writeFileSync(path.join(folder, 'diagnostic-evidence.json'), JSON.stringify({
      first, errors, accepted, beforeRetry: acceptedSnapshot, afterRetry: await snapshot(),
      reusedEvidence: 'coordination.mjs：历史删除号retired_id；改动/受牵连项重确认；稳定编号与新增；三轮唯一升级'
    }, null, 2));
  });
}
