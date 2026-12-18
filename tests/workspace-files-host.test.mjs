import assert from 'node:assert/strict';
import {spawn, spawnSync} from 'node:child_process';
import {once} from 'node:events';
import {createServer} from 'node:http';
import {existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {createInterface} from 'node:readline';
import {fileURLToPath} from 'node:url';
import test from 'node:test';
import {Store} from '../src/infrastructure/store.mjs';
import {Ledger} from '../src/infrastructure/ledger.mjs';
import {SqliteDispatch} from '../src/infrastructure/sqlite-dispatch.mjs';

const root = realpathSync(fileURLToPath(new URL('../', import.meta.url)));
const limit = 256 * 1024;

test('Rust host workspace tools create nested source safely and enforce a common read/write/edit cap',
  {skip: process.platform === 'win32', timeout: 90_000}, async () => {
    const host = 'team-runtime-host';
    const worker = 'sqlite-manual-dispatch';
    for (const crate of [host, worker]) {
      const build = spawnSync(process.env.CARGO || join(process.env.HOME, '.cargo/bin/cargo'),
        ['build', '--offline', '--locked', '--manifest-path', `src/prototypes/${crate}/Cargo.toml`],
        {cwd: root, encoding: 'utf8', timeout: 35_000});
      assert.ifError(build.error);
      assert.equal(build.status, 0, build.stderr);
    }
    const binary = name => join(root, `src/prototypes/${name}/target/debug/teamharness-${name}`);
    const directory = mkdtempSync(join(root, 'tmp/workspace-files-host-'));
    const workspace = join(directory, 'root');
    const outside = join(directory, 'sibling');
    const file = join(directory, 'io.manual-dispatch-fixture.sqlite');
    let child, exited, timer, network;
    try {
      mkdirSync(workspace);
      mkdirSync(outside);
      const sentinel = join(outside, 'sentinel');
      writeFileSync(sentinel, 'outside');
      symlinkSync(outside, join(workspace, 'directory-link'));
      const store = new Store(file);
      try {
        store.put('fixture:rust-r4-recovery-team', 'fixture');
        store.put('control:run-generation', 7);
        store.put('conversation-permission', 'workspace-write');
        store.put('fixture:rust-r4-tool-policy:A', {tools: ['read', 'write', 'edit', 'bash', 'exec', 'list_directory']});
        new Ledger(store, {teamId: 'fixture', participants: ['A']});
        store.put('agent-library:A:1', {id: 'A', version: 1, profile: 'fixture', prompt: 'fixture'});
        new SqliteDispatch(store).enqueue(7, 'A', {prompt: 'file tools fixture'});
      } finally { store.close(); }
      const stat = lstatSync(workspace, {bigint: true});
      child = spawn(binary(host), [file, binary(worker), '--workspace-root', workspace,
        '--workspace-root-identity', `${stat.dev}:${stat.ino}`], {cwd: root});
      exited = once(child, 'close');
      let stderr = '';
      child.stderr.on('data', chunk => { stderr += chunk; });
      timer = setTimeout(() => child.kill(), 12_000);
      timer.unref();
      const lines = createInterface({input: child.stdout})[Symbol.asyncIterator]();
      async function frame(event) {
        while (true) {
          const next = await lines.next();
          assert(!next.done, `expected ${event}: ${stderr}`);
          const result = JSON.parse(next.value);
          if (result.event === event) return result;
        }
      }
      const {id} = await frame('started');
      const call = async (tool, args) => {
        child.stdin.write(`tool ${id} ${tool} ${JSON.stringify(args)}\n`);
        return frame('tool_result');
      };
      assert.equal((await call('exec', {command: '/bin/pwd', args: []})).error, 'tool_permission');
      assert.equal((await call('list_directory', {path: '.'})).error, 'tool_permission');
      assert.equal((await call('bash', {command: ' ', timeout: 1})).error, 'arguments');
      assert.equal((await call('bash', {command: 'pwd', args: []})).error, 'arguments');
      if (process.platform === 'darwin') {
        network = createServer((_request, reply) => reply.end('reachable'));
        network.listen(0, '127.0.0.1');
        await once(network, 'listening');
        const url = `http://127.0.0.1:${network.address().port}/`;
        assert.equal(await (await fetch(url)).text(), 'reachable');
        const command = 'set -e; mkdir shell-output; printf inside > shell-output/file; cat shell-output/file; ' +
          'if cat ../sibling/sentinel; then exit 90; fi; if printf nope > directory-link/sentinel; then exit 91; fi; ' +
          `if /usr/bin/curl -fsS ${url}; then exit 92; fi`;
        const confined = await call('bash', {command});
        assert.equal(confined.result?.exit, 0, JSON.stringify(confined));
        assert.equal(confined.result.stdout, 'inside');
        const listed = await call('bash', {command: 'ls -1 shell-output | head -1'});
        assert.equal(listed.result?.exit, 0, JSON.stringify(listed));
        assert.equal(listed.result.stdout.trim(), 'file');
        assert.equal(readFileSync(join(workspace, 'shell-output/file'), 'utf8'), 'inside');
        assert.equal(readFileSync(sentinel, 'utf8'), 'outside');
        const failed = await call('bash', {command: 'printf partial; exit 7'});
        assert.equal(failed.result?.exit, 7, JSON.stringify(failed));
        assert.equal(failed.result.stdout, 'partial');
      }
      const path = 'js/core/chess.js';
      assert.equal((await call('read', {path})).error, 'not_found');
      assert.equal((await call('read', {path: 'directory-link/sentinel'})).error, 'tool_permission');
      const content = 'unique-' + 'é'.repeat((limit - 8) / 2) + 'z';
      assert.equal(Buffer.byteLength(content), limit);
      assert.equal((await call('write', {path, content})).result?.bytes, limit);
      assert.equal((await call('read', {path})).result?.text, content);
      assert.equal((await call('edit', {path, old: 'unique', replacement: 'edited'})).result?.bytes, limit);
      assert.equal((await call('edit', {path, old: 'edited', replacement: 'too-large'})).error, 'output_limit');
      assert.equal(readFileSync(join(workspace, path), 'utf8'), content.replace('unique', 'edited'));
      assert.equal((await call('write', {path: 'oversize/sub/file', content: `${content}x`})).error, 'output_limit');
      assert(!existsSync(join(workspace, 'oversize')));
      assert.equal((await call('write', {path: '../sibling/new/file', content: 'x'})).error, 'path');
      assert.equal((await call('write', {path: 'directory-link/new/file', content: 'x'})).error, 'tool_permission');
      assert(!existsSync(join(outside, 'new')));
      assert.equal(readFileSync(sentinel, 'utf8'), 'outside');
      child.stdin.write('stop\n');
      await frame('stopped');
      child.stdin.end('quit\n');
      assert.deepEqual(await exited, [0, null], stderr);
    } finally {
      if (network) { network.closeAllConnections(); network.close(); }
      clearTimeout(timer);
      if (child && child.exitCode === null && child.signalCode === null) child.kill();
      if (exited) await exited.catch(() => {});
      rmSync(directory, {recursive: true, force: true});
    }
  });
