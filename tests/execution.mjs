import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {basicTools, ToolPool, objectSchema, toolDispatch} from '../src/infrastructure/tools.mjs';
import {runAgent} from '../src/application/agent.mjs';
import {Store} from '../src/infrastructure/store.mjs';
import {Runtime} from '../src/application/runtime.mjs';
import {reply, callReply} from './accept.mjs';

export async function executionTests(stage, test, settings, directory) {
  const allowed = {...settings, tools: ['read', 'write', 'edit', 'exec']};
  if (stage === 'P2' || stage === 'all') {
    await test('三档执行策略：只读拒写、工作区可写限根、完全访问跨根，旧权限失败关闭', async () => {
      const root = path.join(directory, 'permission-three-modes');
      const workspace = path.join(root, 'work');
      fs.mkdirSync(workspace, {recursive: true});
      fs.writeFileSync(path.join(root, 'outside.txt'), 'outside-fixture');
      const readonly = basicTools({...allowed, workspace, permission_mode: 'read-only'});
      assert.equal((await readonly.invoke('read', {path: '../outside.txt'})).error.code, 'path_escape');
      assert.equal((await readonly.invoke('write', {path: 'x', content: 'denied'})).error.code, 'permission');
      assert(!fs.existsSync(path.join(workspace, 'x')));
      const full = basicTools({...allowed, workspace, permission_mode: 'full-access'});
      assert.equal((await full.invoke('read', {path: '../outside.txt'})).ok, true);
      assert.equal((await full.invoke('write', {path: '../outside.txt', content: 'changed'})).ok, true);
      assert.equal(fs.readFileSync(path.join(root, 'outside.txt'), 'utf8'), 'changed');
      assert.equal((await full.invoke('read', {path: '../private.credentials.json'})).error.code, 'path');
      fs.linkSync(path.join(root, 'outside.txt'), path.join(workspace, 'linked.txt'));
      assert.equal((await full.invoke('read', {path: 'linked.txt'})).error.code, 'hardlink');
      assert.equal((await full.invoke('write', {path: 'linked.txt', content: 'bad'})).error.code, 'hardlink');
      assert.equal(fs.readFileSync(path.join(root, 'outside.txt'), 'utf8'), 'changed');
      const scoped = basicTools({...allowed, workspace, permission_mode: 'workspace-write'});
      assert.equal((await scoped.invoke('write', {path: 'inside.txt', content: 'scoped-ok'})).ok, true);
      assert.equal(fs.readFileSync(path.join(workspace, 'inside.txt'), 'utf8'), 'scoped-ok');
      assert.equal((await scoped.invoke('edit',
        {path: 'inside.txt', old: 'scoped-ok', replacement: 'scoped-edited'})).ok, true);
      assert.equal(JSON.parse((await scoped.invoke('read', {path: 'inside.txt'})).result).text, 'scoped-edited');
      const beforeEscape = fs.readFileSync(path.join(root, 'outside.txt'), 'utf8');
      assert.equal((await scoped.invoke('write', {path: '../outside.txt', content: 'escape'})).error.code, 'path_escape');
      assert.equal((await scoped.invoke('read', {path: '../outside.txt'})).error.code, 'path_escape');
      assert.equal(fs.readFileSync(path.join(root, 'outside.txt'), 'utf8'), beforeEscape);
      for (const mode of ['preset', 'unknown']) {
        const pool = basicTools({...allowed, workspace, permission_mode: mode});
        assert.equal((await pool.invoke('write', {path: 'not-created', content: 'denied'})).ok, false);
        assert(!fs.existsSync(path.join(workspace, 'not-created')));
      }
      const fullPool = basicTools({...allowed, workspace, permission_mode: 'full-access'});
      fs.writeFileSync(path.join(root, 'tokens.json'), '{"secret":"fixture"}');
      assert.equal((await fullPool.invoke('read', {path: '../tokens.json'})).error.code, 'path');
      assert.equal((await fullPool.invoke('write', {path: '../tokens.json', content: 'x'})).error.code, 'path');
      assert.equal(fs.readFileSync(path.join(root, 'tokens.json'), 'utf8'), '{"secret":"fixture"}');
      if (process.platform === 'win32') for (const requested of ['NUL', 'outside.txt:secret', '\\\\server\\share\\x']) {
        assert.equal((await full.invoke('read', {path: requested})).ok, false);
      }
    });
    await test('凭据正式文件及原子写入临时文件均拒绝工具读写', async () => {
      const isolated = path.join(directory, 'credential-tool-boundary');
      fs.mkdirSync(isolated);
      const pool = basicTools({...allowed, workspace: fs.realpathSync(isolated)});
      for (const filename of ['teamharness.credentials.json', 'teamharness.credentials.json.tmp',
        'teamharness.credentials.json.1234-abcd.tmp', 'TEAMHARNESS.CREDENTIALS.JSON.5678.TMP']) {
        fs.writeFileSync(path.join(isolated, filename), 'fixture-private-content');
        for (const [tool, args] of [
          ['read', {path: filename}],
          ['write', {path: filename, content: 'must not overwrite'}],
          ['edit', {path: filename, old: 'fixture', replacement: 'must not change'}],
        ]) {
          const result = await pool.invoke(tool, args);
          assert.equal(result.ok, false, `${tool} must reject ${filename}`);
          assert.equal(result.error.code, 'path');
        }
        assert.equal(fs.readFileSync(path.join(isolated, filename), 'utf8'), 'fixture-private-content');
      }
      fs.writeFileSync(path.join(isolated, 'ordinary.json'), '{}');
      assert.equal((await pool.invoke('read', {path: 'ordinary.json'})).ok, true);
    });

    await test('P2 参数先验、路径/链接越界、旧内容不匹配不覆盖', async () => {
      const pool = basicTools(allowed);
      assert.equal((await pool.invoke('write', {path: 'fixture.txt', content: 'old'})).ok, true);
      assert.equal((await pool.invoke('edit', {path: 'fixture.txt', old: 'missing', replacement: 'wrong'})).ok, false);
      assert.equal(fs.readFileSync(path.join(directory, 'fixture.txt'), 'utf8'), 'old');
      assert.equal((await pool.invoke('read', {path: '../README.md'})).error.code, 'path_escape');
      try {
        fs.symlinkSync(path.dirname(directory), path.join(directory, 'outside'));
        assert.equal((await pool.invoke('read', {path: 'outside/README.md'})).error.code, 'symlink');
      } catch (error) {
        // Windows 未开开发者模式时无法创建符号链接：EPERM/EACCES 视为平台限制跳过。
        if (!['EPERM', 'EACCES', 'UNKNOWN'].includes(error.code)) throw error;
      }
      let called = false;
      const custom = new ToolPool({...settings, tools: ['custom']});
      custom.register('custom', 'test', objectSchema({name: {type: 'string'}}), () => { called = true; });
      assert.equal((await custom.invoke('custom', {name: 42})).ok, false);
      assert.equal(called, false);
      const hanging = new ToolPool({...settings, timeout_ms: 10, tools: ['wait']});
      hanging.register('wait', 'test timeout', objectSchema({}), async () => new Promise(() => {}));
      const timeout = await hanging.invoke('wait', {});
      assert.equal(timeout.error.code, 'tool_timeout');
      assert.equal(timeout.unknown, true);
    });
    await test('P2 exec拒绝shell、非零失败、取消不写、输出限长', async () => {
      const pool = basicTools(allowed);
      // exec 只在 POSIX 启用（src/infrastructure/tools.mjs 在 win32 直接拒绝），Windows 跳过三条断言。
      if (process.platform !== 'win32') {
        assert.equal((await pool.invoke('exec', {command: '/bin/sh', args: ['-c', 'echo unsafe']})).ok, false);
        assert.equal((await pool.invoke('exec', {command: '/usr/bin/false', args: []})).ok, false);
        assert.equal((await pool.invoke('exec', {command: '/bin/echo', args: ['ok']})).ok, true);
      }
      const controller = new AbortController(); controller.abort();
      assert.equal((await pool.invoke('write', {path: 'cancelled.txt', content: 'x'}, {signal: controller.signal})).ok, false);
      assert(!fs.existsSync(path.join(directory, 'cancelled.txt')));
      fs.writeFileSync(path.join(directory, 'large.txt'), 'x'.repeat(30000));
      const result = await pool.invoke('read', {path: 'large.txt'});
      assert(result.result.length <= 20000);
      assert(result.truncated);
    });
    await test('G19 未注册的目录工具在显式 allowlist 中也不可执行', async () => {
      const names = ['list_directory', 'disk_usage'];
      const pool = basicTools({...settings, tools: names});
      assert.deepEqual(pool.agentTools(), []);
      for (const name of names) assert.equal((await pool.invoke(name, {path: '.'})).error.code, 'tool');
    });
    await test('G21 共用派发不扩权、拒绝 bash 和撤权后的调用', async () => {
      let nativeCalls = 0;
      const native = {name: 'native_fixture', execute: async () => ++nativeCalls};
      let revoked = false;
      const endpoint = toolDispatch({...settings, tools: ['read', 'bash', native.name]},
        [native, {...native, name: 'bash'}], {beforeInvoke: () => {
          if (revoked) throw new Error('revoked');
        }});
      assert.deepEqual(endpoint.tools.map(tool => tool.name), ['read', native.name]);
      await assert.rejects(endpoint.dispatch('write', 'denied', {path: 'g21-denied.txt', content: 'x'}), {code: 'permission'});
      await assert.rejects(endpoint.dispatch('bash', 'denied', {command: 'pwd'}), {code: 'permission'});
      assert.equal(await endpoint.dispatch(native.name, 'allowed', {}), 1);
      revoked = true;
      for (const tool of endpoint.tools) await assert.rejects(tool.execute('revoked', {path: 'fixture.txt'}), /revoked/);
      assert.equal(nativeCalls, 1);
      assert(!fs.existsSync(path.join(directory, 'g21-denied.txt')));
    });
    await test('G21 共用派发允许独立调用重叠，运行取消和调用取消均封闸', async () => {
      const controller = new AbortController();
      const call = new AbortController();
      const entered = [];
      let release;
      const gate = new Promise(resolve => { release = resolve; });
      const parallel = {name: 'parallel_fixture', execute: async (id, args, signal) => {
        entered.push(id);
        await gate;
        signal.throwIfAborted();
        return id;
      }};
      const {tools: [write, tool]} = toolDispatch({...settings, tools: ['write', parallel.name]},
        [parallel], {signal: controller.signal});
      const first = tool.execute('first', {}, call.signal);
      const second = tool.execute('second', {});
      try {
        assert.deepEqual(entered, ['first', 'second']);
        call.abort();
      } finally { release(); }
      await assert.rejects(first, {name: 'AbortError'});
      assert.equal(await second, 'second');
      controller.abort();
      await assert.rejects(write.execute('cancelled', {path: 'g21-cancelled.txt', content: 'x'}), {name: 'AbortError'});
      assert(!fs.existsSync(path.join(directory, 'g21-cancelled.txt')));
    });
  }
  if (stage === 'P3' || stage === 'all') {
    await test('P3 Pi本地循环 read→edit→read→final，核对落盘结果', async () => {
      fs.writeFileSync(path.join(directory, 'loop.txt'), '2+2=5');
      const calls = [['read', {path: 'loop.txt'}], ['edit', {path: 'loop.txt', old: '5', replacement: '4'}],
        ['read', {path: 'loop.txt'}]];
      let index = 0;
      let wireTools;
      const result = await runAgent(allowed, '修正并核对fixture', {
        tools: basicTools(allowed).agentTools(), transport: async (url, request) => {
          wireTools = JSON.parse(request.body).tools;
          if (index < calls.length) {
            const [name, args] = calls[index++];
            return callReply(name, args, `call-${index}`);
          }
          return reply('已核对')();
        }});
      assert.equal(result.status, 'ended');
      assert(wireTools.some(tool => tool.function.name === 'read'));
      assert.equal(fs.readFileSync(path.join(directory, 'loop.txt'), 'utf8'), '2+2=4');
      assert.equal(result.messages.filter(message => message.role === 'toolResult').length, 3);
    });
    await test('P3 读失败停止、无限调用受max_turns限制、上下文显式停止', async () => {
      const failed = await runAgent(allowed, 'read', {tools: basicTools(allowed).agentTools(),
        transport: async () => callReply('read', {path: 'nonexistent'})});
      assert.equal(failed.status, 'error');
      let invalidCalls = 0;
      const invalid = await runAgent(allowed, 'bad args', {tools: basicTools(allowed).agentTools(),
        transport: async () => invalidCalls++ === 0 ?
          callReply('edit', {path: 'loop.txt', old: '4', new: '5'}) : reply('伪装成功')()});
      assert.equal(invalid.status, 'error');
      assert.equal(invalidCalls, 1);
      assert.equal(fs.readFileSync(path.join(directory, 'loop.txt'), 'utf8'), '2+2=4');
      const limited = await runAgent({...allowed, max_turns: 2}, 'loop', {tools: basicTools(allowed).agentTools(),
        transport: async () => callReply('read', {path: 'loop.txt'}, `id-${Math.random()}`)});
      assert.equal(limited.status, 'error');
      assert(limited.error.includes('turn_limit'));
      const context = await runAgent({...settings, max_context_chars: 10}, 'too long', {transport: reply()});
      assert.equal(context.status, 'error');
      assert(context.error.includes('context_limit'));
    });
  }
  if (stage === 'P4' || stage === 'all') {
    await test('P4 重开保留会话/工具证据且不重放写入，两会话隔离', async () => {
      const filename = path.join(directory, 'sessions.sqlite');
      let store = new Store(filename);
      store.put('conversation-permission', 'full-access');
      let runtime = new Runtime(store);
      const first = runtime.session(allowed);
      const second = runtime.session(settings);
      let index = 0;
      await runtime.prompt(first.id, 'write once', {transport: async () =>
        index++ === 0 ? callReply('write', {path: 'once.txt', content: 'one'}) : reply()()});
      store.close();
      fs.writeFileSync(path.join(directory, 'once.txt'), 'externally checked');
      store = new Store(filename); runtime = new Runtime(store);
      assert(runtime.view(first.id).messages.some(message => message.role === 'toolResult'));
      assert.equal(runtime.view(second.id).messages.length, 0);
      await runtime.prompt(first.id, 'new turn', {transport: reply()});
      assert.equal(fs.readFileSync(path.join(directory, 'once.txt'), 'utf8'), 'externally checked');
      const uncertain = runtime.get(second.id);
      uncertain.status = 'running'; uncertain.pendingTools = ['unknown-write'];
      store.put(`session:${second.id}`, uncertain);
      await assert.rejects(runtime.prompt(second.id, 'retry', {transport: reply()}), /未知操作/);
      assert.throws(() => runtime.reconcile(second.id, ''), /证据/);
      runtime.reconcile(second.id, '人工比对输出文件，未见写入；进程已停');
      assert.equal(runtime.get(second.id).status, 'idle');
      store.close();
    });
  }
}
