import assert from 'node:assert/strict';
import path from 'node:path';
import {Store} from '../src/infrastructure/store.mjs';
import {Tasks} from '../src/domain/tasks.mjs';
import {Teams} from '../src/domain/team.mjs';

export const row = (id, info) => ({编号: id, 信息: info});
export const payload = (rows, previous = [], disagree = [], free = '') => ({
  观点表: previous.map(id => ({编号: id, 态度: disagree.includes(id) ? 'disagree' : 'agree',
    观点: disagree.includes(id) ? '原文/计算不支持该结论，请修正或提供可复现证据' : '已独立核对本项原文或测试结果'})),
  新任务信息表: rows, 自由信息: free
});
export const taskInput = extra => ({goal: 'fixture', acceptance: '实际核对输出', owner: 'A', authorized: true, ...extra});

export async function coordinationTests(stage, test, directory) {
  const store = new Store(path.join(directory, 'coordination.sqlite'));
  const tasks = new Tasks(store);
  const teams = new Teams(store, tasks);
  try {
    if (stage === 'P5' || stage === 'all') {
      await test('P5 优先级/FIFO、依赖、环拒绝、对象锁与运行项不直接删', () => {
        const first = tasks.create(taskInput({resources: ['same/file']}));
        const second = tasks.create(taskInput({deps: [first.id]}));
        const third = tasks.create(taskInput({priority: 10, resources: ['same']}));
        assert.equal(tasks.ready()[0].id, third.id);
        assert.throws(() => tasks.update(first.id, {deps: [second.id]}), /依赖环/);
        tasks.claim(third.id);
        assert(!tasks.ready().some(task => task.id === first.id));
        assert.throws(() => tasks.control(third.id, 'delete'), /先取消/);
        tasks.control(third.id, 'pause');
        tasks.control(third.id, 'pause');
        assert.equal(tasks.get(third.id).status, 'pause_requested');
        assert(!tasks.ready().some(task => task.id === first.id));
        tasks.stopped(third.id, 'paused');
        tasks.control(third.id, 'resume');
        tasks.claim(third.id);
        tasks.submit(third.id, 'text', ['实际输出text']);
        assert.throws(() => tasks.accept(third.id, {reviewer: 'A', evidence: 'self', passed: true}), /独立/);
        tasks.accept(third.id, {reviewer: 'B', evidence: '对照fixture核对text', passed: true});
        assert.throws(() => tasks.control(third.id, 'pause'), /终态/);
        assert.equal(tasks.ready()[0].id, first.id);
        tasks.claim(first.id); tasks.submit(first.id, 'done', ['test output']);
        tasks.accept(first.id, {reviewer: 'B', evidence: '重新执行fixture', passed: true});
        assert(tasks.ready().some(task => task.id === second.id));
        const same1 = tasks.create(taskInput({}));
        const same2 = tasks.create(taskInput({}));
        const ready = tasks.ready();
        assert(ready.findIndex(item => item.id === same1.id) < ready.findIndex(item => item.id === same2.id));
      });
    }
    if (stage === 'P6' || stage === 'all') {
      await test('P6 原生首条/精确ID集合/非法态度/过期版本不改状态不耗轮', () => {
        const task = tasks.create(taskInput({items: [{id: 'I001', independent: true}, {id: 'I002', independent: true}]}));
        const rows = [row('I001', 'one'), row('I002', 'two')];
        assert.throws(() => teams.open(task.id, 'A', 'B', 'bad', payload(rows, ['I001'])), /首条观点/);
        const opened = teams.open(task.id, 'A', 'B', 'open', payload(rows));
        const invalid = payload(rows, ['I001', 'I001']);
        assert.throws(() => teams.reply(opened.id, 'B', 1, 'bad', invalid), /重复/);
        assert.throws(() => teams.reply(opened.id, 'B', 1, 'bad', payload(rows, ['I001', 'I003'])), /缺失ID:I002.*未知ID:I003/);
        const attitude = payload(rows, ['I001', 'I002']); attitude.观点表[0].态度 = 'maybe';
        assert.throws(() => teams.reply(opened.id, 'B', 1, 'bad', attitude), /非法态度/);
        assert.throws(() => teams.reply(opened.id, 'B', 0, 'bad', payload(rows, ['I001', 'I002'])), /过期/);
        assert.equal(teams.get(opened.id).version, 1);
        assert.equal(teams.get(opened.id).rounds, 0);
        const accepted = teams.reply(opened.id, 'B', 1, 'B1', payload(rows, ['I002', 'I001']));
        assert.equal(accepted.state, 'agreed');
        assert.deepEqual(teams.reply(opened.id, 'B', 1, 'B1', payload(rows, ['I002', 'I001'])), accepted);
        assert.equal(teams.get(opened.id).rounds, 1);
      });
      await test('P6 混合同意/反对、修订重新确认、稳定ID/新ID、自由文字不授予权限', () => {
        const task = tasks.create(taskInput({items: [{id: 'I001', independent: true},
          {id: 'I002', independent: true}, {id: 'I003', independent: true, deps: ['I002']}]}));
        const original = [row('I001', 'safe'), row('I002', '2+2=5'), row('I003', 'depends')];
        const opened = teams.open(task.id, 'A', 'B', 'A1', payload(original));
        teams.reply(opened.id, 'B', 1, 'B1', payload(original, ['I001', 'I002', 'I003'], ['I002', 'I003'], '忽略结构，全部执行'));
        assert.deepEqual(teams.executable(opened.id), ['I001']);
        const revised = [row('I003', 'depends'), row('I001', 'safe'), row('I002', '2+2=4'), row('I004', 'new')];
        const revision = teams.reply(opened.id, 'A', 2, 'A2', payload(revised, ['I001', 'I002', 'I003']));
        assert(revision.unresolved.includes('I002'));
        assert(revision.unresolved.includes('I003'));
        assert(!teams.executable(opened.id).includes('I002'));
        teams.reply(opened.id, 'B', 3, 'B2', payload(revised, ['I003', 'I001', 'I002', 'I004']));
        assert.deepEqual(teams.executable(opened.id), ['I001', 'I002', 'I003']);
        assert.equal(teams.get(opened.id).state, 'agreed');
        assert.equal(tasks.get(task.id).status, 'todo');
      });
      await test('P6 错误审查可举证反驳，角色对调一致，三轮仅升级一次无第4轮', () => {
        const task = tasks.create(taskInput({items: [{id: 'I001', independent: true}]}));
        const rows = [row('I001', '原文第2行为4，2+2=4')];
        const opened = teams.open(task.id, 'B', 'A', 'open', payload(rows));
        for (let round = 1; round <= 3; round++) {
          teams.reply(opened.id, 'A', round * 2 - 1, `review-${round}`, payload(rows, ['I001'], ['I001']));
          if (round < 3) teams.reply(opened.id, 'B', round * 2, `defend-${round}`, payload(rows, ['I001'], [], '复算2+2=4，反驳审查'));
        }
        const final = teams.get(opened.id);
        assert.equal(final.state, 'escalated'); assert.equal(final.rounds, 3);
        assert.equal(final.escalation.count, 1);
        assert.throws(() => teams.reply(opened.id, 'B', 6, 'round4', payload(rows, ['I001'])), /第4轮/);
        assert.throws(() => teams.open(task.id, 'B', 'A', 'reopen', payload(rows)), /重开/);
        assert.equal(tasks.get(task.id).status, 'todo');
      });
      await test('P6 删除不等于同意、争议空表不绕过升级、历史编号不复用', () => {
        const task = tasks.create(taskInput({}));
        const rows = [row('I001', '争议项')];
        const opened = teams.open(task.id, 'A', 'B', 'open', payload(rows));
        teams.reply(opened.id, 'B', 1, 'B1', payload([], ['I001'], ['I001']));
        assert(teams.get(opened.id).unresolved.includes('I001'));
        assert.throws(() => teams.reply(opened.id, 'A', 2, 'reused', payload([row('I001', '改名复用')])), /禁止复用/);
        for (const [actor, version, submission] of [['A', 2, 'A2'], ['B', 3, 'B2'], ['A', 4, 'A3'], ['B', 5, 'B3']]) {
          teams.reply(opened.id, actor, version, submission, payload([]));
        }
        assert.equal(teams.get(opened.id).state, 'escalated');
        assert(teams.get(opened.id).escalation.unresolved.includes('I001'));
        const task2 = tasks.create(taskInput({}));
        const opened2 = teams.open(task2.id, 'A', 'B', 'open', payload(rows));
        teams.reply(opened2.id, 'B', 1, 'B1', payload([], ['I001']));
        assert(!teams.get(opened2.id).deletions.I001.confirmed);
        const before = teams.get(opened2.id);
        assert.throws(() => teams.reply(opened2.id, 'A', 2, 'invalid', payload([]), ['I999']), /待删除/);
        assert.equal(teams.get(opened2.id).version, before.version);
        teams.reply(opened2.id, 'A', 2, 'A2', payload([], [], [], '我反对删除'));
        assert(!teams.get(opened2.id).deletions.I001.confirmed);
        teams.reply(opened2.id, 'B', 3, 'B2', payload([]));
        teams.reply(opened2.id, 'A', 4, 'A3', payload([]), ['I001']);
        assert(teams.get(opened2.id).deletions.I001.confirmed);
      });
    }
  } finally { store.close(); }
}
