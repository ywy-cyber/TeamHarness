import assert from 'node:assert/strict';
import fs from 'node:fs';
import {atomicWriteFileSync} from '../src/infrastructure/atomic-file.mjs';
import {existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import {ConversationApplication} from '../src/application/conversations.mjs';
import {config, loadProfiles} from '../src/infrastructure/config.mjs';
import {ledgerTools} from '../src/application/ledger-tools.mjs';
import {Store} from '../src/infrastructure/store.mjs';
import {callReply, reply} from './accept.mjs';

const BASE = '/api/v2/conversations';

export async function conversationTests(stage, test, settings, directory, root) {
  if (!['all', 'conversations'].includes(stage)) return;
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
    return {app, get: endpoint => app.dispatch('GET', endpoint),
      post: (endpoint, body) => app.dispatch('POST', endpoint, body),
      async close() {
        await app.waitForTeamWork();
        app.closeConversations();
        store.close();
      }};
  };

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
    const profile = {...settings, workspace, tools: ['team_event', 'review_item', 'write', 'unregistered_fixture']};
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
      if (input === 'deny native') return callReply('team_event',
        {action: 'create', title: 'must not exist'}, 'settings-denied-native');
      if (input === 'deny basic') return callReply('write',
        {path: 'must-not-exist.txt', content: 'denied'}, 'settings-denied-basic');
      if (input === 'empty send' && !wire.messages.some(message => message.role === 'tool')) {
        return callReply('send_message_to_team_member',
          {action: 'send', targets: ['B'], text: 'send with only core'}, 'settings-send');
      }
      if (input === 'revoke in flight') {
        revocationStarted.resolve();
        await releaseRevocation.promise;
        return callReply('team_event',
          {action: 'create', kind: 'item', title: 'must not be written after revoke'}, 'settings-revoked');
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
      const core = ['broadcast_to_team', 'send_message_to_team_member', 'reply_message', 'handoff', 'stop_working'];
      const readonlyProjection = value => ({tools: value.tools, available_tools: value.available_tools,
        core_tools: value.core_tools, agents_md: value.agents_md, defaults: value.defaults});
      assert.deepEqual(readonlyProjection(defaults), {tools: ['team_event', 'review_item', 'write'],
        available_tools: ['team_event', 'review_item'], core_tools: core,
        agents_md: 'workspace instructions marker',
        defaults: {tools: ['team_event', 'review_item', 'write'], agents_md: 'workspace instructions marker'}});
      // P6 契约字段：可写性、可用性、生效/授权工具、权限档位。
      assert.equal(defaults.writable, true);
      assert.equal(defaults.availability, 'configured');
      assert.equal(defaults.writable_reason, null);
      assert.equal(defaults.permission_mode, 'legacy');
      assert.deepEqual(defaults.active_tools, ['team_event', 'review_item', 'write']);
      assert.deepEqual(defaults.granted_tools, ['team_event', 'review_item']);
      for (const tools of [['view'], ['unregistered_fixture'], ['stop_working'], ['write', 'write']]) {
        await assert.rejects(patch(left, 'A', {tools}), {code: 'permission'});
      }
      await assert.rejects(patch(left, 'A', {agents_md: 42}), {code: 'instructions'});
      await assert.rejects(patch(right, 'B', {tools: []}), {code: 'not_found'});
      assert.deepEqual(await handle.get(endpoint(left, 'A')), defaults);
      await patch(left, 'A', {tools: [], agents_md: 'custom instructions marker'});
      await patch(right, 'A', {tools: ['review_item']});
      await patch('default', 'A', {tools: ['write']});
      await handle.close();
      handle = fixture('agent-config', transport, configuration);
      assert.deepEqual((await handle.get(endpoint(left, 'A'))).tools, []);
      assert.equal((await handle.get(endpoint(left, 'A'))).agents_md, 'custom instructions marker');
      assert.deepEqual((await handle.get(endpoint(left, 'B'))).tools, ['view']);
      assert.deepEqual((await handle.get(endpoint(right, 'A'))).tools, ['review_item']);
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
      assert.deepEqual(enabledNames(calls.at(-1)), [...fixed, 'view'].sort());
      assert.match(calls.at(-1).messages[0].content, /workspace instructions marker/);
      assert.equal((await run(right, 'A', 'other session')).status, 'ended');
      assert.deepEqual(enabledNames(calls.at(-1)), [...fixed, 'review_item'].sort());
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
      assert.deepEqual(await patch(left, 'A', {tools: null}), defaults);
      await patch(left, 'A', {tools: ['team_event']});
      const revokingRun = run(left, 'A', 'revoke in flight');
      await Promise.race([revocationStarted.promise,
        revokingRun.then(() => assert.fail('revocation fixture did not reach provider'))]);
      try {
        assert(enabledNames(calls.at(-1)).includes('team_event'));
        await patch(left, 'A', {tools: []});
      } finally { releaseRevocation.resolve(); }
      assert.equal((await revokingRun).status, 'error');
      leftState = await handle.get(`${BASE}/${left}/state`);
      assert.deepEqual(leftState.events, []);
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
      const result = await handle.post(`${session}/run`, {agent: 'A', prompt: 'role example'});
      assert.equal(result.status, 'ended');
      assert.equal(wires.length, 2);
      for (const wire of wires) {
        // 版本统一取 Agent 库内最新版（A@1 → profile alpha），agent-role 的旧绑定不再参与解析。
        assert.equal(wire.model, 'fixture-model');
        assert(wire.tools.some(tool => tool.function.name === 'read'));
        assert(!wire.tools.some(tool => ['exec', 'write'].includes(tool.function.name)));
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

  await test('G24 只读档隔离并持久化，废止旧派发并阻止旧 API 的写工具', async () => {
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
    const readOnly = {mode: 'read-only', available_modes: ['read-only']};
    try {
      const {id} = await handle.post(BASE, {title: '独立权限', agents: ['A']});
      const sibling = `${BASE}/${id}`;
      assert.deepEqual(await handle.get(`${rootSession}/permission`), {...readOnly, mode: 'legacy'});
      for (const mode of ['legacy', 'workspace', 'full-access']) {
        await assert.rejects(patch(rootSession, {mode}), {code: 'permission'});
      }
      const legacy = await handle.post('/api/sessions', {allowed_tools: ['write']});
      const pending = handle.post(`${rootSession}/run`, {agent: 'A', prompt: 'pending write'});
      await Promise.race([started.promise, pending.then(() => assert.fail('未进入旧派发'))]);
      assert(offers.get('pending write').includes('write'));
      assert.deepEqual(await patch(rootSession, {mode: 'read-only'}), readOnly);
      release.resolve();
      assert.equal((await pending).status, 'interrupted');
      assert.deepEqual(await handle.get(`${sibling}/permission`), {...readOnly, mode: 'legacy'});
      assert.equal((await handle.post('/api/sessions/' + legacy.id + '/prompt', {prompt: 'legacy write'})).status, 'error');
      assert(!offers.get('legacy write').includes('write'));
      assert.equal(existsSync(path.join(workspace, 'blocked.txt')), false);
      const configured = await handle.get(`${rootSession}/agents/A/settings`);
      assert(configured.tools.includes('read'));
      for (const name of ['write', 'edit', 'exec', 'bash']) assert(!configured.tools.includes(name));
      await assert.rejects(handle.app.dispatch('PATCH', `${rootSession}/agents/A/settings`, {tools: ['write']}),
        {code: 'permission'});
      await handle.close();
      handle = fixture('permission-mode', transport, configuration);
      assert.deepEqual(await handle.get(`${rootSession}/permission`), readOnly);
      assert.equal((await handle.post(`${rootSession}/run`, {agent: 'A', prompt: 'collaborate'})).status, 'ended');
      assert(offers.get('collaborate').includes('stop_working'));
      assert(!offers.get('collaborate').includes('exec'));
    } finally {
      release.resolve();
      await handle.close();
    }
  });

  await test('G19 不暴露或执行新增目录工具，也不扩大旧 read 授权', async () => {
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
      assert.deepEqual(effective.tools, []);
      assert.deepEqual(effective.available_tools, []);
      for (const name of ['read', ...disabled, 'exec', 'write', 'edit']) {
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

  await test('会话设置：预设收紧后，旧选择按当前上限过滤且固定信道可用', async () => {
    const profile = {...settings, tools: ['view', 'read']};
    const configuration = {profiles: {record: profile, alpha: profile, beta: profile}};
    const requests = [];
    const transport = async (url, request) => {
      const wire = JSON.parse(request.body);
      requests.push(wire);
      const input = wire.messages.filter(message => message.role === 'user').at(-1).content;
      if (input === 'try retired tool') return callReply('view', {query: 'denied'}, 'retired-view');
      if (!wire.messages.some(message => message.role === 'tool')) {
        return callReply('broadcast_to_team', {text: 'still connected', audience: 'user'}, 'core-broadcast');
      }
      return callReply('stop_working', {action: 'stop', reason: '完成'}, 'core-stop');
    };
    let handle = fixture('agent-narrowed-preset', transport, configuration);
    try {
      const {id} = await handle.post(BASE, {title: '工具预设变更', agents: ['A']});
      const session = `${BASE}/${id}`;
      const endpoint = `${session}/agents/A/settings`;
      const patch = body => handle.app.dispatch('PATCH', endpoint, body);
      const {store} = handle.app.conversationApps.get(id);
      store.put('agent-settings:A', {tools: ['view', 'read']});
      assert.deepEqual((await handle.get(endpoint)).tools, ['view', 'read']);
      await handle.close();
      const tightened = {...profile, tools: ['team_event']};
      handle = fixture('agent-narrowed-preset', transport,
        {profiles: {...configuration.profiles, alpha: tightened}});
      const current = await handle.get(endpoint);
      assert.deepEqual(current.tools, []);
      assert.deepEqual(current.defaults.tools, ['team_event']);
      await assert.rejects(patch({tools: ['view']}), {code: 'permission'});
      const run = await handle.post(`${session}/run`, {agent: 'A', prompt: 'use only fixed tools'});
      assert.equal(run.status, 'ended');
      assert.equal(requests.length, 2);
      const state = await handle.get(`${session}/state`);
      assert.deepEqual(state.messages.map(message => message.body), ['still connected']);
      assert.equal(state.agents[0].state, 'idle');
      const denied = await handle.post(`${session}/run`, {agent: 'A', prompt: 'try retired tool'});
      assert.equal(denied.status, 'error');
      assert.equal(requests.length, 3);
      for (const wire of requests) {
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
      assert.deepEqual(catalog.presets.find(preset => preset.id === 'A').tools, tools);
      const effective = await handle.get(endpoint);
      assert.deepEqual(effective.tools, ['view']);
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
      for (const names of calls) assert.deepEqual(names.sort(), [...effective.core_tools, 'view'].sort());
    } finally { await handle.close(); }
  });

  await test('会话：成员取自 Agent 库，只能创建空白队伍，不创建任务或运行模型', async () => {
    const {get, post, close} = fixture('conversation-create');
    try {
      const catalog = await get(BASE);
      assert.deepEqual(catalog.sessions.map(session => session.id), ['default']);
      assert.deepEqual(catalog.presets.find(preset => preset.id === 'B'),
        {id: 'B', profile: 'beta', model: 'beta-fixture', tools, network: false, run_status: 'offline'});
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
      assert.deepEqual(await get(`${BASE}/default/state`), legacy);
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
        assert.equal(wire.tools.length, tools.length);
      }
      const result = await post(rightPath + '/view', {include_session: ['B']});
      assert.doesNotMatch(JSON.stringify(result.sessions), /right result|Harness 内部提醒/);
      await assert.rejects(post(leftPath + '/view', {include_session: ['B']}), {code: 'not_found'});
      assert.deepEqual((await get('/api/v2/state')).running, []);
    } finally { await handle.close(); }
  });
}
