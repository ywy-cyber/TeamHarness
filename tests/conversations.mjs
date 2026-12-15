import assert from 'node:assert/strict';
import fs from 'node:fs';
import {createServer} from 'node:http';
import {atomicWriteFileSync} from '../src/infrastructure/atomic-file.mjs';
import {existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import {ConversationApplication} from '../src/application/conversations.mjs';
import {config, loadProfiles} from '../src/infrastructure/config.mjs';
import {ledgerTools} from '../src/application/ledger-tools.mjs';
import {Store} from '../src/infrastructure/store.mjs';
import {ContextHistory, contextProjection} from '../src/application/context-history.mjs';
import {callReply, reply} from './accept.mjs';
import {piCompaction} from '../src/infrastructure/pi.mjs';

const BASE = '/api/v2/conversations';

export async function conversationTests(stage, test, settings, directory, root) {
  if (!['all', 'conversations'].includes(stage)) return;
  await test('损坏父链及自指悬空未来压缩边界拒绝迁移，追加失败整批回滚', async () => {
    const store = new Store(path.join(directory, 'invalid-history-boundaries.sqlite'));
    const msg = (id, parentId) => ({type: 'message', id, parentId, timestamp: new Date(0).toISOString(),
      message: {role: 'user', timestamp: 0, content: [{type: 'text', text: id}]}});
    const checkpoint = firstKeptEntryId => ({type: 'compaction', id: 'c', parentId: 'b',
      firstKeptEntryId, timestamp: new Date(0).toISOString(), summary: 'summary', tokensBefore: 10});
    try {
      const cases = [
        [msg('a', null), msg('b', 'missing')],
        [msg('a', null), msg('b', 'b')],
        [msg('a', null), msg('b', null)],
        [msg('a', null), msg('b', 'a'), msg('d', 'a')],
        ...['c', 'missing', 'future'].map(boundary => [msg('a', null), msg('b', 'a'), checkpoint(boundary), msg('future', 'c')]),
      ];
      for (const [index, entries] of cases.entries()) {
        const id = `bad-${index}`;
        const legacy = {revision: 1, entries};
        store.put(`context-history:${id}`, legacy);
        const history = new ContextHistory(store, id);
        assert.throws(() => history.read(), {code: 'context'});
        for (const table of ['context_log_meta', 'context_log_entry']) {
          assert.equal(store.database.prepare(`SELECT count(*) AS n FROM ${table} WHERE history_key=?`).get(history.key).n, 0);
        }
        assert.deepEqual(store.get(history.key), legacy);
      }
      const history = new ContextHistory(store, 'append-rollback');
      history.append([msg('unused', null).message]);
      const before = history.read();
      assert.throws(() => history.log.append([msg('valid-prefix', before.entries.at(-1).id),
        msg('invalid-tail', 'absent')], before.revision), {code: 'context'});
      assert.deepEqual(history.read(), before);
    } finally { store.close(); }
  });
  const tools = ledgerTools(null, {actor: 'A'}).map(tool => tool.name);
  const fixture = (name, transport, configuration) => {
    const databasePath = path.join(directory, `${name}.sqlite`);
    const {profiles: overrideProfiles, ...rest} = configuration ?? {};
    const profiles = {...{record: settings,
      alpha: {...settings, model: 'alpha-fixture', tools, system_prompt: 'alpha system', timeout_ms: 2000},
      beta: {...settings, model: 'beta-fixture', tools, system_prompt: 'beta system', timeout_ms: 2000}},
      ...(overrideProfiles ?? {})};
    const store = new Store(databasePath);
    const app = new ConversationApplication(store, settings, {databasePath, profiles, defaultProfile: 'record',
      presets: {A: 'alpha', B: 'beta', C: 'record', ghost: 'alpha'}, ...rest, transport});
    // 新模型：会话成员只能来自 Agent 库，fixture 先把 A/B/C 建进库并加入默认会话。
    for (const [id, wanted] of Object.entries({A: 'alpha', B: 'beta', C: 'record'})) {
      if (!app.teamService.agentLibrary.has(id)) {
        const profile = Object.hasOwn(profiles, wanted) ? wanted : 'record';
        app.teamService.agentLibrary.append({id, profile, prompt: `${id} fixture prompt`});
      }
      if (!app.participants.includes(id)) app.ledger.addAgent(id);
    }
    if (store.get('conversation-permission') === undefined) app.teamService.conversationPermission({mode: 'full-access'});
    return {app, get: endpoint => app.dispatch('GET', endpoint),
      post: (endpoint, body) => app.dispatch('POST', endpoint, endpoint === BASE ? {permission_mode: 'full-access', ...body} : body),
      async close() {
        await app.waitForTeamWork();
        app.closeConversations();
        store.close();
      }};
  };

  await test('模型投影省略空失败尝试但保留审计和含工具调用的失败消息', async () => {
    const store = new Store(path.join(directory, 'empty-failed-attempt.sqlite'));
    try {
      const history = new ContextHistory(store, 'empty-failure');
      history.append([{role: 'user', content: [{type: 'text', text: '任务'}], timestamp: 0},
        {role: 'assistant', content: [], stopReason: 'error', timestamp: 1},
        {role: 'assistant', content: [{type: 'text', text: ''}], stopReason: 'aborted', timestamp: 2},
        {role: 'assistant', content: [{type: 'toolCall', id: 'executed', name: 'read', arguments: {path: 'fixture'}}], stopReason: 'error', timestamp: 3},
        {role: 'toolResult', toolCallId: 'executed', toolName: 'read', content: [{type: 'text', text: '已执行'}], timestamp: 4}]);
      const projected = await history.project();
      assert.equal(projected.length, 3);
      assert.equal(projected[1].content[0].id, 'executed');
      assert.equal(projected[2].toolCallId, 'executed');
      assert.equal(history.read().entries.length, 5);
    } finally { store.close(); }
  });

  await test('真实用量超阈值但文本小于保留量仍可安全压缩，旧usage不污染新投影', async () => {
    const store = new Store(path.join(directory, 'usage-retention-compaction.sqlite'));
    try {
      const history = new ContextHistory(store, 'usage-retention');
      const pi = await piCompaction();
      history.append([{role: 'user', timestamp: 0, content: [{type: 'text', text: '旧背景'.repeat(200)}]},
        {role: 'assistant', timestamp: 1, content: [{type: 'text', text: '已完成'}], stopReason: 'stop',
          usage: {input: 8100, output: 20, cacheRead: 0, cacheWrite: 0, totalTokens: 8120}},
        {role: 'user', timestamp: 2, content: [{type: 'text', text: '新一轮'}]}]);
      assert(pi.estimateContextTokens(await history.project()).tokens > 7904);
      const result = await history.compact(settings, {keepRecentTokens: 4000, transport: reply('## Goal\n旧背景已完成')});
      assert.equal(result.status, 'compacted');
      assert(pi.estimateContextTokens(await history.project()).tokens < 7904);
      assert.equal(history.read().entries[1].message.usage.totalTokens, 8120);
    } finally { store.close(); }
  });

  await test('缺失或未知权限失败关闭，拒绝聊天运行压缩且可修复或直接删除', async () => {
    let calls = 0;
    const handle = fixture('invalid-permission-closed', async () => { calls++; return reply('不应请求')(); });
    try {
      const record = await handle.post(BASE, {title: '无效权限', agents: ['A']});
      const service = handle.app.conversationApps.get(record.id).application.teamService;
      for (const mode of [undefined, 'preset', 1]) {
        if (mode === undefined) service.store.database.prepare('DELETE FROM records WHERE key=?').run('conversation-permission');
        else service.store.put('conversation-permission', mode);
        const before = await handle.get(`${BASE}/${record.id}/state`);
        assert.equal(before.permission.valid, false);
        assert.equal(before.can_run, false);
        for (const resource of ['chat', 'run']) {
          await assert.rejects(() => handle.post(`${BASE}/${record.id}/${resource}`, {text: '不得落盘', agent: 'A', prompt: '不得运行'}), {code: 'invalid_config'});
        }
        await assert.rejects(() => service.compactAgent('A'), {code: 'invalid_config'});
        const after = await handle.get(`${BASE}/${record.id}/state`);
        assert.deepEqual(after.messages, before.messages);
        assert.deepEqual(after.queued, []);
      }
      assert.equal(calls, 0);
      await handle.app.dispatch('PATCH', `${BASE}/${record.id}/permission`, {mode: 'read-only'});
      assert.equal(service.conversationPermission().valid, true);
      service.store.put('conversation-permission', 'invalid');
      assert.equal((await handle.app.dispatch('DELETE', `${BASE}/${record.id}`, {})).archived, true);
    } finally { await handle.close(); }
  });

  await test('清理空闲测试会话从目录移除且不能继续访问，默认会话拒绝清理', async () => {
    const handle = fixture('archive-test-conversation', reply('fixture'));
    try {
      const record = await handle.post(BASE, {title: '临时验收', agents: ['A']});
      await assert.rejects(() => handle.post(`${BASE}/default/archive`, {}), {code: 'permission'});
      const service = handle.app.conversationApps.get(record.id).application.teamService;
      const generation = service.generation.current();
      const claim = service.dispatches.enqueue(generation, 'A', {prompt: '未完成认领'});
      assert(service.dispatches.claim(claim, generation));
      service.dispatches.recover(pid => pid === process.pid);
      await assert.rejects(() => handle.post(`${BASE}/${record.id}/archive`, {}), {code: 'session_busy'});
      service.dispatches.finish(claim, 'finished');
      const renamed = await handle.app.dispatch('PATCH', `${BASE}/${record.id}`, {title: '改名验收'});
      assert.equal(renamed.title, '改名验收');
      const open = handle.app.openConversation;
      handle.app.openConversation = () => { throw new Error('会话初始化不可用'); };
      let result;
      try { result = await handle.app.dispatch('DELETE', `${BASE}/${record.id}`, {}); }
      finally { handle.app.openConversation = open; }
      assert.equal(result.archived, true);
      assert(!(await handle.get(BASE)).sessions.some(entry => entry.id === record.id));
      await assert.rejects(() => handle.get(`${BASE}/${record.id}/state`), {code: 'not_found'});
      assert(!handle.app.conversationApps.has(record.id));
      handle.app.recoverTeamDispatch();
      assert(!handle.app.conversationApps.has(record.id), '启动恢复不能重新打开归档会话');
    } finally { await handle.close(); }
  });

  await test('待核对派发裁决提交后立即恢复同成员后续队列', async () => {
    const handle = fixture('resolved-dispatch-resumes', callReply('stop_working', {action: 'stop', reason: '完成'}, 'resolve-stop'));
    try {
      const record = await handle.post(BASE, {title: '裁决后续跑', agents: ['A']});
      const service = handle.app.conversationApps.get(record.id).application.teamService;
      const generation = service.generation.current();
      const first = service.dispatches.enqueue(generation, 'A', {prompt: '待核对'});
      service.dispatches.claim(first, generation);
      service.dispatches.finish(first, 'needs_check');
      service.dispatches.enqueue(generation, 'A', {prompt: '裁决后执行'});
      await service.drain(generation);
      assert.equal(service.dispatches.pending(generation).length, 1);
      service.resolveDispatch(first, 'finished');
      await service.work;
      assert.equal(service.dispatches.pending(generation).length, 0);
      assert.equal(service.dispatches.needsCheck().length, 0);
    } finally { await handle.close(); }
  });

  await test('运行中修改成员提示词后旧模型响应不能执行工具，后续请求只用新配置', async () => {
    const started = Promise.withResolvers();
    const release = Promise.withResolvers();
    let calls = 0;
    const wires = [];
    const handle = fixture('prompt-change-inflight', async (url, request) => {
      wires.push(JSON.parse(request.body));
      if (++calls === 1) { started.resolve(); await release.promise; }
      return callReply('stop_working', {action: 'stop', reason: '配置变更测试'}, `prompt-stop-${calls}`);
    });
    try {
      const record = await handle.post(BASE, {title: '运行配置隔离', agents: ['A']});
      const service = handle.app.conversationApps.get(record.id).application.teamService;
      const pending = handle.post(`${BASE}/${record.id}/run`, {agent: 'A', prompt: '测试旧请求'});
      await started.promise;
      await service.agentConfiguration('A', {personal_prompt: 'NEW_MEMBER_PROMPT_ONLY'});
      release.resolve();
      const old = await pending;
      assert.notEqual(old.status, 'ended');
      const next = await handle.post(`${BASE}/${record.id}/run`, {agent: 'A', prompt: '测试新请求'});
      assert.equal(next.status, 'ended');
      assert(!JSON.stringify(wires[0].messages).includes('NEW_MEMBER_PROMPT_ONLY'));
      assert(JSON.stringify(wires.at(-1).messages).includes('NEW_MEMBER_PROMPT_ONLY'));
    } finally { release.resolve(); await handle.close(); }
  });

  await test('成员思考配置进入实际请求，统一格式不随型号封锁且可恢复默认', async () => {
    const wires = [];
    const handle = fixture('reasoning-member-request', async (url, request) => {
      wires.push(JSON.parse(request.body));
      return callReply('stop_working', {action: 'stop', reason: '验收完成'}, 'thinking-stop');
    }, {profiles: {alpha: {...settings, tools, base_url: 'https://api.deepseek.com/v1', model: 'deepseek-flash'}}});
    try {
      const record = await handle.post(BASE, {title: '思考请求', agents: ['A']});
      const service = handle.app.conversationApps.get(record.id).application.teamService;
      await service.agentConfiguration('A', {reasoning_effort: 'high', personal_prompt: '当前会话请求证据'});
      assert.equal((await handle.post(`${BASE}/${record.id}/run`, {agent: 'A', prompt: '停止'})).status, 'ended');
      assert.equal(wires[0].reasoning_effort, 'high');
      assert.deepEqual(wires[0].thinking, {type: 'enabled'});
      assert(wires[0].messages.some(message => message.content?.includes('当前会话请求证据')));
      const original = service.roleModelSettings.bind(service);
      service.roleModelSettings = (...args) => ({...original(...args), model: 'deepseek-unsupported'});
      assert.equal(service.agentRunStatus('A'), 'ready');
      assert.equal((await handle.post(`${BASE}/${record.id}/run`, {agent: 'A', prompt: '统一格式'})).status, 'ended');
      assert.equal(wires.at(-1).reasoning_effort, 'high');
      assert.deepEqual(wires.at(-1).thinking, {type: 'enabled'});
      service.store.put('agent-settings:A', {reasoning_effort: 'turbo'});
      assert.equal(service.agentRunStatus('A'), 'invalid_config');
      await assert.rejects(() => service.run('A'), {code: 'invalid_config'});
      await service.agentConfiguration('A', {reasoning_effort: null});
      assert.equal(service.agentRunStatus('A'), 'ready');
    } finally { await handle.close(); }
  });

  await test('供应商绑定默认思考强度，成员继承并可覆盖', async () => {
    const isolated = path.join(directory, 'provider-reasoning');
    mkdirSync(isolated);
    const profile = {...settings, base_url: 'https://api.deepseek.com/v1', model: 'deepseek-chat'};
    const configFile = path.join(isolated, 'deploy.json');
    writeFileSync(configFile, JSON.stringify({active: 'record', profiles: {record: profile, alpha: profile, beta: profile}}));
    const wires = [];
    const handle = fixture('provider-reasoning', async (url, request) => {
      wires.push(JSON.parse(request.body));
      return callReply('stop_working', {action: 'stop', reason: '思考默认验证'}, 'provider-thinking-stop');
    }, {configFile, profiles: {record: profile, alpha: profile, beta: profile}});
    try {
      const before = await handle.get('/api/v2/harness');
      const beforeAlpha = before.profiles.find(item => item.name === 'alpha');
      assert.equal(beforeAlpha.reasoning_effort, 'default');
      assert(!Object.hasOwn(beforeAlpha, 'tools'));
      const saved = await handle.app.dispatch('PATCH', '/api/v2/harness', {
        profiles: before.profiles.map(item => ({name: item.name, provider_id: item.provider_id, base_url: item.base_url,
          model: item.model, network: item.network, reasoning_effort: 'medium'})),
        expected_revision: before.revision});
      assert(saved.profiles.every(item => item.reasoning_effort === 'medium'));
      const persisted = JSON.parse(readFileSync(configFile, 'utf8'));
      assert.equal(persisted.profiles.alpha.reasoning_effort, 'medium');
      assert(!Object.hasOwn(persisted.profiles.alpha, 'tools'));
      const {id} = await handle.post(BASE, {title: '默认思考', agents: ['A']});
      const session = `${BASE}/${id}`;
      const cfg = await handle.get(`${session}/agents/A/settings`);
      assert.equal(cfg.model_reasoning_effort, 'medium');
      assert(cfg.reasoning_options.includes('medium') && cfg.reasoning_options.includes('off'));
      assert.equal((await handle.post(`${session}/run`, {agent: 'A', prompt: '继承默认'})).status, 'ended');
      assert.equal(wires.at(-1).reasoning_effort, 'medium');
      assert.deepEqual(wires.at(-1).thinking, {type: 'enabled'});
      await handle.app.dispatch('PATCH', `${session}/agents/A/settings`, {reasoning_effort: 'off'});
      assert.equal((await handle.post(`${session}/run`, {agent: 'A', prompt: '成员关闭'})).status, 'ended');
      assert.equal(wires.at(-1).reasoning_effort, undefined);
      assert.deepEqual(wires.at(-1).thinking, {type: 'disabled'});
    } finally { await handle.close(); }
  });

  await test('会话成员提示词覆盖实际角色消息且不改Agent库，null恢复继承', async () => {
    const handle = fixture('member-prompt-overrides', reply('fixture'));
    try {
      const record = await handle.post(BASE, {title: '提示词覆盖', agents: ['A']});
      const service = handle.app.conversationApps.get(record.id).application.teamService;
      const original = service.memberPrompt('A');
      const library = structuredClone(service.libraryVersion('A'));
      const saved = await service.agentConfiguration('A', {personal_prompt: '仅当前会话提示词'});
      assert.equal(saved.personal_prompt_inherited, false);
      await assert.rejects(() => service.agentConfiguration('A', {personal_prompt: '旧草稿覆盖', revision: saved.revision - 1}), {code: 'conflict'});
      assert.equal(service.memberPrompt('A'), '仅当前会话提示词');
      assert.equal(service.memberPrompt('A'), '仅当前会话提示词');
      assert(JSON.stringify(service.roleMessagesFor('A')).includes('仅当前会话提示词'));
      assert.deepEqual(service.libraryVersion('A'), library);
      assert.equal((await handle.get(`${BASE}/${record.id}/config`)).personal_prompt_text.A, '仅当前会话提示词');
      await assert.rejects(() => service.agentConfiguration('A', {personal_prompt: 1}), {code: 'config'});
      await assert.rejects(() => service.agentConfiguration('A', {personal_prompt: '长'.repeat(10001)}), {code: 'config'});
      await service.agentConfiguration('A', {personal_prompt: null});
      assert.equal(service.memberPrompt('A'), original);
    } finally { await handle.close(); }
  });

  await test('提示词配置投影来自Agent库，旧工作区文件绑定必须封锁运行', async () => {
    let requests = 0;
    const handle = fixture('invalid-workspace-binding', async () => { requests++; return reply('不应调用')(); });
    try {
      const record = await handle.post(BASE, {title: '提示词一致性', agents: ['A']});
      const service = handle.app.conversationApps.get(record.id).application.teamService;
      const config = await handle.get(`${BASE}/${record.id}/config`);
      assert.equal(config.source, 'agent_library');
      assert.equal(config.files[0].available, true);
      assert.equal(config.personal_prompt_text.A, service.libraryVersion('A').personal_prompt ?? service.libraryVersion('A').prompt);
      service.store.put('agent-role:A', {workspace_prompt: '.teamharness/workspace-prompts/A.md'});
      assert.equal(service.agentRunStatus('A'), 'invalid_config');
      assert.equal(service.canRunAgent('A'), false);
      const invalid = await handle.get(`${BASE}/${record.id}/config`);
      assert.equal(invalid.consistent, false);
      assert.equal(invalid.files[0].reason, 'invalid_config');
      assert.equal(invalid.personal_prompt_text.A, undefined);
      await assert.rejects(() => service.run('A'), {code: 'invalid_config'});
      assert.equal(requests, 0);
      service.agentRole('A', {workspace_prompt: null});
      assert.equal(service.agentRunStatus('A'), 'ready');
    } finally { await handle.close(); }
  });

  await test('WAL另一连接写入期间历史读取不抢写锁，过期版本追加拒绝', async () => {
    const filename = path.join(directory, 'history-concurrent-reader.sqlite');
    const left = new Store(filename);
    const right = new Store(filename);
    try {
      const history = new ContextHistory(left, 'concurrent');
      const peer = new ContextHistory(right, 'concurrent');
      history.append([{role: 'user', content: [{type: 'text', text: 'committed'}], timestamp: 0}]);
      const before = history.read();
      left.database.exec('PRAGMA busy_timeout=0');
      right.database.exec('BEGIN IMMEDIATE');
      try {
        peer.append([{role: 'user', content: [{type: 'text', text: 'uncommitted'}], timestamp: 1}]);
        assert.deepEqual(history.readActive(), before, '只读快照只能看到已提交记录');
      } finally { right.database.exec('ROLLBACK'); }
      assert.deepEqual(history.read(), before);
      peer.append([{role: 'user', content: [{type: 'text', text: 'peer committed'}], timestamp: 2}]);
      assert.throws(() => history.log.append([], before.revision), {code: 'conflict'});
      assert.equal(history.read().entries.length, 2);
    } finally { left.close(); right.close(); }
  });

  await test('连续压缩后的索引尾部投影保留工具配对，归档不丢失且摘要迭代一致', async () => {
    const store = new Store(path.join(directory, 'tail-tool-equivalence.sqlite'));
    try {
      const history = new ContextHistory(store, 'tool-tail');
      const pi = await piCompaction();
      const user = text => ({role: 'user', content: [{type: 'text', text}], timestamp: 0});
      const verify = async () => {
        const full = history.read().entries;
        const expected = pi.convertToLlm(pi.buildSessionProjection(full).messages);
        assert.deepEqual(await history.project(), expected);
        const calls = new Set();
        for (const message of expected) {
          if (message.role === 'assistant') for (const block of message.content) {
            if (block.type === 'toolCall') calls.add(block.id);
          }
          if (message.role === 'toolResult') assert(calls.has(message.toolCallId), '工具结果不可孤立');
        }
      };
      history.append([user('old '.repeat(2000)), user('recent turn '.repeat(100)),
        {role: 'assistant', api: settings.api, provider: settings.provider_id, model: settings.model,
          content: [{type: 'toolCall', id: 'kept-call', name: 'read', arguments: {path: 'fixture'}}],
          stopReason: 'toolUse', timestamp: 0, usage: {input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0}},
        {role: 'toolResult', toolCallId: 'kept-call', toolName: 'read',
          content: [{type: 'text', text: 'result '.repeat(100)}], isError: false, timestamp: 0}]);
      const originalIds = history.read().entries.map(entry => entry.id);
      assert.equal((await history.compact(settings, {keepRecentTokens: 30,
        transport: reply('## Goal\nfirst checkpoint')})).status, 'compacted');
      await verify();
      history.append([user('next history '.repeat(2000)), user('latest user turn '.repeat(100))]);
      let merged = false;
      assert.equal((await history.compact(settings, {keepRecentTokens: 30, transport: async (url, request) => {
        merged = request.body.includes('first checkpoint');
        return reply('## Goal\nsecond checkpoint')();
      }})).status, 'compacted');
      assert(merged, '重复压缩必须合并旧摘要');
      await verify();
      assert.deepEqual(history.read().entries.slice(0, originalIds.length).map(entry => entry.id), originalIds);
      assert(history.readActive().entries.length < history.read().entries.length);
      const revision = history.metadata().revision;
      assert.throws(() => history.log.append([], revision - 1), {code: 'conflict'});
      assert.equal(history.metadata().revision, revision);
    } finally { store.close(); }
  });

  await test('逐条历史迁移保持审计，最新检查点尾部与完整Pi投影一致，损坏迁移回滚', async () => {
    const filename = path.join(directory, 'context-row-migration.sqlite');
    let store = new Store(filename);
    try {
      const message = (id, parentId, text) => ({type: 'message', id, parentId,
        timestamp: new Date(0).toISOString(), message: {role: 'user', timestamp: 0,
          content: [{type: 'text', text}]}});
      const entries = [message('a', null, 'archived old'), message('b', 'a', 'first retained'),
        {type: 'compaction', id: 'c1', parentId: 'b', timestamp: new Date(0).toISOString(),
          summary: 'first checkpoint', firstKeptEntryId: 'b', tokensBefore: 100},
        message('d', 'c1', 'second retained'),
        {type: 'compaction', id: 'c2', parentId: 'd', timestamp: new Date(1).toISOString(),
          summary: 'second checkpoint', firstKeptEntryId: 'd', tokensBefore: 80},
        message('e', 'c2', 'latest')];
      const legacy = {revision: 7, entries};
      store.put('context-history:migration', legacy);
      const changesBeforePeek = store.database.prepare('SELECT total_changes() AS n').get().n;
      assert.deepEqual({...ContextHistory.peek(store, 'migration')}, {checkpoint_count: 2, checkpoint_at: new Date(1).toISOString()});
      assert.equal(store.database.prepare('SELECT total_changes() AS n').get().n, changesBeforePeek);
      assert.equal(store.database.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name='context_log_meta'").get().n, 0);
      let history = new ContextHistory(store, 'migration');
      const pi = await piCompaction();
      const expected = pi.convertToLlm(pi.buildSessionProjection(entries).messages);
      assert.deepEqual(history.read(), legacy);
      assert.deepEqual(await history.project(), expected);
      assert.deepEqual(history.readActive().entries.map(entry => entry.id), ['d', 'c2', 'e']);
      history.append([{role: 'user', content: [{type: 'text', text: 'new append'}], timestamp: 2}]);
      assert.deepEqual(store.get('context-history:migration'), legacy, '迁移备份不被重写');
      assert.equal(history.metadata().revision, 8);
      assert.equal(history.metadata().checkpoint_count, 2);
      store.close();
      store = new Store(filename);
      history = new ContextHistory(store, 'migration');
      assert.equal(history.read().entries.length, 7);
      assert.equal(history.readActive().entries.length, 4);
      assert(JSON.stringify(await history.project()).includes('new append'));
      store.put('context-history:invalid', {revision: 1, entries: [entries[0], entries[0]]});
      const invalid = new ContextHistory(store, 'invalid');
      assert.throws(() => invalid.read());
      assert.equal(store.database.prepare('SELECT count(*) AS n FROM context_log_entry WHERE history_key=?')
        .get('context-history:invalid').n, 0);
      assert.equal(store.database.prepare('SELECT count(*) AS n FROM context_log_meta WHERE history_key=?')
        .get('context-history:invalid').n, 0);
      assert.equal(store.get('context-history:invalid').entries.length, 2);
    } finally { store.close(); }
  });

  await test('真实本机HTTP挂起摘要在停止后断开连接，客户端释放压缩锁', async () => {
    const started = Promise.withResolvers();
    const disconnected = Promise.withResolvers();
    const server = createServer((request, response) => {
      request.resume();
      response.on('close', () => disconnected.resolve());
      started.resolve();
      // 不发送响应，必须由取消信号结束请求。
    });
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    const endpoint = `http://127.0.0.1:${server.address().port}/summary`;
    const handle = fixture('summary-real-http-cancel', async (url, request) =>
      fetch(endpoint, {method: 'POST', body: '{}', signal: request.signal}),
    {profiles: {alpha: {...settings, tools, timeout_ms: 10000, compaction: {
      enabled: false, contextWindow: 12000, reserveTokens: 4000, keepRecentTokens: 20}}}});
    let outcome;
    try {
      const record = await handle.post(BASE, {title: '真实HTTP取消', agents: ['A']});
      const service = handle.app.conversationApps.get(record.id).application.teamService;
      const history = new ContextHistory(service.store, 'agent:A');
      history.append(['earlier '.repeat(200), 'recent '.repeat(100)].map(text => ({
        role: 'user', content: [{type: 'text', text}], timestamp: 0})));
      const before = history.read();
      outcome = service.compactAgent('A').then(value => ({value}), error => ({error}));
      await started.promise;
      const at = Date.now();
      service.stop('真实HTTP取消验收');
      assert.equal((await outcome).error.code, 'control_stop');
      await disconnected.promise;
      assert.equal(service.compacting.size, 0);
      assert.deepEqual(history.read(), before);
      fs.writeFileSync(path.join(directory, 'summary-http-cancel.json'), JSON.stringify({
        connectionClosed: true, taskEnded: true, lockReleased: true, historyUnchanged: true,
        elapsedMs: Date.now() - at,
      }, null, 2), 'utf8');
    } finally {
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
      if (outcome) await outcome;
      await handle.close();
    }
  });

  await test('遵循取消信号的摘要请求立即结束并释放锁，随后可重新压缩', async () => {
    const started = Promise.withResolvers();
    const aborted = Promise.withResolvers();
    let requests = 0;
    const handle = fixture('summary-abort-completes', async (url, request) => {
      if (++requests > 1) return reply('fresh checkpoint after cancellation')();
      started.resolve();
      return new Promise((resolve, reject) => {
        const cancel = () => { aborted.resolve(); reject(request.signal.reason); };
        if (request.signal.aborted) cancel();
        else request.signal.addEventListener('abort', cancel, {once: true});
      });
    }, {profiles: {alpha: {...settings, tools, compaction: {
      enabled: false, contextWindow: 12000, reserveTokens: 4000, keepRecentTokens: 20}}}});
    try {
      const record = await handle.post(BASE, {title: '摘要及时取消', agents: ['A']});
      const service = handle.app.conversationApps.get(record.id).application.teamService;
      const history = new ContextHistory(service.store, 'agent:A');
      history.append(['earlier '.repeat(200), 'recent '.repeat(100)].map(text => ({
        role: 'user', content: [{type: 'text', text}], timestamp: 0})));
      const first = service.compactAgent('A').then(value => ({value}), error => ({error}));
      await started.promise;
      service.stop('停止手动摘要');
      await aborted.promise;
      assert.equal((await first).error.code, 'control_stop');
      assert.equal(service.compacting.size, 0);
      assert.equal(history.read().entries.filter(entry => entry.type === 'compaction').length, 0);
      const next = await service.compactAgent('A');
      assert.equal(next.status, 'compacted');
      assert.equal(service.compacting.size, 0);
      assert.equal(history.read().entries.filter(entry => entry.type === 'compaction').length, 1);
    } finally { await handle.close(); }
  });

  await test('手动摘要在途停止或屏蔽后迟到结果不得落盘，压缩锁最终释放', async () => {
    const cancellationObservations = [];
    for (const mode of ['stop', 'block', 'remove', 'mention', 'block-restore']) {
      const started = Promise.withResolvers();
      const release = Promise.withResolvers();
      let providerSignal;
      const handle = fixture(`manual-summary-${mode}`, async (url, request) => {
        providerSignal = request.signal;
        started.resolve();
        await release.promise;
        return reply('late summary must not commit')();
      }, {profiles: {alpha: {...settings, tools, compaction: {
        enabled: false, contextWindow: 12000, reserveTokens: 4000, keepRecentTokens: 20}}}});
      let outcome;
      try {
        const record = await handle.post(BASE, {title: '手动压缩取消边界', agents: ['A', 'B']});
        const service = handle.app.conversationApps.get(record.id).application.teamService;
        const history = new ContextHistory(service.store, 'agent:A');
        history.append(['old context '.repeat(200), 'recent context '.repeat(100)].map(text => ({
          role: 'user', content: [{type: 'text', text}], timestamp: 0})));
        const before = history.read();
        outcome = service.compactAgent('A').then(value => ({value}), error => ({error}));
        await started.promise;
        if (mode === 'stop') service.stop('摘要期间用户停止');
        else if (mode === 'block' || mode === 'block-restore') {
          service.agentReception('A', {blocked: true});
          if (mode === 'block-restore') service.agentReception('A', {blocked: false});
        }
        else if (mode === 'remove') await service.chat('/remove_agent @A', {run: false});
        else await service.chat('@A 中断手动摘要', {run: false});
        assert.equal(providerSignal.aborted, true, `${mode} 必须传播至供应商请求`);
        cancellationObservations.push({mode, providerRequestAborted: providerSignal.aborted,
          compactingBeforeResponse: service.compacting.size});
        fs.writeFileSync(path.join(directory, 'manual-summary-cancellation-observations.json'),
          JSON.stringify(cancellationObservations, null, 2), 'utf8');
        release.resolve();
        const result = await outcome;
        assert(result.error, mode);
        assert.equal(result.error.code, mode.startsWith('block') ? 'agent_blocked' : 'control_stop');
        assert.deepEqual(history.read(), before);
        assert.equal(service.compacting.size, 0);
      } finally {
        release.resolve();
        if (outcome) await outcome;
        await handle.close();
      }
    }
  });

  await test('工具已执行后提前length触发真实Pi压缩并恢复，不重放事项创建', async () => {
    let calls = 0;
    let summaries = 0;
    const wires = [];
    const handle = fixture('recover-after-tool', async (url, request) => {
      const wire = JSON.parse(request.body);
      if (!wire.tools?.length) { summaries++; return reply('## Goal\n保留已创建事项，不重复执行。recovery checkpoint')(); }
      wires.push(wire);
      if (++calls === 1) return callReply('team_event', {action: 'create', kind: 'item', title: '恢复不得重建事项'}, 'recovery-created');
      if (calls === 2) return {ok: true, json: async () => ({
        choices: [{finish_reason: 'length', message: {content: 'discard recovery partial'}}],
        usage: {prompt_tokens: 500, completion_tokens: 2}})};
      assert(JSON.stringify(wire.messages).includes('recovery checkpoint'));
      assert(!JSON.stringify(wire.messages).includes('discard recovery partial'));
      return callReply('stop_working', {action: 'stop', reason: '不重复执行'}, 'recovery-stop');
    }, {profiles: {alpha: {...settings, tools, max_output: 100, compaction: {
      enabled: true, contextWindow: 12000, reserveTokens: 4000, keepRecentTokens: 100}}}});
    try {
      const record = await handle.post(BASE, {title: '真实压缩恢复', agents: ['A']});
      const service = handle.app.conversationApps.get(record.id).application.teamService;
      const history = new ContextHistory(service.store, 'agent:A');
      history.append([{role: 'user', content: [{type: 'text', text: 'old safe context '.repeat(200)}], timestamp: 0}]);
      const result = await handle.post(`${BASE}/${record.id}/run`, {agent: 'A', prompt: '创建一次测试事项。'+ '继续当前回合，不重做旧操作。'.repeat(50)});
      assert.equal(result.status, 'ended');
      assert.equal(summaries, 1);
      assert.equal(calls, 3);
      assert.equal(service.ledger.listEvents().filter(event => event.title === '恢复不得重建事项').length, 1);
      assert.equal(history.read().entries.filter(entry => entry.type === 'compaction').length, 1);
    } finally { await handle.close(); }
  });

  await test('实际工具执行后硬停止，替代运行读取执行结果和中断通知且不重复副作用', async () => {
    const waiting = Promise.withResolvers();
    const release = Promise.withResolvers();
    let turn = 0;
    const wires = [];
    const handle = fixture('cancel-completed-history', async (url, request) => {
      const wire = JSON.parse(request.body);
      wires.push(wire);
      if (++turn === 1) return callReply('team_event', {action: 'create', kind: 'item', title: '取消前已提交事项'}, 'pre-cancel-created');
      if (turn === 2) {
        waiting.resolve();
        await release.promise;
        return reply('旧运行迟到正文')();
      }
      return callReply('stop_working', {action: 'stop', reason: '已读回执，不重复操作'}, 'replacement-stop');
    });
    try {
      const record = await handle.post(BASE, {title: '实际取消链路', agents: ['A']});
      const prefix = `${BASE}/${record.id}`;
      const original = handle.post(`${prefix}/run`, {agent: 'A', prompt: '创建测试事项后等待'});
      await waiting.promise;
      await handle.post(`${prefix}/stop`, {});
      release.resolve();
      assert.equal((await original).status, 'interrupted');
      const result = await handle.post(`${prefix}/run`, {agent: 'A', prompt: '读取中断证据，不重复已完成操作'});
      assert.equal(result.status, 'ended');
      const sent = JSON.stringify(wires.at(-1).messages);
      assert(sent.includes('pre-cancel-created'));
      assert(sent.includes('Harness 执行中断通知'));
      assert(!sent.includes('旧运行迟到正文'));
      const service = handle.app.conversationApps.get(record.id).application.teamService;
      assert.equal(service.ledger.listEvents().filter(event => event.title === '取消前已提交事项').length, 1);
    } finally { release.resolve(); await handle.close(); }
  });

  await test('硬取消保留完成工具回执并明确未知调用，重复停止不重复追加', async () => {
    const handle = fixture('interrupted-context-receipt');
    try {
      const record = await handle.post(BASE, {title: '中断回执', agents: ['A']});
      const service = handle.app.conversationApps.get(record.id).application.teamService;
      const session = service.runtime.session(settings);
      Object.assign(session, {teamRun: true, actor: 'A', status: 'running', pendingTools: ['unknown-call'],
        messages: [{role: 'toolResult', toolCallId: 'completed-call', toolName: 'write',
          content: [{type: 'text', text: '已写入副作用证据'}], isError: false, timestamp: 0}]});
      service.store.put(`session:${session.id}`, session);
      service.runtime.hardStopActor('A', '取消验收');
      const history = new ContextHistory(service.store, 'agent:A');
      const before = history.read();
      const projected = JSON.stringify(await history.project());
      assert(projected.includes('completed-call'));
      assert(projected.includes('已写入副作用证据'));
      assert(projected.includes('unknown-call'));
      assert(projected.includes('结果未知'));
      service.runtime.hardStopActor('A', '再次取消');
      assert.deepEqual(history.read(), before);
    } finally { await handle.close(); }
  });

  await test('工具失败收尾保留已执行结果，下一轮不遗忘已创建事项', async () => {
    let turn = 0;
    const wires = [];
    const handle = fixture('failed-tail-history', async (url, request) => {
      wires.push(JSON.parse(request.body));
      turn++;
      if (turn === 1) return callReply('team_event', {action: 'create', kind: 'item', title: '已完成副作用标记'}, 'created-before-error');
      if (turn === 2) return callReply('team_event', {action: 'update', event_id: 'E-does-not-exist', patch: {title: '不得更新'}}, 'failed-after-create');
      if (turn === 3) return reply('未修复的错误不得当作成功')();
      return callReply('stop_working', {action: 'stop', reason: '不重做已完成操作'}, 'next-run-stop');
    });
    try {
      const record = await handle.post(BASE, {title: '错误尾部保存', agents: ['A']});
      const prefix = `${BASE}/${record.id}`;
      const first = await handle.post(`${prefix}/run`, {agent: 'A', prompt: '先创建测试事项，再读取不存在的事项'});
      assert.equal(first.status, 'error');
      const service = handle.app.conversationApps.get(record.id).application.teamService;
      const history = await new ContextHistory(service.store, 'agent:A').project();
      assert(history.some(message => message.role === 'toolResult' && message.toolCallId === 'failed-after-create'));
      const next = await handle.post(`${prefix}/run`, {agent: 'A', prompt: '继续，不重做已完成操作'});
      assert.equal(next.status, 'ended');
      assert(wires.at(-1).messages.some(message => message.role === 'tool' && message.tool_call_id === 'created-before-error'));
      assert(wires.at(-1).messages.some(message => message.role === 'tool' && message.tool_call_id === 'failed-after-create'));
      assert.equal(service.ledger.listEvents().filter(event => event.title === '已完成副作用标记').length, 1);
    } finally { await handle.close(); }
  });

  await test('摘要期间模型配置变化不提交检查点，也不覆盖原上下文', async () => {
    let service;
    const handle = fixture('compact-model-race', async () => {
      const previous = service.roleModelSettings.bind(service);
      service.roleModelSettings = (...args) => ({...previous(...args), model: 'changed-during-summary'});
      return reply('must not commit outdated summary')();
    });
    try {
      const record = await handle.post(BASE, {title: '压缩配置竞态', agents: ['A']});
      service = handle.app.conversationApps.get(record.id).application.teamService;
      const base = service.baseAgentSettings.bind(service);
      service.baseAgentSettings = agent => ({...base(agent), compaction: {
        enabled: false, contextWindow: 2000, reserveTokens: 200, keepRecentTokens: 20}});
      const history = new ContextHistory(service.store, 'agent:A');
      history.append(['old '.repeat(500), 'recent '.repeat(100)].map(text => ({
        role: 'user', content: [{type: 'text', text}], timestamp: 0})));
      const before = history.read();
      await assert.rejects(service.compactAgent('A'), {code: 'conflict'});
      assert.deepEqual(history.read(), before);
      assert.equal(service.compacting.size, 0);
    } finally { await handle.close(); }
  });

  await test('手动指令/API压缩共享检查点，下一次运行使用摘要并保留工具配对', async () => {
    const wires = [];
    const profile = {...settings, compaction: {enabled: false, contextWindow: 2000,
      reserveTokens: 200, keepRecentTokens: 30}};
    const handle = fixture('manual-compaction-command', async (url, request) => {
      const wire = JSON.parse(request.body);
      wires.push(wire);
      if (!wire.tools?.length) return reply('## Goal\nmanual checkpoint marker')();
      return callReply('stop_working', {action: 'stop', reason: 'fixture finished'}, `stop-${wires.length}`);
    }, {profiles: {alpha: profile}});
    try {
      const record = await handle.post(BASE, {title: '手动压缩', agents: ['A']});
      const prefix = `${BASE}/${record.id}`;
      await handle.post(`${prefix}/run`, {agent: 'A', prompt: 'old unique raw text '.repeat(200)});
      await handle.post(`${prefix}/run`, {agent: 'A', prompt: 'recent material '.repeat(40)});
      const result = await handle.post(`${prefix}/chat`, {text: '/compact @A 保留当前目标', run: false});
      assert.equal(result.kind, 'compact');
      // /compact 不再立即压缩：作为非主要消息入队，随下一条真实消息附带。
      assert.equal(result.status, 'deferred');
      assert.equal(result.deferred, true);
      assert.equal(result.queued, 1);
      // 指令只是入队；显式 API 压缩仍然立即执行。
      const direct = await handle.post(`${prefix}/agents/A/compact`, {});
      assert.equal(direct.status, 'compacted');
      await handle.post(`${prefix}/run`, {agent: 'A', prompt: 'after manual compact'});
      const sent = wires.at(-1).messages;
      assert(JSON.stringify(sent).includes('非主要消息'), '非主要消息应随本次运行送达');
      assert(JSON.stringify(sent).includes('manual checkpoint marker'));
      assert.equal(JSON.stringify(sent).includes('old unique raw text'), false);
      const toolIds = new Set();
      for (const message of sent) {
        for (const call of message.tool_calls ?? []) toolIds.add(call.id);
        if (message.role === 'tool') assert(toolIds.has(message.tool_call_id));
      }
      await assert.rejects(handle.post(`${prefix}/chat`, {text: '/compact', run: false}), {code: 'command'});
      await assert.rejects(handle.post(`${prefix}/agents/A/compact`, {bad: true}), {code: 'config'});
    } finally { await handle.close(); }
  });

  await test('自动压缩按 Pi 阈值提交检查点，固定前缀保留，后续只追加新消息', async () => {
    const store = new Store(path.join(directory, 'automatic-compaction.sqlite'));
    try {
      const history = new ContextHistory(store, 'auto');
      const settingsWithCompaction = config({...settings, compaction: {
        contextWindow: 2000, reserveTokens: 200, keepRecentTokens: 100}});
      let summaries = 0;
      const project = contextProjection(history, {settings: settingsWithCompaction, transport: async () => {
        summaries++;
        return reply('## Goal\n自动压缩检查点')();
      }});
      const fixed = {role: 'system', content: 'fixed harness instructions'};
      const user = text => ({role: 'user', content: [{type: 'text', text}], timestamp: 0});
      const messages = [fixed, user('old history '.repeat(1000)), user('recent question '.repeat(100))];
      const first = await project({messages});
      assert.equal(summaries, 1);
      assert.deepEqual(first.messages[0], fixed);
      assert(JSON.stringify(first.messages).includes('自动压缩检查点'));
      assert.equal(JSON.stringify(first.messages).includes('old history'), false);
      assert.equal(history.read().entries.filter(entry => entry.type === 'compaction').length, 1);
      const second = await project({messages: [...messages, user('next question')]});
      assert.equal(summaries, 1);
      assert.deepEqual(second.messages.slice(0, first.messages.length), first.messages);
      assert(JSON.stringify(second.messages.at(-1)).includes('next question'));
      assert.throws(() => config({...settings, compaction: {contextWindow: 100}}), {code: 'config'});
    } finally { store.close(); }
  });

  await test('Pi 压缩检查点重开恢复，原始历史保留，失败及并发变更不提交摘要', async () => {
    const databasePath = path.join(directory, 'context-checkpoint.sqlite');
    let store = new Store(databasePath);
    const user = text => ({role: 'user', content: [{type: 'text', text}], timestamp: 0});
    try {
      let history = new ContextHistory(store, 'A');
      history.append([user('early history '.repeat(300)), user('recent request'),
        {role: 'assistant', content: [{type: 'text', text: 'recent response'}], timestamp: 0,
          stopReason: 'stop', usage: {input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0}}]);
      const original = JSON.stringify(history.read().entries);
      await assert.rejects(history.compact(settings, {keepRecentTokens: 5,
        transport: async () => { throw new Error('injected summary failure'); }}));
      assert.equal(JSON.stringify(history.read().entries), original);
      const cancellation = new AbortController();
      await assert.rejects(history.compact(settings, {keepRecentTokens: 5, signal: cancellation.signal,
        transport: async () => {
          cancellation.abort(new Error('fixture user cancellation'));
          return reply('must not commit late summary')();
        }}));
      assert.equal(JSON.stringify(history.read().entries), original);
      const result = await history.compact(settings, {keepRecentTokens: 5,
        transport: reply('## Goal\ncheckpoint fixture'),
        snapshot: () => user('checkpoint peer-state fixture')});
      assert.equal(result.status, 'compacted');
      assert.equal(JSON.stringify(history.read().entries.slice(0, 3)), original);
      const projection = await history.project();
      assert(JSON.stringify(projection).includes('checkpoint fixture'));
      assert(JSON.stringify(projection).includes('checkpoint peer-state fixture'));
      assert.equal(JSON.stringify(projection).includes('early history'), false);
      store.close();
      store = new Store(databasePath);
      history = new ContextHistory(store, 'A');
      assert.deepEqual(await history.project(), projection);
      assert.equal((await history.compact(settings)).status, 'not_needed');
      history.append([user('additional history '.repeat(300)), user('latest question')]);
      const checkpoints = history.read().entries.filter(entry => entry.type === 'compaction').length;
      await assert.rejects(history.compact(settings, {keepRecentTokens: 5, transport: async () => {
        history.append([user('arrived during summary')]);
        return reply('outdated checkpoint')();
      }}), {code: 'conflict'});
      assert.equal(history.read().entries.filter(entry => entry.type === 'compaction').length, checkpoints);
      assert(JSON.stringify(await history.project()).includes('arrived during summary'));
    } finally { store.close(); }
  });

  await test('实际 provider 请求保留消息前缀，队友变化仅追加而不重渲染初始快照', async () => {
    const wires = [];
    let service;
    const handle = fixture('provider-state-prefix', async (url, request) => {
      const wire = JSON.parse(request.body);
      wires.push(wire);
      if (wires.length === 1) {
        service.agentReception('B', {blocked: true});
        return callReply('team_task', {action: 'list'}, 'prefix-read');
      }
      return callReply('stop_working', {action: 'stop', reason: '前缀验证完成'}, 'prefix-stop');
    });
    try {
      const record = await handle.post(BASE, {title: '模型前缀验证', agents: ['A', 'B']});
      service = handle.app.conversationApps.get(record.id).application.teamService;
      await service.run('A', {prompt: '仅做只读前缀验证'});
      assert.equal(wires.length, 2);
      const first = wires[0].messages;
      const second = wires[1].messages;
      assert.deepEqual(second.slice(0, first.length), first);
      assert(first.some(message => message.content?.includes('Harness 队友状态快照')));
      assert.equal(second.filter(message => message.content?.includes('Harness 队友状态快照')).length, 1);
      assert(second.slice(first.length).some(message => message.role === 'user' &&
        message.content?.includes('B 已暂停活动')));
      assert.equal(first.some(message => message.content?.includes('B 已暂停活动')), false);
    } finally { await handle.close(); }
  });

  await test('队友快照固定，状态变化追加 user 通知且不改写既有上下文', async () => {
    const handle = fixture('team-state-append');
    try {
      const record = await handle.post(BASE, {title: '追加通知', agents: ['A', 'B']});
      const service = handle.app.conversationApps.get(record.id).application.teamService;
      const snapshot = service.teammateSnapshot('A');
      const original = JSON.stringify(snapshot);
      const first = service.ledger.preload('A');
      const rendered = JSON.stringify(first.messages);
      service.ledger.putAgentState('B', {state: 'running'});
      const next = service.ledger.preload('A', {chatCursor: first.chatCursor,
        inboxCursor: first.inboxCursor, broadcastCursor: first.broadcastCursor});
      assert(next.messages.some(message => message.role === 'user' &&
        JSON.stringify(message.content).includes('B') && JSON.stringify(message.content).includes('running')));
      assert.equal(JSON.stringify(snapshot), original);
      assert.equal(JSON.stringify(first.messages), rendered);
      service.agentReception('B', {blocked: true});
      const blocked = service.ledger.preload('A', {chatCursor: next.chatCursor});
      assert(blocked.messages.some(message => JSON.stringify(message.content).includes('已暂停活动')));
      assert(JSON.stringify(service.teammateSnapshot('A')).includes('blocked'));
    } finally { await handle.close(); }
  });

  await test('运行中屏蔽废止旧派发，迟到模型响应不能写入，快速恢复也不能复活旧运行', async () => {
    const started = Promise.withResolvers();
    const release = Promise.withResolvers();
    const handle = fixture('block-inflight', async () => {
      started.resolve();
      await release.promise;
      return callReply('broadcast_to_team', {audience: 'user', text: '旧运行不得发言'}, 'late-after-block');
    });
    try {
      const record = await handle.post(BASE, {title: '屏蔽竞态', agents: ['A']});
      const prefix = `${BASE}/${record.id}`;
      await handle.post(`${prefix}/chat`, {text: '只做屏蔽竞态测试'});
      await started.promise;
      const service = handle.app.conversationApps.get(record.id).application.teamService;
      await handle.app.dispatch('PATCH', `${prefix}/agents/A/reception`, {blocked: true});
      assert.deepEqual(service.state().running, []);
      await handle.app.dispatch('PATCH', `${prefix}/agents/A/reception`, {blocked: false});
      release.resolve();
      await service.work;
      assert.equal(service.ledger.listMessages().some(message => message.body === '旧运行不得发言'), false);
      assert.equal(service.ledger.agentState('A').state, 'idle');
    } finally {
      release.resolve();
      await handle.close();
    }
  });

  await test('会话屏蔽持久化、拒绝点对点且恢复不补投，其他会话不受影响', async () => {
    const handle = fixture('agent-reception');
    try {
      const record = await handle.post(BASE, {title: '屏蔽隔离', agents: ['A', 'B']});
      const prefix = `${BASE}/${record.id}`;
      const service = handle.app.conversationApps.get(record.id).application.teamService;
      const patch = blocked => handle.app.dispatch('PATCH', `${prefix}/agents/B/reception`, {blocked});
      await patch(true);
      assert.equal(service.ledger.isAgentBlocked('B'), true);
      assert.equal(handle.app.teamService.ledger.isAgentBlocked('B'), false);
      assert.throws(() => service.ledger.appendMessage({kind: 'direct', source: 'A', targets: ['B'], text: '不得投递'}), {code: 'agent_blocked'});
      await handle.post(`${prefix}/chat`, {text: '屏蔽期间消息', run: false});
      assert.deepEqual(service.ledger.preload('B').messages, []);
      const addressed = await handle.post(`${prefix}/chat`, {text: '@B 不可唤醒', run: false});
      assert.equal(addressed.message.targets.includes('B'), false);
      service.persistDispatch(['B'], {inboxSeq: 999}, service.generation.current());
      assert.equal(service.dispatches.pending(service.generation.current()).some(row => row.agent === 'B'), false);
      const tools = ledgerTools(service.ledger, {actor: 'A', participants: ['A', 'B']});
      const direct = await tools.find(tool => tool.name === 'send_message_to_team_member').execute('blocked-send',
        {action: 'send', targets: ['B'], text: '不应该投递'});
      assert.equal(direct.details.code, 'agent_blocked');
      assert.equal(direct.details.recoverable, true);
      const event = service.ledger.createEvent({title: '核查拦截', createdBy: 'A', assignee: ['A']});
      const review = await tools.find(tool => tool.name === 'satisfy_item').execute('blocked-review',
        {action: 'request', event_id: event.id, reviewer: 'B', evidence: '测试证据'});
      assert.equal(review.details.code, 'agent_blocked');
      await assert.rejects(service.run('B'), {code: 'agent_blocked'});
      const entry = handle.app.conversationApps.get(record.id);
      entry.store.close();
      handle.app.conversationApps.delete(record.id);
      const reopened = handle.app.openConversation(record).teamService;
      assert.equal(reopened.ledger.isAgentBlocked('B'), true);
      await patch(false);
      const state = reopened.ledger.agentState('B');
      const pending = reopened.ledger.preload('B', {chatCursor: state.chat_cursor,
        inboxCursor: state.inbox_cursor, broadcastCursor: reopened.store.get('team-broadcast-seen:B')});
      assert.equal(JSON.stringify(pending.messages).includes('屏蔽期间消息'), false);
      await handle.post(`${prefix}/chat`, {text: '恢复后新消息', run: false});
      assert.equal(JSON.stringify(reopened.ledger.preload('B', {chatCursor: state.chat_cursor})).includes('恢复后新消息'), true);
    } finally { await handle.close(); }
  });

  await test('创建会话部分失败回滚目录并关闭新实例，已有会话保持可用', async () => {
    const handle = fixture('conversation-create-failure');
    try {
      const existing = await handle.post(BASE, {title: '保留会话', agents: ['A']});
      const parent = handle.app;
      const originalPut = parent.store.put;
      const originalOpen = parent.openConversation;
      for (const failure of ['catalog', 'instance']) {
        let captured;
        let failedId;
        try {
          parent.store.put = function(key, value) {
            const result = originalPut.call(this, key, value);
            if (failure === 'catalog' && key.startsWith('conversation:')) {
              failedId = value.id;
              throw new Error('injected catalog failure');
            }
            return result;
          };
          parent.openConversation = function(record) {
            const result = originalOpen.call(this, record);
            if (failure === 'instance') {
              failedId = record.id;
              captured = this.conversationApps.get(record.id).store;
              throw new Error('injected instance failure');
            }
            return result;
          };
          await assert.rejects(handle.post(BASE, {title: '不得残留', agents: ['A']}), /injected/);
          assert.equal(parent.store.get(`conversation:${failedId}`), undefined);
          assert.equal(parent.conversationApps.size, 1);
          if (captured) assert.equal(captured.database.isOpen, false);
        } finally {
          parent.store.put = originalPut;
          parent.openConversation = originalOpen;
        }
        assert.deepEqual((await handle.get(`${BASE}/${existing.id}/state`)).participants, ['A']);
      }
    } finally { await handle.close(); }
  });

  await test('任务事项 PATCH 拒绝错误类型且不产生写入，未指派事项仍可编辑', async () => {
    const handle = fixture('patch-type-validation');
    try {
      const created = await handle.post('/api/v2/chat', {text: '/new_task 输入验证 @A', run: false});
      const task = created.task;
      assert(task?.id);
      const event = handle.app.ledger.createEvent({title: '未指派事项', createdBy: 'user'});
      const update = (resource, id, patch) => handle.app.dispatch('PATCH', `/api/v2/${resource}/${id}`, patch);
      for (const [resource, record, patches] of [
        ['tasks', task, [null, [], {title: {}}, {owner: 42}, {participants: [{}]}, {participants: ['A', null]}, {priority: '5'}]],
        ['events', event, [null, [], {title: {}}, {spec: []}, {assignee: [{}]}, {assignee: ['A', null]}]],
      ]) {
        for (const patch of patches) {
          const before = handle.app.ledger.recentStream({limit: 1000});
          await assert.rejects(update(resource, record.id, patch), {code: resource === 'tasks' ? 'task' : 'event'});
          assert.deepEqual(resource === 'tasks' ? handle.app.ledger.getTask(record.id) : handle.app.ledger.getEvent(record.id), record);
          assert.deepEqual(handle.app.ledger.recentStream({limit: 1000}), before);
        }
      }
      const changed = await update('events', event.id, {title: '未指派事项可修改'});
      assert.equal(changed.title, '未指派事项可修改');
      assert.deepEqual(changed.assignee, []);
    } finally { await handle.close(); }
  });

  await test('部署配置顶层结构损坏时拒绝保存且不回显原文', async () => {
    const configFile = path.join(directory, 'invalid-deploy-root.json');
    writeFileSync(configFile, JSON.stringify({active: 'record', profiles: {record: settings}}));
    const handle = fixture('invalid-deploy-root', undefined, {configFile});
    try {
      const prompt = handle.app.teamService.harnessPrompt;
      for (const invalid of ['null', '[]', '42', '"private-config-fragment"', '{"private-config-fragment']) {
        writeFileSync(configFile, invalid);
        await assert.rejects(handle.app.dispatch('PATCH', '/api/v2/harness', {
          system_prompt: 'must not replace malformed config'}), error => {
          assert.equal(error.code, 'config');
          assert.doesNotMatch(error.message, /private-config-fragment/);
          return true;
        });
        assert.equal(readFileSync(configFile, 'utf8'), invalid);
        assert.equal(handle.app.teamService.harnessPrompt, prompt);
      }
    } finally { await handle.close(); }
  });

  await test('Harness 规范由所有会话继承，保存后同步已打开会话及后续新会话', async () => {
    const isolated = path.join(directory, 'shared-harness-prompt');
    mkdirSync(isolated);
    const configFile = path.join(isolated, 'deploy.json');
    const initial = 'fixture harness prompt initial';
    const updated = 'fixture harness prompt updated';
    writeFileSync(configFile, JSON.stringify({active: 'record', profiles: {record: settings},
      harness_system_prompt: {prompt: initial, version: 1}}));
    const handle = fixture('shared-harness-prompt', undefined, {configFile});
    try {
      const first = await handle.post(BASE, {title: '旧会话', agents: ['A']});
      const service = handle.app.conversationApps.get(first.id).application.teamService;
      assert.equal(service.harnessPrompt, initial);
      const before = await handle.get('/api/v2/harness');
      await handle.app.dispatch('PATCH', '/api/v2/harness', {
        system_prompt: updated, expected_revision: before.revision});
      assert.equal(handle.app.teamService.harnessPrompt, updated);
      assert.equal(service.harnessPrompt, updated);
      const second = await handle.post(BASE, {title: '新会话', agents: ['A']});
      assert.equal(handle.app.conversationApps.get(second.id).application.teamService.harnessPrompt, updated);
    } finally { await handle.close(); }
  });

  await test('主配置替换失败时恢复凭据原文或不存在状态，环境和内存不提前切换', async () => {
    for (const existing of [true, false]) {
      const isolated = path.join(directory, `config-pair-${existing}`);
      mkdirSync(isolated);
      const configFile = path.join(isolated, 'deploy.json');
      const credentialsFile = path.join(isolated, 'teamharness.credentials.json');
      const profile = {...settings, base_url: 'https://example.invalid/v1', model: 'fixture'};
      const originalConfig = JSON.stringify({active: 'record', profiles: {record: profile}});
      const originalCredentials = '{ "HARNESS_RECORD_KEY": "old-pair-fixture" }\n';
      writeFileSync(configFile, originalConfig);
      if (existing) writeFileSync(credentialsFile, originalCredentials);
      const previousEnv = process.env.HARNESS_RECORD_KEY;
      const handle = fixture(`config-pair-${existing}`, undefined, {
        configFile, profiles: {record: profile, alpha: profile, beta: profile}});
      const rename = fs.renameSync;
      try {
        const previousProfiles = handle.app.profiles;
        const previousRevision = handle.app.configRevision();
        fs.renameSync = (source, destination) => {
          if (destination === configFile) throw Object.assign(new Error('injected config replace failure'), {code: 'EACCES'});
          return rename(source, destination);
        };
        await assert.rejects(handle.app.dispatch('PATCH', '/api/v2/harness', {profiles: [{
          name: 'record', provider_id: profile.provider_id, base_url: profile.base_url,
          model: profile.model, network: false, key: 'new-pair-fixture'}]}), {code: 'EACCES'});
        assert.equal(readFileSync(configFile, 'utf8'), originalConfig);
        assert.equal(existsSync(credentialsFile), existing);
        if (existing) assert.equal(readFileSync(credentialsFile, 'utf8'), originalCredentials);
        assert.equal(process.env.HARNESS_RECORD_KEY, previousEnv);
        assert.equal(handle.app.profiles, previousProfiles);
        assert.equal(handle.app.configRevision(), previousRevision);
        assert.equal(fs.readdirSync(isolated).some(name => name.endsWith('.tmp')), false);
      } finally {
        fs.renameSync = rename;
        await handle.close();
        if (previousEnv === undefined) delete process.env.HARNESS_RECORD_KEY;
        else process.env.HARNESS_RECORD_KEY = previousEnv;
      }
    }
  });

  await test('原子替换失败保留旧文件且清理临时文件，成功后完整替换', async () => {
    const isolated = path.join(directory, 'atomic-file-failure');
    mkdirSync(isolated);
    const target = path.join(isolated, 'config.json');
    writeFileSync(target, '{"value":"old"}');
    const rename = fs.renameSync;
    try {
      fs.renameSync = (source, destination) => {
        if (destination === target) throw Object.assign(new Error('injected replace failure'), {code: 'EACCES'});
        return rename(source, destination);
      };
      assert.throws(() => atomicWriteFileSync(target, '{"value":"new"}'), {code: 'EACCES'});
      assert.equal(readFileSync(target, 'utf8'), '{"value":"old"}');
      assert.deepEqual(fs.readdirSync(isolated), ['config.json']);
    } finally { fs.renameSync = rename; }
    atomicWriteFileSync(target, '{"value":"new"}');
    assert.equal(readFileSync(target, 'utf8'), '{"value":"new"}');
    assert.deepEqual(fs.readdirSync(isolated), ['config.json']);
  });

  await test('凭据损坏或类型错误时拒绝保存，保留原文件且不回显密钥片段', async () => {
    const isolated = path.join(directory, 'damaged-credentials');
    mkdirSync(isolated);
    const configFile = path.join(isolated, 'deploy.json');
    const credentialsFile = path.join(isolated, 'teamharness.credentials.json');
    const profile = {...settings, base_url: 'https://example.invalid/v1', model: 'fixture'};
    const original = JSON.stringify({active: 'record', profiles: {record: profile}});
    writeFileSync(configFile, original);
    const beforeEnv = process.env.HARNESS_RECORD_KEY;
    const handle = fixture('damaged-credentials', undefined, {
      configFile, profiles: {record: profile, alpha: profile, beta: profile}});
    try {
      for (const broken of ['{"HARNESS_OLD_KEY":"private-fragment', 'null', '[]', '{"HARNESS_OLD_KEY":42}']) {
        writeFileSync(credentialsFile, broken);
        await assert.rejects(handle.app.dispatch('PATCH', '/api/v2/harness', {profiles: [{
          name: 'record', provider_id: profile.provider_id, base_url: profile.base_url,
          model: profile.model, network: false, key: 'new-fixture-value'}]}), error => {
          assert.equal(error.code, 'config');
          assert.doesNotMatch(error.message, /private-fragment|new-fixture-value/);
          return true;
        });
        assert.equal(readFileSync(configFile, 'utf8'), original);
        assert.equal(readFileSync(credentialsFile, 'utf8'), broken);
        assert.equal(process.env.HARNESS_RECORD_KEY, beforeEnv);
      }
    } finally { await handle.close(); }
  });

  await test('空闲回收保留有核查等待的会话，等待解除后可关闭并重新打开', async () => {
    const handle = fixture('idle-review-retention');
    try {
      const record = await handle.post(BASE, {title: '等待回收验证', agents: ['A']});
      const entry = handle.app.conversationApps.get(record.id);
      const service = entry.application.teamService;
      entry.lastUsed = Date.now() - 11 * 60 * 1000;
      service.ledger.beginWait('A', 'review', 'R-fixture', Date.now() + 60000);
      service.armWaitTimer();
      handle.app.pruneIdleConversations();
      assert.equal(handle.app.conversationApps.has(record.id), true,
        '尚有核查超时职责的会话不可被回收');
      assert.equal(entry.store.database.isOpen, true);
      service.ledger.clearAgentWait('A');
      service.armWaitTimer();
      handle.app.pruneIdleConversations();
      assert.equal(handle.app.conversationApps.has(record.id), false);
      assert.equal(entry.store.database.isOpen, false);
      const reopened = handle.app.openConversation(record);
      assert.deepEqual(reopened.teamService.roster(), ['A']);
    } finally { await handle.close(); }
  });

  await test('供应商只换密钥也推进 revision，旧草稿冲突不得覆盖配置', async () => {
    const configFile = path.join(directory, 'credential-revision.json');
    const profile = {...settings, base_url: 'https://example.invalid/v1', model: 'fixture',
      credential_ref: 'env:HARNESS_REVISION_FIXTURE_KEY'};
    writeFileSync(configFile, JSON.stringify({active: 'record', profiles: {record: profile}}));
    const beforeEnv = process.env.HARNESS_RECORD_KEY;
    const handle = fixture('credential-revision', undefined, {
      configFile, profiles: {record: profile, alpha: profile, beta: profile}});
    try {
      const first = await handle.get('/api/v2/harness');
      const draft = {name: 'record', provider_id: profile.provider_id,
        base_url: profile.base_url, model: profile.model, network: profile.network,
        key: 'fixture-key-one'};
      const save = body => handle.app.dispatch('PATCH', '/api/v2/harness', body);
      const second = await save({profiles: [draft], expected_revision: first.revision});
      const third = await save({profiles: [{...draft, key: 'fixture-key-two'}],
        expected_revision: second.revision});
      assert.notEqual(second.revision, third.revision);
      await assert.rejects(save({profiles: [draft], expected_revision: second.revision}),
        {code: 'conflict'});
      assert.equal(process.env.HARNESS_RECORD_KEY, 'fixture-key-two');
      assert.equal((await handle.get('/api/v2/harness')).revision, third.revision);
    } finally {
      await handle.close();
      if (beforeEnv === undefined) delete process.env.HARNESS_RECORD_KEY;
      else process.env.HARNESS_RECORD_KEY = beforeEnv;
    }
  });

  await test('会话设置：分会话和成员持久化，固定信道始终可用，禁用工具不执行', async () => {
    const workspace = path.join(directory, 'agent-config-workspace');
    mkdirSync(workspace);
    writeFileSync(path.join(workspace, 'AGENTS.md'), 'workspace instructions marker');
    const profile = {...settings, workspace, tools: ['team_event', 'review_item', 'read', 'write', 'unregistered_fixture']};
    const configuration = {profiles: {record: profile, alpha: profile,
      beta: {...profile, model: 'beta-settings-fixture', tools: ['view']}}};
    const calls = [];
    const revocationStarted = Promise.withResolvers();
    const releaseRevocation = Promise.withResolvers();
    const stop = () => callReply('stop_working', {action: 'stop', reason: '完成'}, 'settings-stop');
    const transport = async (url, request) => {
      const wire = JSON.parse(request.body);
      calls.push(wire);
      const input = wire.messages.filter(message => message.role === 'user').at(-1).content;
      if (input === 'empty and broadcast' && !wire.messages.some(message => message.role === 'tool')) {
        return callReply('broadcast_to_team', {text: 'settings announcement', audience: 'user'}, 'settings-announce');
      }
      if (input === 'deny native') return callReply('new_task',
        {action: 'create', title: 'must not exist'}, 'settings-denied-native');
      if (input === 'deny basic') return callReply('write',
        {path: 'must-not-exist.txt', content: 'denied'}, 'settings-denied-basic');
      // 跨轮保留历史后，只检查当前用户回合是否已有工具结果。
      const currentTurn = wire.messages.slice(wire.messages.findLastIndex(message => message.role === 'user' && message.content === input));
      if (input === 'empty send' && !currentTurn.some(message => message.role === 'tool')) {
        return callReply('send_message_to_team_member',
          {action: 'send', targets: ['B'], text: 'send with only core'}, 'settings-send');
      }
      if (input === 'revoke in flight') {
        revocationStarted.resolve();
        await releaseRevocation.promise;
        return callReply('write',
          {path: 'must-not-exist.txt', content: 'must not be written after revoke'}, 'settings-revoked');
      }
      return stop();
    };
    let handle = fixture('agent-config', transport, configuration);
    const endpoint = (id, agent) => `${BASE}/${id}/agents/${agent}/settings`;
    const patch = (id, agent, body) => handle.app.dispatch('PATCH', endpoint(id, agent), body);
    const run = (id, agent, prompt) => handle.post(`${BASE}/${id}/run`, {agent, prompt});
    try {
      const left = (await handle.post(BASE, {title: '配置左侧', agents: ['A', 'B']})).id;
      const right = (await handle.post(BASE, {title: '配置右侧', agents: ['A']})).id;
      const defaults = await handle.get(endpoint(left, 'A'));
      const core = ['broadcast_to_team', 'send_message_to_team_member', 'reply_message', 'handoff', 'stop_working',
        'team_task', 'team_event', 'satisfy_item', 'review_item', 'view'];
      assert.deepEqual(defaults.required_tools, core);
      const readonlyProjection = value => ({tools: value.tools, available_tools: value.available_tools,
        core_tools: value.core_tools, agents_md: value.agents_md, defaults: value.defaults});
      assert.deepEqual(readonlyProjection(defaults), {tools: ['read', 'write', 'edit', 'exec'],
        available_tools: ['read', 'write', 'edit', 'exec'], core_tools: core,
        agents_md: 'workspace instructions marker',
        defaults: {tools: ['read', 'write', 'edit', 'exec'], agents_md: 'workspace instructions marker'}});
      // P6 契约字段：可写性、可用性、生效/授权工具、权限档位。
      assert.equal(defaults.writable, true);
      assert.equal(defaults.availability, 'configured');
      assert.equal(defaults.writable_reason, null);
      assert.equal(defaults.permission_mode, 'full-access');
      assert.deepEqual(defaults.active_tools, ['read', 'write', 'edit', 'exec']);
      assert.deepEqual(defaults.granted_tools, ['read', 'write', 'edit', 'exec']);
      for (const tools of [['view'], ['unregistered_fixture'], ['stop_working'], ['write', 'write']]) {
        await assert.rejects(patch(left, 'A', {tools}), {code: 'permission'});
      }
      await assert.rejects(patch(left, 'A', {agents_md: 42}), {code: 'instructions'});
      await assert.rejects(patch(right, 'B', {tools: []}), {code: 'not_found'});
      assert.deepEqual(await handle.get(endpoint(left, 'A')), defaults);
      await patch(left, 'A', {tools: [], agents_md: 'custom instructions marker'});
      await patch(right, 'A', {tools: ['read']});
      await patch('default', 'A', {tools: ['write']});
      await handle.close();
      handle = fixture('agent-config', transport, configuration);
      assert.deepEqual((await handle.get(endpoint(left, 'A'))).tools, []);
      assert.equal((await handle.get(endpoint(left, 'A'))).agents_md, 'custom instructions marker');
      assert.deepEqual((await handle.get(endpoint(left, 'B'))).tools, ['read', 'write', 'edit', 'exec']);
      assert.deepEqual((await handle.get(endpoint(right, 'A'))).tools, ['read']);
      assert.deepEqual((await handle.get(endpoint('default', 'A'))).tools, ['write']);
      const enabledNames = wire => wire.tools.map(tool => tool.function.name).sort();
      const fixed = [...core].sort();
      assert.equal((await run(left, 'A', 'empty and broadcast')).status, 'ended');
      assert.equal(calls.length, 2);
      for (const wire of calls) {
        assert.deepEqual(enabledNames(wire), fixed);
        assert.match(wire.messages[0].content, /custom instructions marker/);
        assert.doesNotMatch(wire.messages[0].content, /workspace instructions marker/);
      }
      const state = await handle.get(`${BASE}/${left}/state`);
      assert.deepEqual(state.queued, []);
      assert.deepEqual(state.messages.map(message => message.body), ['settings announcement']);
      assert.equal(state.agents.find(agent => agent.agent === 'A').state, 'idle');
      assert.equal((await run(left, 'A', 'deny native')).status, 'error');
      assert.equal((await run(left, 'A', 'deny basic')).status, 'error');
      assert.deepEqual((await handle.get(`${BASE}/${left}/state`)).events, []);
      assert.equal(existsSync(path.join(workspace, 'must-not-exist.txt')), false);
      assert.equal((await run(left, 'B', 'other agent')).status, 'ended');
      assert.deepEqual(enabledNames(calls.at(-1)), [...fixed, 'read', 'write', 'edit', 'exec'].sort());
      assert.match(calls.at(-1).messages[0].content, /workspace instructions marker/);
      assert.equal((await run(right, 'A', 'other session')).status, 'ended');
      assert.deepEqual(enabledNames(calls.at(-1)), [...fixed, 'read'].sort());
      const rootRun = await run('default', 'A', 'default session');
      assert.deepEqual(enabledNames(calls.at(-1)), [...fixed, 'write'].sort());
      await assert.rejects(handle.post(`/api/sessions/${rootRun.session}/prompt`, {prompt: 'must be denied'}),
        {code: 'permission'});
      assert.equal((await run(left, 'A', 'empty send')).status, 'ended');
      await handle.app.waitForTeamWork();
      let leftState = await handle.get(`${BASE}/${left}/state`);
      assert.equal(leftState.agents.find(agent => agent.agent === 'A').state, 'idle');
      assert(calls.some(wire => wire.model === 'beta-settings-fixture' &&
        wire.messages.some(message => message.role === 'user' && message.content.includes('send with only core'))));
      await handle.post(`${BASE}/${left}/stop`);
      assert.deepEqual((await patch(left, 'A', {agents_md: null})).tools, []);
      const restored = await patch(left, 'A', {tools: null});
      assert(restored.revision > defaults.revision);
      assert.deepEqual({...restored, revision: defaults.revision}, defaults);
      await patch(left, 'A', {tools: ['write']});
      const revokingRun = run(left, 'A', 'revoke in flight');
      await Promise.race([revocationStarted.promise,
        revokingRun.then(() => assert.fail('revocation fixture did not reach provider'))]);
      try {
        assert(enabledNames(calls.at(-1)).includes('write'));
        await patch(left, 'A', {tools: []});
      } finally { releaseRevocation.resolve(); }
      assert.equal((await revokingRun).status, 'error');
      leftState = await handle.get(`${BASE}/${left}/state`);
      assert.deepEqual(leftState.events, []);
      assert.equal(existsSync(path.join(workspace, 'must-not-exist.txt')), false);
    } finally {
      releaseRevocation.resolve();
      await handle.close();
    }
  });

  await test('G25 角色版本固定、不落历史、不扩权，工作区文件绑定与读取均禁用', async () => {
    const workspace = path.join(directory, 'role-workspace');
    mkdirSync(workspace);
    const filename = path.join(workspace, 'role.md');
    writeFileSync(filename, 'workspace-v1');
    try { symlinkSync(filename, path.join(workspace, 'link.md')); }
    catch (error) {
      // Windows 无符号链接权限时跳过创建；link.md 不存在时后面的拒绝断言语义一致。
      if (!['EPERM', 'EACCES', 'UNKNOWN'].includes(error.code)) throw error;
    }
    const profile = {...settings, workspace, tools: ['read']};
    const configuration = {profiles: {record: profile, alpha: profile,
      beta: {...profile, model: 'role-model', tools: ['exec', 'write']}}};
    const wires = [];
    const transport = async (url, request) => {
      wires.push(JSON.parse(request.body));
      if (wires.length === 1) {
        writeFileSync(filename, 'workspace-v2');
        return callReply('broadcast_to_team', {audience: 'user', text: 'visible output'}, 'role-broadcast');
      }
      return callReply('stop_working', {action: 'stop', reason: 'done'}, 'role-stop');
    };
    let handle = fixture('roles', transport, configuration);
    const library = '/api/v2/agent-library';
    try {
      const {id} = await handle.post(BASE, {title: 'Roles', agents: ['A']});
      const session = `${BASE}/${id}`;
      const endpoint = `${session}/agents/A/role`;
      const patch = body => handle.app.dispatch('PATCH', endpoint, body);
      const {id: agentId, version} = await handle.post(library, {id: 'coder', profile: 'beta', prompt: 'personal-v1'});
      await handle.post(library, {id: 'coder', profile: 'alpha', prompt: 'personal-v2'});
      await assert.rejects(handle.post(library, {id: 'coder', profile: 'missing', prompt: 'x'}), {code: 'agent_library'});
      for (const invalid of ['role.md', '../role.md', 'link.md', 'missing.md']) {
        await assert.rejects(patch({workspace_prompt: invalid}), {code: 'instructions'});
      }
      const binding = {agent_ref: {id: agentId, version}, workspace_prompt: 'role.md'};
      const {store} = handle.app.conversationApps.get(id);
      store.put('agent-role:A', {...binding, agent_ref: null});
      assert.deepEqual(await patch({agent_ref: binding.agent_ref}), {...binding, workspace_prompt_available: false});
      await handle.close();
      handle = fixture('roles', transport, configuration);
      assert.deepEqual(await handle.get(endpoint), {...binding, workspace_prompt_available: false});
      const catalog = await handle.get(library);
      assert.deepEqual(catalog.profiles, ['record', 'alpha', 'beta']);
      assert.deepEqual(catalog.versions.filter(record => record.id === 'coder').map(record => record.prompt),
        ['personal-v1', 'personal-v2']);
      await assert.rejects(() => handle.post(`${session}/run`, {agent: 'A', prompt: 'invalid role example'}), {code: 'invalid_config'});
      assert.equal(wires.length, 0);
      await patch({workspace_prompt: null});
      const result = await handle.post(`${session}/run`, {agent: 'A', prompt: 'role example'});
      assert.equal(result.status, 'ended');
      assert.equal(wires.length, 2);
      for (const wire of wires) {
        // 版本统一取 Agent 库内最新版（A@1 → profile alpha），agent-role 的旧绑定不再参与解析。
        assert.equal(wire.model, 'fixture-model');
        assert(wire.tools.some(tool => tool.function.name === 'read'));
        assert(['write', 'edit', 'exec'].every(name => wire.tools.some(tool => tool.function.name === name)));
        assert.deepEqual(wire.messages.filter(message => /^\[(Personal|Workspace) prompt:/.test(message.content ?? '')),
          [{role: 'user', content: '[Personal prompt: Agent A@1]\nA fixture prompt'}]);
        assert.doesNotMatch(JSON.stringify(wire), /workspace-v[12]/);
      }
      const stored = handle.app.conversationApps.get(id).store.get(`session:${result.session}`);
      assert.doesNotMatch(JSON.stringify(stored), /personal-v[12]|workspace-v[12]/);
      assert.deepEqual(await patch({agent_ref: null, workspace_prompt: null}),
        {agent_ref: null, workspace_prompt: null, workspace_prompt_available: false});
    } finally { await handle.close(); }
  });

  await test('G24 只读档隔离并持久化，废止旧派发，保留工具清单但调用时拒绝写入', async () => {
    const workspace = path.join(directory, 'permission-mode-workspace');
    mkdirSync(workspace);
    const profile = {...settings, workspace, tools: [...tools, 'read', 'write', 'edit', 'exec']};
    const configuration = {profiles: {record: profile, alpha: profile}};
    const started = Promise.withResolvers();
    const release = Promise.withResolvers();
    const offers = new Map();
    const transport = async (url, request) => {
      const wire = JSON.parse(request.body);
      const prompt = wire.messages.filter(message => message.role === 'user').at(-1).content;
      offers.set(prompt, (wire.tools ?? []).map(tool => tool.function.name));
      if (prompt === 'pending write') {
        started.resolve();
        await release.promise;
      }
      if (prompt.endsWith('write')) return callReply('write', {path: 'blocked.txt', content: 'blocked'}, 'mode-write');
      return callReply('stop_working', {action: 'stop', reason: '完成'}, 'mode-stop');
    };
    let handle = fixture('permission-mode', transport, configuration);
    const patch = (session, body) => handle.app.dispatch('PATCH', `${session}/permission`, body);
    const rootSession = `${BASE}/default`;
    const readOnly = {...handle.app.teamService.conversationPermission(), mode: 'read-only'};
    try {
      const {id} = await handle.post(BASE, {title: '独立权限', agents: ['A']});
      const sibling = `${BASE}/${id}`;
      assert.deepEqual(await handle.get(`${rootSession}/permission`), {...readOnly, mode: 'full-access'});
      for (const mode of ['legacy', 'workspace', 'preset']) {
        await assert.rejects(patch(rootSession, {mode}), {code: 'invalid_config'});
      }
      assert.equal((await patch(rootSession, {mode: 'workspace-write'})).mode, 'workspace-write');
      assert.equal((await patch(rootSession, {mode: 'full-access'})).mode, 'full-access');
      const legacy = await handle.post('/api/sessions', {allowed_tools: ['write']});
      const pending = handle.post(`${rootSession}/run`, {agent: 'A', prompt: 'pending write'});
      await Promise.race([started.promise, pending.then(() => assert.fail('未进入旧派发'))]);
      assert(offers.get('pending write').includes('write'));
      assert.deepEqual(await patch(rootSession, {mode: 'read-only'}), readOnly);
      release.resolve();
      assert.equal((await pending).status, 'interrupted');
      assert.deepEqual(await handle.get(`${sibling}/permission`), {...readOnly, mode: 'full-access'});
      const legacyResult = await handle.post('/api/sessions/' + legacy.id + '/prompt', {prompt: 'legacy write'});
      assert.equal(legacyResult.status, 'error');
      assert.match(legacyResult.error, /tool_error: write 调用失败/);
      assert(offers.get('legacy write').includes('write'));
      assert.equal(existsSync(path.join(workspace, 'blocked.txt')), false);
      const configured = await handle.get(`${rootSession}/agents/A/settings`);
      for (const name of ['read', 'write', 'edit', 'exec']) assert(configured.tools.includes(name));
      assert(!configured.tools.includes('bash'));
      assert.deepEqual(configured.restricted_tools, []);
      const keptTools = await handle.app.dispatch('PATCH', `${rootSession}/agents/A/settings`,
        {tools: ['read', 'write', 'edit', 'exec']});
      assert.deepEqual(keptTools.tools, ['read', 'write', 'edit', 'exec']);
      await handle.close();
      handle = fixture('permission-mode', transport, configuration);
      assert.deepEqual(await handle.get(`${rootSession}/permission`), readOnly);
      assert.equal((await handle.post(`${rootSession}/run`, {agent: 'A', prompt: 'collaborate'})).status, 'ended');
      assert(offers.get('collaborate').includes('stop_working'));
      assert(offers.get('collaborate').includes('exec'));
    } finally {
      release.resolve();
      await handle.close();
    }
  });

  await test('Agent 版本可选工具逐人持久化，工具不因权限或预设被隐藏，固定工具与真实请求一致', async () => {
    const configuration = {profiles: {alpha: {...settings, tools: ['read', 'write', 'view', 'fake']}}};
    const requests = [];
    const transport = async (url, request) => {
      requests.push(JSON.parse(request.body).tools.map(tool => tool.function.name).sort());
      return callReply('stop_working', {action: 'stop', reason: '完成'}, 'version-stop');
    };
    let handle = fixture('version-permissions', transport, configuration);
    const library = '/api/v2/agent-library';
    const save = (id, tools) => handle.post(library, {id, profile: 'alpha', prompt: 'fixture', tools});
    try {
      const catalog = (await handle.get('/api/v2/harness')).tool_catalog;
      assert.equal(catalog.length, 14);
      assert(catalog.every(tool => tool.description.trim()));
      assert.deepEqual(catalog.filter(tool => tool.required).map(tool => tool.name).sort(), [...tools].sort());
      for (const invalid of [['view'], ['fake'], ['read', 'read'], null, 'read']) {
        await assert.rejects(save('A', invalid), {code: 'agent_library'});
      }
      // profile alpha 未声明 exec，但工具装载与权限分离：Agent 版本仍可显式装载 exec。
      assert.equal((await save('A', ['exec'])).version, 2);
      assert.equal((await save('A', ['read'])).version, 3);
      await save('B', []);
      const {id} = await handle.post(BASE, {title: '工具版本', agents: ['A', 'B']});
      const session = `${BASE}/${id}`;
      const endpoint = `${session}/agents/A/settings`;
      await handle.close();
      handle = fixture('version-permissions', transport, configuration);
      const current = await handle.get(endpoint);
      assert.deepEqual(current.tool_catalog, catalog);
      assert.deepEqual(current.tools, ['read']);
      assert.deepEqual((await handle.get(`${session}/agents/B/settings`)).tools, []);
      await assert.rejects(handle.app.dispatch('PATCH', endpoint, {tools: ['write']}), {code: 'permission'});
      await handle.post(`${session}/run`, {agent: 'A', prompt: 'before'});
      await save('A', ['exec']);
      await handle.post(`${session}/run`, {agent: 'A', prompt: 'explicit exec'});
      await save('A', []);
      assert.deepEqual((await handle.get(library)).versions.filter(v => v.id === 'A').map(v => v.tools),
        [undefined, ['exec'], ['read'], ['exec'], []]);
      await handle.post(`${session}/run`, {agent: 'A', prompt: 'after'});
      assert.deepEqual(requests, [[...tools, 'read'].sort(), [...tools, 'exec'].sort(), [...tools].sort()]);
    } finally { await handle.close(); }
  });

  await test('G19 未注册目录工具不暴露或执行，工具选择只限已注册可选工具', async () => {
    const disabled = ['list_directory', 'disk_usage'];
    const profile = {...settings, tools: disabled};
    const requests = [];
    const handle = fixture('readonly-settings', async (url, request) => {
      const wire = JSON.parse(request.body);
      requests.push(wire);
      const prompt = wire.messages.filter(message => message.role === 'user').at(-1).content;
      if (disabled.includes(prompt)) return callReply(prompt, {path: '.'}, 'disabled-tool');
      if (!wire.messages.some(message => message.role === 'tool')) {
        return callReply('read', {path: 'legacy-read.txt'}, 'legacy-read');
      }
      return callReply('stop_working', {action: 'stop', reason: '完成'}, 'readonly-stop');
    }, {profiles: {record: profile, alpha: profile, beta: {...profile, tools: ['read', ...disabled]}}});
    try {
      writeFileSync(path.join(settings.workspace, 'legacy-read.txt'), 'legacy fixture');
      const {id} = await handle.post(BASE, {title: '权限保持', agents: ['A', 'B']});
      const session = `${BASE}/${id}`;
      const endpoint = `${session}/agents/A/settings`;
      const {store} = handle.app.conversationApps.get(id);
      store.put('agent-settings:A', {tools: ['read', ...disabled], workspaceReadTools: ['read', ...disabled]});
      const effective = await handle.get(endpoint);
      assert.deepEqual(effective.tools, ['read']);
      assert.deepEqual(effective.available_tools, ['read', 'write', 'edit', 'exec']);
      for (const name of [...disabled, 'new_task', 'satisfy_task']) {
        await assert.rejects(handle.app.dispatch('PATCH', endpoint, {tools: [name]}), {code: 'permission'});
      }
      for (const name of disabled) {
        assert.equal((await handle.post(`${session}/run`, {agent: 'A', prompt: name})).status, 'error');
      }
      assert.equal((await handle.post(`${session}/run`, {agent: 'B', prompt: 'legacy'})).status, 'ended');
      assert(requests.every(wire => wire.tools.every(tool => !disabled.includes(tool.function.name))));
      assert(requests.some(wire => wire.messages.some(message =>
        message.role === 'tool' && message.content.includes('legacy fixture'))));
    } finally { await handle.close(); }
  });

  await test('会话设置：供应商不绑定工具，Agent 默认满工具且会话选择按默认过滤', async () => {
    const profile = {...settings, tools: ['view', 'read']};
    const configuration = {profiles: {record: profile, alpha: profile, beta: profile}};
    const requests = [];
    const calls = new Map();
    const transport = async (url, request) => {
      const wire = JSON.parse(request.body);
      requests.push(wire);
      const input = wire.messages.filter(message => message.role === 'user').at(-1).content;
      const turn = (calls.get(input) ?? 0) + 1;
      calls.set(input, turn);
      if (input === 'read selected' && turn === 1) {
        return callReply('read', {path: 'probe.txt'}, 'selected-read');
      }
      if (input === 'use only fixed tools' && turn === 1) {
        return callReply('broadcast_to_team', {text: 'still connected', audience: 'user'}, 'core-broadcast');
      }
      return callReply('stop_working', {action: 'stop', reason: '完成'}, 'core-stop');
    };
    let handle = fixture('agent-default-all-tools', transport, configuration);
    try {
      writeFileSync(path.join(settings.workspace, 'probe.txt'), 'probe fixture');
      const {id} = await handle.post(BASE, {title: 'Agent 默认满工具', agents: ['A']});
      const session = `${BASE}/${id}`;
      const endpoint = `${session}/agents/A/settings`;
      const patch = body => handle.app.dispatch('PATCH', endpoint, body);
      const {store} = handle.app.conversationApps.get(id);
      store.put('agent-settings:A', {tools: ['view', 'read']});
      const initial = await handle.get(endpoint);
      assert.deepEqual(initial.defaults.tools, ['read', 'write', 'edit', 'exec']);
      assert.deepEqual(initial.tools, ['read']);
      assert.deepEqual(initial.available_tools, ['read', 'write', 'edit', 'exec']);
      await handle.close();
      const tightened = {...profile, tools: ['team_event']};
      handle = fixture('agent-default-all-tools', transport,
        {profiles: {...configuration.profiles, alpha: tightened}});
      const current = await handle.get(endpoint);
      assert.deepEqual(current.tools, ['read']);
      assert.deepEqual(current.defaults.tools, ['read', 'write', 'edit', 'exec']);
      const selectedRun = await handle.post(`${session}/run`, {agent: 'A', prompt: 'read selected'});
      assert.equal(selectedRun.status, 'ended');
      assert.deepEqual(requests.at(-1).tools.map(tool => tool.function.name).sort(),
        [...current.core_tools, 'read'].sort());
      assert(requests.some(wire => wire.messages.some(message =>
        message.role === 'tool' && message.content.includes('probe fixture'))));
      await patch({tools: []});
      const fixedRun = await handle.post(`${session}/run`, {agent: 'A', prompt: 'use only fixed tools'});
      assert.equal(fixedRun.status, 'ended');
      const state = await handle.get(`${session}/state`);
      assert.deepEqual(state.messages.map(message => message.body), ['still connected']);
      assert.equal(state.agents[0].state, 'idle');
      for (const wire of requests.filter(wire => wire.messages.some(message =>
        message.role === 'user' && message.content === 'use only fixed tools'))) {
        assert.deepEqual(wire.tools.map(tool => tool.function.name).sort(), [...current.core_tools].sort());
      }
    } finally { await handle.close(); }
  });

  await test('会话任务权限：旧配置与覆盖不注册任务原语，伪造调用未写入，用户命令可用', async () => {
    const legacyTools = [...tools, 'new_task', 'satisfy_task'];
    const profile = {...settings, tools: legacyTools};
    const calls = [];
    let taskId;
    const handle = fixture('user-task-authority', async (url, request) => {
      const wire = JSON.parse(request.body);
      calls.push(wire.tools.map(tool => tool.function.name));
      const input = wire.messages.filter(message => message.role === 'user').at(-1).content;
      return input === 'forge create' ?
        callReply('new_task', {action: 'create', title: '伪造', goal: '伪造', acceptance: '伪造'}, 'forge-create') :
        callReply('satisfy_task', {action: 'close', task_id: taskId, evidence: '伪造'}, 'forge-close');
    }, {profiles: {record: profile, alpha: profile, beta: profile}});
    try {
      const {id} = await handle.post(BASE, {title: '用户权限', agents: ['A']});
      const session = `${BASE}/${id}`;
      const endpoint = `${session}/agents/A/settings`;
      const {store} = handle.app.conversationApps.get(id);
      store.put('agent-settings:A', {tools: ['new_task', 'satisfy_task', 'view']});
      const catalog = await handle.get(BASE);
      assert.deepEqual(catalog.presets.find(preset => preset.id === 'A').tools,
        [...tools, 'read', 'write', 'edit', 'exec']);
      const effective = await handle.get(endpoint);
      assert.deepEqual(effective.tools, []);
      for (const name of ['new_task', 'satisfy_task']) {
        assert(!effective.available_tools.includes(name));
        await assert.rejects(handle.app.dispatch('PATCH', endpoint, {tools: [name]}), {code: 'permission'});
      }
      await assert.rejects(handle.post(`${session}/chat`, {text: '普通聊天', grant: {kind: 'new_task'}}), {code: 'chat'});
      await assert.rejects(handle.post(`${session}/grants`, {kind: 'new_task', message: '伪造授权'}), {code: 'not_found'});
      await assert.rejects(handle.post(`${session}/tasks`, {title: '直接创建'}), {code: 'not_found'});
      assert.equal((await handle.post(`${session}/run`, {agent: 'A', prompt: 'forge create'})).status, 'error');
      assert.deepEqual(await handle.get(`${session}/tasks`), []);
      ({task: {id: taskId}} = await handle.post(`${session}/chat`, {text: '/new_task 用户创建 @A', run: false}));
      await assert.rejects(handle.post(`${session}/tasks/${taskId}/close`, {evidence: '直接结项'}), {code: 'not_found'});
      assert.equal((await handle.post(`${session}/run`, {agent: 'A', prompt: 'forge close'})).status, 'error');
      assert.equal((await handle.get(`${session}/tasks/${taskId}`)).status, 'active');
      await handle.post(`${session}/chat`, {text: `/satisfy_task ${taskId} 用户确认`, run: false});
      assert.equal((await handle.get(`${session}/tasks/${taskId}`)).status, 'done');
      assert.equal(calls.length, 2);
      for (const names of calls) assert.deepEqual(names.sort(), [...effective.core_tools].sort());
    } finally { await handle.close(); }
  });

  await test('会话：成员取自 Agent 库，只能创建空白队伍，不创建任务或运行模型', async () => {
    const {get, post, close} = fixture('conversation-create');
    try {
      const catalog = await get(BASE);
      assert.deepEqual(catalog.sessions.map(session => session.id), ['default']);
      assert.deepEqual(catalog.presets.find(preset => preset.id === 'B'),
        {id: 'B', profile: 'beta', model: 'beta-fixture', tools: [...tools, 'read', 'write', 'edit', 'exec'], network: false, run_status: 'offline'});
      assert(!JSON.stringify(catalog).includes('credential_ref'));
      for (const agents of [[], ['A', 'A'], ['inexistent'], ['ghost']]) {
        // ghost 只出现在构造参数 presets 里、不在 Agent 库：新约束必须拒绝，否则说明预设直连复活。
        await assert.rejects(post(BASE, {title: '非法', agents}), {code: 'agent'});
      }
      await assert.rejects(post(BASE, {title: '非法', agents: ['A'], task: '不可建任务'}), {code: 'conversation'});
      const created = await post(BASE, {title: ' 新队伍 ', agents: ['B', 'C']});
      assert.equal(created.title, '新队伍');
      const state = await get(`${BASE}/${created.id}/state`);
      assert.deepEqual(state.participants, ['B', 'C']);
      for (const area of ['tasks', 'events', 'stream', 'messages', 'running', 'queued']) {
        assert.deepEqual(state[area], [], area);
      }
      assert.equal(state.can_run, false);
      await assert.rejects(post(`${BASE}/${created.id}/run`, {agent: 'B'}), {code: 'network'});
      await assert.rejects(post(`${BASE}/${created.id}/chat`, {text: '/add_agent @ghost'}), {code: 'agent'});
      await assert.rejects(get(`${BASE}/not-a-session/state`), {code: 'not_found'});
    } finally { await close(); }
  });

  await test('会话：成员来自库，缺凭据时记录消息并报告原因', async () => {
    const configFile = path.join(root, 'configs/teamharness.json');
    if (!existsSync(configFile)) return;
    const {profiles, active} = loadProfiles(configFile);
    assert(Object.hasOwn(profiles, active), 'active 必须引用已有 profile');
    const fixtureKey = 'HARNESS_CONVERSATION_TEST_MISSING_CREDENTIAL';
    assert.equal(process.env[fixtureKey], undefined);
    const live = {...profiles[active], credential_ref: `env:${fixtureKey}`};
    const {get, post, close} = fixture('conversation-live-status', undefined, {
      profiles: {record: live, alpha: live, beta: live},
      presets: {A: 'alpha', B: 'beta', C: 'record'},
      defaultProfile: 'record',
    });
    try {
      const catalog = await get(BASE);
      assert(!JSON.stringify(catalog).includes(fixtureKey));
      assert.equal(catalog.presets.find(preset => preset.id === 'A').run_status, 'missing_credential');
      assert.equal(catalog.presets.find(preset => preset.id === 'B').run_status, 'missing_credential');
      const session = await post(BASE, {title: '线上队伍', agents: ['A']});
      const endpoint = `${BASE}/${session.id}`;
      const result = await post(`${endpoint}/chat`, {text: 'save without dispatch'});
      assert.equal(result.deferred, true);
      assert.equal(result.run_status, 'missing_credential');
      const state = await get(`${endpoint}/state`);
      assert.equal(state.run_status, 'missing_credential');
      assert.equal(state.agents[0].can_run, false);
      assert.deepEqual(state.queued.map(([agent]) => agent), ['A']);
      assert.deepEqual(state.messages.map(message => message.body), ['save without dispatch']);
      await assert.rejects(post(`${endpoint}/run`, {agent: 'A'}), {code: 'missing_key'});
    } finally { await close(); }
  });

  await test('会话：聊天、任务、事项、点对点、成员和倒排检索不串库，重开保留默认和新会话', async () => {
    let handle = fixture('conversation-data');
    try {
      const left = await handle.post(BASE, {title: '甲', agents: ['A', 'B']});
      const right = await handle.post(BASE, {title: '乙', agents: ['B']});
      const leftPath = `${BASE}/${left.id}`;
      const rightPath = `${BASE}/${right.id}`;
      await handle.post('/api/v2/chat', {text: 'legacy-only-marker', run: false});
      await handle.post(leftPath + '/chat', {text: 'left-only-marker', run: false});
      const task = await handle.post(leftPath + '/chat', {text: '/new_task 甲专属任务 @A', run: false});
      const event = await handle.post(leftPath + '/chat', {text: `/event 甲专属事项 @B --task ${task.task.id}`, run: false});
      assert.equal(event.event.task_id, task.task.id);
      await handle.post(leftPath + '/chat', {text: '/add_agent @C'});
      const ledger = handle.app.conversationApps.get(left.id).application.ledger;
      const send = ledgerTools(ledger, {actor: 'A', participants: ['A', 'B', 'C']})
        .find(tool => tool.name === 'send_message_to_team_member');
      const sent = await send.execute('conversation-direct', {
        action: 'send', targets: ['B'], text: 'private-marker',
      });
      assert.equal(sent.details.ok, true, sent.content[0].text);
      await handle.close();
      handle = fixture('conversation-data');
      const {get, post} = handle;
      assert.equal((await get(BASE)).sessions.length, 3);
      const legacy = await get('/api/v2/state');
      const scoped = await get(`${BASE}/default/state`);
      // 会话投影额外带上下文占用；权限/并发两处都有，其余字段必须与旧接口一致。
      const strip = ({context_usage: _usage, ...rest}) => rest;
      assert.deepEqual(strip(scoped), strip(legacy));
      assert.deepEqual(legacy.messages.map(message => message.body), ['legacy-only-marker']);
      const leftState = await get(leftPath + '/state');
      const rightState = await get(rightPath + '/state');
      assert.deepEqual(leftState.participants, ['A', 'B', 'C']);
      assert.deepEqual(rightState.participants, ['B']);
      assert.equal(leftState.tasks.length, 1);
      assert.equal(leftState.events.length, 1);
      assert(leftState.messages.some(message => message.kind === 'direct' && message.body === 'private-marker'));
      assert(leftState.stream.some(row => row.kind === 'direct_exchange'));
      for (const area of ['tasks', 'events', 'stream', 'messages']) assert.deepEqual(rightState[area], []);
      for (const query of ['left-only-marker', '甲专属任务', '甲专属事项']) {
        assert((await post(leftPath + '/view', {query})).hits.length);
        assert.deepEqual((await post(rightPath + '/view', {query})).hits, []);
      }
      assert.deepEqual((await post(leftPath + '/view', {query: 'private-marker'})).hits, []);
      await assert.rejects(get(`${rightPath}/tasks/${task.task.id}`), {code: 'not_found'});
      await assert.rejects(get(`${rightPath}/events/${event.event.id}`), {code: 'not_found'});
    } finally { await handle.close(); }
  });

  await test('会话：并行执行只停止当前会话，按 Agent 使用 profile，运行历史单独检索', async () => {
    const requests = [];
    let bothStarted;
    const started = new Promise(resolve => { bothStarted = resolve; });
    const handle = fixture('conversation-runtime', async (url, request) => {
      if (requests.length >= 2) return reply('right result repeated')();
      return new Promise((resolve, reject) => {
        requests.push({wire: JSON.parse(request.body), finish: () => resolve(reply('right result')())});
        request.signal.addEventListener('abort', () => reject(request.signal.reason), {once: true});
        if (requests.length === 2) bothStarted();
      });
    });
    try {
      const {post, get} = handle;
      const left = await post(BASE, {title: '左', agents: ['A', 'B']});
      const right = await post(BASE, {title: '右', agents: ['B']});
      const leftPath = `${BASE}/${left.id}`;
      const rightPath = `${BASE}/${right.id}`;
      const runs = Promise.all([
        post(leftPath + '/run', {agent: 'A', prompt: 'left runtime marker'}),
        post(rightPath + '/run', {agent: 'B', prompt: 'right runtime marker'})
      ]);
      void runs.catch(() => {});
      await Promise.race([started, runs.then(() => assert.fail('transport was not reached for both runs'))]);
      try {
        assert.deepEqual((await get(leftPath + '/state')).running, ['A']);
        assert.deepEqual((await get(rightPath + '/state')).running, ['B']);
        const stopped = await post(leftPath + '/stop', {});
        assert.equal(stopped.stopped.length, 1);
        assert.deepEqual((await get(rightPath + '/state')).running, ['B']);
      } finally {
        for (const request of requests) request.finish();
        await runs;
      }
      for (const [prefix, model] of [['alpha', 'alpha-fixture'], ['beta', 'beta-fixture']]) {
        const {wire} = requests.find(request => request.wire.model === model);
        assert(wire.messages.some(message => message.role === 'system' &&
          message.content.includes(`${prefix} system`)));
        assert.equal(wire.tools.length, tools.length + ['read', 'write', 'edit', 'exec'].length);
      }
      const result = await post(rightPath + '/view', {include_session: ['B']});
      assert.doesNotMatch(JSON.stringify(result.sessions), /right result|Harness 内部提醒/);
      await assert.rejects(post(leftPath + '/view', {include_session: ['B']}), {code: 'not_found'});
      assert.deepEqual((await get('/api/v2/state')).running, []);
    } finally { await handle.close(); }
  });
}
