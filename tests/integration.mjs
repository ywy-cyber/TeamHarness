import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {Store} from '../src/infrastructure/store.mjs';
import {Application} from '../src/application/api.mjs';
import {handle} from '../src/interfaces/http/server.mjs';
import {reply, callReply} from './accept.mjs';
import {checkedWire, schemaCall} from './provider.mjs';
import {taskInput, row, payload} from './coordination.mjs';

export async function integrationTests(stage, test, settings, directory, root) {
  const store = new Store(path.join(directory, 'integration.sqlite'));
  store.put('conversation-permission', 'full-access');
  try {
    if (stage === 'P4' || stage === 'all') {
      await test('P4 正式接口加载项目说明/经确认经验，未确认或越界说明拒绝', async () => {
        const app = new Application(store, settings);
        fs.writeFileSync(path.join(directory, 'PROJECT.md'), 'project fixture instruction');
        fs.writeFileSync(path.join(directory, 'MEMORY.md'), 'user confirmed fixture memory');
        await assert.rejects(app.dispatch('POST', '/api/sessions',
          {instructions: ['MEMORY.md']}), /用户确认/);
        const session = await app.dispatch('POST', '/api/sessions',
          {instructions: ['PROJECT.md', 'MEMORY.md'], confirmed_memory: true});
        assert(session.settings.system_prompt.includes('project fixture instruction'));
        assert(session.settings.system_prompt.includes('user confirmed fixture memory'));
        await assert.rejects(app.dispatch('POST', '/api/sessions',
          {instructions: ['../README.md']}), /只加载/);
        fs.writeFileSync(path.join(directory, 'PROJECT.md'), 'x'.repeat(10001));
        await assert.rejects(app.dispatch('POST', '/api/sessions',
          {instructions: ['PROJECT.md']}), /过长/);
      });
      await test('P4 另一Runtime不能把活执行改成已核对；重复取消不冒充停止', async () => {
        const app = new Application(store, settings);
        const other = new Application(store, settings);
        const session = app.runtime.session(settings);
        let started;
        const waiting = new Promise(resolve => { started = resolve; });
        let release;
        const running = app.runtime.prompt(session.id, 'wait', {transport: async () => {
          started();
          return new Promise(resolve => { release = () => resolve(reply()()); });
        }});
        await waiting;
        assert.throws(() => other.runtime.reconcile(session.id, '不能伪称已经停止'), /进程仍存活/);
        assert.throws(() => other.runtime.control(session.id, 'reconcile'), /带证据/);
        await assert.rejects(other.runtime.prompt(session.id, 'duplicate', {transport: reply()}), /运行中/);
        assert.equal(other.runtime.control(session.id, 'cancel').stopped, false);
        assert.equal(other.runtime.control(session.id, 'cancel').stopped, false);
        release();
        assert.equal((await running).status, 'cancelled');
      });
    }
    if (stage === 'P7' || stage === 'all') {
      await test('P7 进程内API增查改/优先级/执行/证据验收/删除，CLI读同一记录', async () => {
        const app = new Application(store, settings, {transport: reply('ui fixture output')});
        const created = await handle(app, {method: 'POST', path: '/api/tasks', body: taskInput({})});
        assert.equal(created.status, 200);
        const id = created.body.id;
        await handle(app, {method: 'PATCH', path: `/api/tasks/${id}`, body: {priority: 3}});
        const run = await handle(app, {method: 'POST', path: `/api/tasks/${id}/run`, body: {}});
        assert.equal(run.status, 200);
        assert.equal(run.body.task.status, 'review');
        assert.equal((await handle(app, {method: 'POST', path: `/api/tasks/${id}/accept`,
          body: {reviewer: 'B', evidence: '', passed: true}})).status, 400);
        await handle(app, {method: 'POST', path: `/api/tasks/${id}/accept`,
          body: {reviewer: 'B', evidence: '核对ui fixture output', passed: true}});
        const result = await app.dispatch('GET', `/api/tasks/${id}`);
        assert.equal(result.status, 'done');
        const configFile = path.join(directory, 'profiles.json');
        fs.writeFileSync(configFile, JSON.stringify({active: 'test', profiles: {test: settings, second: settings}}));
        const cli = JSON.parse(execFileSync(process.execPath, [path.join(root, 'src/interfaces/cli/main.mjs'), 'api',
          '--db', path.join(directory, 'integration.sqlite'), '--file', configFile, '--path', `/api/tasks/${id}`],
        {encoding: 'utf8', env: {...process.env, NODE_NO_WARNINGS: '1'}}));
        assert.equal(cli.status, 'done');
        const profile = JSON.parse(execFileSync(process.execPath, [path.join(root, 'src/interfaces/cli/main.mjs'), 'config',
          '--file', configFile, '--profile', 'second'], {encoding: 'utf8'}));
        assert.equal(profile.provider_id, 'fixture');
        await app.dispatch('DELETE', `/api/tasks/${id}`);
        await assert.rejects(app.dispatch('GET', `/api/tasks/${id}`), /不存在/);
      });
      await test('P7 取消/暂停受理与实际停止，恢复保存会话；错误不误完', async () => {
        let started;
        const waiting = new Promise(resolve => { started = resolve; });
        const app = new Application(store, {...settings, timeout_ms: 1000}, {transport: async (url, {signal}) => {
          started();
          return new Promise((resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), {once: true}));
        }});
        const task = app.tasks.create(taskInput({priority: 100}));
        const running = app.runTask(task.id, {});
        await waiting;
        const response = await app.dispatch('POST', `/api/tasks/${task.id}/control`, {action: 'pause'});
        assert.equal(response.status, 'pause_requested');
        await running;
        assert.equal(app.tasks.get(task.id).status, 'paused');
        const sessionId = app.tasks.get(task.id).sessionId;
        app.transport = reply('resumed');
        await app.dispatch('POST', `/api/tasks/${task.id}/control`, {action: 'resume'});
        const resumed = await app.runTask(task.id, {});
        assert.equal(resumed.task.sessionId, sessionId);
        assert.equal(resumed.task.status, 'review');
      });
    }
    if (stage === 'P8' || stage === 'all') {
      await test('P8 Team逐项独立验收→依赖执行→总验收；改负责人不能绕过自审', async () => {
        const app = new Application(store, settings, {transport: reply('verified fixture output')});
        const task = app.tasks.create(taskInput({priority: 5000, items: [
          {id: 'I001', independent: true}, {id: 'I002', independent: false, deps: ['I001']}]}));
        const rows = [row('I001', '第一项'), row('I002', '依赖第一项')];
        const opened = app.teams.open(task.id, 'A', 'B', 'open', payload(rows));
        app.teams.reply(opened.id, 'B', 1, 'agree', payload(rows, ['I001', 'I002']));
        await assert.rejects(app.runTask(task.id, {item_id: 'I002'}), /尚未独立验收/);
        await app.runTask(task.id, {item_id: 'I001'});
        await assert.rejects(app.dispatch('POST', `/api/tasks/${task.id}/items/I001/accept`,
          {reviewer: 'C', evidence: '', passed: true}), /证据/);
        app.tasks.update(task.id, {owner: 'B'});
        await assert.rejects(app.dispatch('POST', `/api/tasks/${task.id}/items/I001/accept`,
          {reviewer: 'A', evidence: '自审', passed: true}), /独立验收者/);
        let current = await app.dispatch('POST', `/api/tasks/${task.id}/items/I001/accept`,
          {reviewer: 'C', evidence: '独立核对会话实际文本为verified fixture output', passed: true});
        assert.equal(current.status, 'todo');
        await app.runTask(task.id, {item_id: 'I002'});
        current = await app.dispatch('POST', `/api/tasks/${task.id}/items/I002/accept`,
          {reviewer: 'A', evidence: '复核第二项实际会话及已验依赖', passed: true});
        assert.equal(current.status, 'review');
        assert.equal(current.evidence.length, 2);
        await assert.rejects(app.dispatch('POST', `/api/tasks/${task.id}/accept`,
          {reviewer: 'A', evidence: '参与者总自审', passed: true}), /独立验收者/);
        current = await app.dispatch('POST', `/api/tasks/${task.id}/accept`,
          {reviewer: 'USER', evidence: '对照两条实际文本和原任务标准逐项核对', passed: true});
        assert.equal(current.status, 'done');
      });
      await test('P8 共识变更使旧条目/依赖验收失效；显式返工保留历史而不自动重放', async () => {
        const app = new Application(store, settings, {transport: reply('old output')});
        const task = app.tasks.create(taskInput({priority: 5000, items: [
          {id: 'I001', independent: true}, {id: 'I002', independent: true},
          {id: 'I003', independent: true, deps: ['I001']}]}));
        const original = [row('I001', 'old'), row('I002', '争议'), row('I003', '依赖第一项')];
        const opened = app.teams.open(task.id, 'A', 'B', 'open', payload(original));
        app.teams.reply(opened.id, 'B', 1, 'B1', payload(original, ['I001', 'I002', 'I003'], ['I002']));
        await app.runTask(task.id, {item_id: 'I001'});
        await app.dispatch('POST', `/api/tasks/${task.id}/items/I001/accept`,
          {reviewer: 'B', evidence: '核对旧输出', passed: true});
        await app.runTask(task.id, {item_id: 'I003'});
        await app.dispatch('POST', `/api/tasks/${task.id}/items/I003/accept`,
          {reviewer: 'B', evidence: '核对旧依赖输出', passed: true});
        assert.equal(app.tasks.get(task.id).status, 'todo');
        const updated = [row('I001', 'new'), row('I002', '已补原文'), row('I003', '依赖第一项')];
        app.teams.reply(opened.id, 'A', 2, 'A2', payload(updated, ['I001', 'I002', 'I003']));
        app.teams.reply(opened.id, 'B', 3, 'B2', payload(updated, ['I001', 'I002', 'I003']));
        assert(!app.tasks.itemCurrent(app.tasks.get(task.id), 'I001'));
        assert(!app.tasks.itemCurrent(app.tasks.get(task.id), 'I003'));
        await assert.rejects(app.dispatch('POST', `/api/tasks/${task.id}/items/I003/accept`,
          {reviewer: 'B', evidence: '沿用旧依赖输出', passed: true}), /版本\/依赖已变/);
        await assert.rejects(app.dispatch('POST', `/api/tasks/${task.id}/items/I001/rework`,
          {reason: ''}), /原因/);
        await app.dispatch('POST', `/api/tasks/${task.id}/items/I001/rework`,
          {reason: '任务版本已修订，旧输出保留历史；重新检查当前版本'});
        assert.equal(app.tasks.get(task.id).itemHistory.length, 1);
        assert(app.tasks.get(task.id).itemResults.I003.stale);
        app.transport = reply('new output');
        await app.runTask(task.id, {item_id: 'I001'});
        await app.dispatch('POST', `/api/tasks/${task.id}/items/I001/accept`,
          {reviewer: 'B', evidence: '重新核对new output', passed: true});
        app.tasks.control(task.id, 'cancel');
      });
      await test('P8 正式API可绑定对等讨论角色/原生工具且权限不能放大', async () => {
        const app = new Application(store, {...settings, tools: ['team.open', 'team.reply', 'team.read']});
        const task = app.tasks.create(taskInput({}));
        let index = 0;
        app.transport = async (url, request) => {
          checkedWire(request);
          return index++ === 0 ? schemaCall(request, {
            submission_id: 'formal-open', payload: payload([row('I001', '独立核对原文')])}) : reply()();
        };
        const a = await app.dispatch('POST', `/api/tasks/${task.id}/discuss`,
          {actor: 'A', peer: 'B', prompt: 'A提交明细'});
        assert.equal(a.status, 'ended');
        const teamId = app.tasks.get(task.id).teamId;
        assert(teamId);
        index = 0;
        app.transport = async (url, request) => {
          checkedWire(request);
          return index++ === 0 ? schemaCall(request, {
            interaction_id: teamId, previous_version: 1, submission_id: 'formal-reply',
            payload: payload([row('I001', '独立核对原文')], ['I001'])}) : reply()();
        };
        const b = await app.dispatch('POST', `/api/tasks/${task.id}/discuss`,
          {actor: 'B', peer: 'A', prompt: 'B核对原始材料后答复'});
        assert.equal(b.status, 'ended');
        assert.equal(app.teams.get(teamId).state, 'agreed');
        await assert.rejects(app.dispatch('POST', `/api/tasks/${task.id}/discuss`,
          {actor: 'B', peer: 'A', prompt: 'widen', allowed_tools: ['write']}), /扩大工具/);
      });
      await test('P8 文字/文件/代码fixture实际输出核对，失败可返工且不误完', async () => {
        const app = new Application(store, {...settings, tools: ['write', 'read', 'edit']});
        const execute = async (prompt, steps) => {
          let index = 0;
          const session = await app.dispatch('POST', '/api/sessions', {});
          const result = await app.runtime.prompt(session.id, prompt, {transport: async () => {
            const step = steps[index++];
            return step ? callReply(step.name, step.args, `fixture-${index}`) : reply('交付待核验')();
          }});
          assert.equal(result.status, 'ended');
          assert.equal(result.review, '未独立互审');
          assert.equal(index, steps.length + 1);
          return result;
        };
        const sources = [
          {file: 'source-A.txt', text: '[A1] 甲组交付5份报告。\n[A2] 甲组发现1份缺少出处。\n',
            points: [{source: 'A1', quote: '甲组交付5份报告。'}, {source: 'A2', quote: '甲组发现1份缺少出处。'}]},
          {file: 'source-B.txt', text: '[B1] 乙组交付6份报告。\n[B2] 乙组发现2份缺少出处。\n',
            points: [{source: 'B1', quote: '乙组交付6份报告。'}, {source: 'B2', quote: '乙组发现2份缺少出处。'}]}
        ];
        for (const source of sources) {
          fs.writeFileSync(path.join(directory, source.file), source.text);
          await execute(`仅提取${source.file}全部要点，逐项保留标号和原文`, [
            {name: 'read', args: {path: source.file}},
            {name: 'write', args: {path: `${source.file}.points.json`, content: JSON.stringify(source.points)}}
          ]);
          assert.deepEqual(JSON.parse(fs.readFileSync(path.join(directory, `${source.file}.points.json`))), source.points);
        }
        const expected = {points: sources.flatMap(source => source.points), reports: 11, missing_sources: 3};
        await execute('汇总两个分项：保留全部出处；报告与缺出处分别求和，不遗漏不混同。', [
          ...sources.map(source => ({name: 'read', args: {path: `${source.file}.points.json`}})),
          {name: 'write', args: {path: 'summary.json', content: JSON.stringify(expected)}},
          {name: 'read', args: {path: 'summary.json'}}
        ]);
        const summary = JSON.parse(fs.readFileSync(path.join(directory, 'summary.json')));
        assert.deepEqual(summary, expected);
        for (const point of summary.points) assert(sources.some(source => source.text.includes(`[${point.source}] ${point.quote}`)));
        const fileBefore = '保留第一行。\n指定值=5\n保留第三行。\n';
        fs.writeFileSync(path.join(directory, 'replace-once.txt'), fileBefore);
        await execute('只把指定值=5改成指定值=4，重读核对，其余不变', [
          {name: 'read', args: {path: 'replace-once.txt'}},
          {name: 'edit', args: {path: 'replace-once.txt', old: '指定值=5', replacement: '指定值=4'}},
          {name: 'read', args: {path: 'replace-once.txt'}}
        ]);
        assert.equal(fs.readFileSync(path.join(directory, 'replace-once.txt'), 'utf8'),
          fileBefore.replace('指定值=5', '指定值=4'));
        const filename = path.join(directory, 'addition.mjs');
        const codeBefore = 'export const add = (left, right) => left - right;\nexport const label = "unchanged";\n';
        fs.writeFileSync(filename, codeBefore);
        const testCode = 'import assert from "node:assert/strict"; import {add,label} from "./addition.mjs"; ' +
          'assert.equal(add(2,2),4); assert.equal(add(-1,1),0); assert.equal(label,"unchanged"); console.log("3 assertions passed");';
        assert.throws(() => execFileSync(process.execPath, ['--input-type=module', '--eval', testCode],
          {cwd: directory, stdio: 'pipe'}), error => error.status === 1);
        await execute('只修复add的减法错误，保留其他代码，重读后由固定测试验收', [
          {name: 'read', args: {path: 'addition.mjs'}},
          {name: 'edit', args: {path: 'addition.mjs', old: 'left - right', replacement: 'left + right'}},
          {name: 'read', args: {path: 'addition.mjs'}}
        ]);
        assert.equal(fs.readFileSync(filename, 'utf8'), codeBefore.replace('left - right', 'left + right'));
        const output = execFileSync(process.execPath, ['--input-type=module', '--eval', testCode],
          {cwd: directory, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe']});
        assert.equal(output.trim(), '3 assertions passed');
        fs.writeFileSync(path.join(directory, 'fixture-evidence.json'), JSON.stringify({
          verification: '确定性注入传输，不是真实模型',
          sources, summary, file: {before: fileBefore, after: fs.readFileSync(path.join(directory, 'replace-once.txt'), 'utf8')},
          code: {before: codeBefore, after: fs.readFileSync(filename, 'utf8'),
            patch: '-left - right\n+left + right', before_exit: 1, after_exit: 0, output}
        }, null, 2));
        const failing = new Application(store, settings, {transport: async () => ({ok: false, status: 401})});
        const task = failing.tasks.create(taskInput({priority: 100}));
        await failing.runTask(task.id, {});
        assert.equal(failing.tasks.get(task.id).status, 'blocked');
        failing.tasks.control(task.id, 'rework');
        assert.equal(failing.tasks.get(task.id).status, 'todo');
      });
      await test('P8 两Agent原生工具经Pi调用，独立已同意项先交付，未决依赖不运行', async () => {
        const app = new Application(store, {...settings, tools: ['team.open', 'team.reply', 'team.read']});
        const task = app.tasks.create(taskInput({priority: 1000, items: [
          {id: 'I001', independent: true}, {id: 'I002', independent: true},
          {id: 'I003', independent: true, deps: ['I002']}]}));
        const rows = [row('I001', '独立文字任务'), row('I002', '原文错引'), row('I003', '依赖错引')];
        let index = 0;
        const a = app.runtime.session(app.settings);
        const aResult = await app.runtime.prompt(a.id, 'A独立提交', {extraTools: app.teams.tools(task.id, 'A', 'B'),
          transport: async (url, request) => {
            checkedWire(request);
            return index++ === 0 ? schemaCall(request, {submission_id: 'A1', payload: payload(rows)}) : reply()();
          }});
        assert.equal(aResult.status, 'ended');
        const id = app.tasks.get(task.id).teamId;
        assert(id);
        index = 0;
        const b = app.runtime.session(app.settings);
        await app.runtime.prompt(b.id, 'B根据原始材料核对，明确拦下错引', {extraTools: app.teams.tools(task.id, 'B', 'A'),
          transport: async (url, request) => {
            checkedWire(request);
            return index++ === 0 ? schemaCall(request, {interaction_id: id, previous_version: 1,
              submission_id: 'B1', payload: payload(rows, ['I001', 'I002', 'I003'], ['I002', 'I003'])}) : reply()();
          }});
        assert.deepEqual(app.teams.executable(id), ['I001']);
        await assert.rejects(app.runTask(task.id, {item_id: 'I003'}), /未决项/);
        app.transport = reply('独立文字任务完成');
        const partial = await app.runTask(task.id, {item_id: 'I001'});
        assert.equal(partial.task.itemResults.I001.status, 'ended');
        assert.equal(partial.task.status, 'todo');
        assert(!JSON.stringify(app.runtime.get(b.id).messages).includes('A独立提交'));
      });
      await test('P8 独立子任务可并行，依赖收敛后派发，同对象排他', async () => {
        const app = new Application(store, settings, {maxConcurrency: 2});
        const releases = [];
        app.transport = async () => new Promise(resolve => releases.push(() => resolve(reply()())));
        const a = app.tasks.create(taskInput({priority: 2000, resources: ['a']}));
        const b = app.tasks.create(taskInput({priority: 2000, resources: ['b']}));
        const c = app.tasks.create(taskInput({priority: 3000, deps: [a.id, b.id]}));
        const first = app.runTask(a.id, {});
        const second = app.runTask(b.id, {});
        while (releases.length < 2) await new Promise(resolve => setImmediate(resolve));
        assert.equal(app.runtime.active.size, 2);
        assert(!app.tasks.ready().some(task => task.id === c.id));
        releases.forEach(release => release());
        await Promise.all([first, second]);
        for (const task of [a, b]) app.tasks.accept(task.id, {reviewer: 'B', evidence: '实际输出fixture ok', passed: true});
        assert.equal(app.tasks.ready()[0].id, c.id);
      });
    }
  } finally { store.close(); }
}
