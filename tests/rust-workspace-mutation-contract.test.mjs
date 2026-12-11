import assert from 'node:assert/strict';
import {mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import test from 'node:test';
import {toolDispatch} from '../src/infrastructure/tools.mjs';

const scratch = await realpath(new URL('../tmp/', import.meta.url));

async function fixture(context, tools = ['write', 'edit'], beforeInvoke) {
  const directory = await mkdtemp(join(scratch, 'workspace-mutation-'));
  context.after(() => rm(directory, {recursive: true, force: true}));
  const workspace = join(directory, 'root');
  const outside = join(directory, 'sibling');
  await Promise.all([mkdir(workspace), mkdir(outside)]);
  const {dispatch} = toolDispatch({workspace, tools, timeout_ms: 2000}, [], {beforeInvoke});
  return {workspace, outside, call: async (name, args, signal) => {
    const reply = await dispatch(name, 'contract', args, signal);
    assert.deepEqual(JSON.parse(reply.content[0].text), reply.details);
    return reply.details;
  }};
}

function accepted(result, value) {
  assert.deepEqual(result, {ok: true, result: JSON.stringify(value), truncated: false});
}

function rejected(result, code, message) {
  assert.deepEqual(result, {ok: false, stopped: false, unknown: false, error: {code, message}});
}

test('write creates, truncates on overwrite, and counts UTF-8 bytes at the limit', async context => {
  const {workspace, call} = await fixture(context);
  await mkdir(join(workspace, 'sub'));
  const path = 'sub/file.txt';
  const file = join(workspace, path);
  const limit = 'é'.repeat(10_000);
  accepted(await call('write', {path, content: limit}), {path, bytes: 20_000});
  assert.equal(await readFile(file, 'utf8'), limit);
  rejected(await call('write', {path, content: `${limit}x`}), 'output_limit', '写入超过限长');
  assert.equal(await readFile(file, 'utf8'), limit);
  accepted(await call('write', {path, content: '好'}), {path, bytes: 3});
  assert.deepEqual(await readFile(file), Buffer.from('好'));
  accepted(await call('write', {path, content: ''}), {path, bytes: 0});
  assert.equal((await readFile(file)).length, 0);
});

test('edit requires exactly one match and preserves the file on an invalid or oversized edit', async context => {
  const {workspace, call} = await fixture(context);
  const path = 'file.txt';
  const file = join(workspace, path);
  const original = '前缀 abc abc 后缀';
  await writeFile(file, original);
  for (const [old, code, message] of [
    ['', 'edit', 'old不能为空'],
    ['missing', 'edit_mismatch', '旧内容不存在或不唯一；未覆盖'],
    ['abc', 'edit_mismatch', '旧内容不存在或不唯一；未覆盖'],
  ]) {
    rejected(await call('edit', {path, old, replacement: 'changed'}), code, message);
    assert.equal(await readFile(file, 'utf8'), original);
  }
  rejected(await call('edit', {path, old: original, replacement: '字'.repeat(6_667)}), 'output_limit', '编辑后超过限长');
  assert.equal(await readFile(file, 'utf8'), original);
  accepted(await call('edit', {path, old: 'abc abc', replacement: '[$&]-$&'}), {path, changed: true});
  assert.equal(await readFile(file, 'utf8'), '前缀 [abc abc]-abc abc 后缀');
  const oversized = 'x'.repeat(20_001);
  await writeFile(file, oversized);
  rejected(await call('edit', {path, old: oversized, replacement: ''}), 'output_limit', '待编辑文件超过限长');
  assert.equal(await readFile(file, 'utf8'), oversized);
});

test('both tools reject static out-of-root and symlink paths without touching either tree', async context => {
  const {workspace, outside, call} = await fixture(context);
  const outsideFile = join(outside, 'outside.txt');
  await writeFile(outsideFile, 'sentinel');
  await symlink(outsideFile, join(workspace, 'leaf'));
  await symlink(outside, join(workspace, 'parent'));
  for (const [path, code, message] of [
    ['', 'path', '路径不能为空'],
    ['a'.repeat(4097), 'path', '路径过长'],
    ['../sibling/outside.txt', 'path_escape', '路径越出授权工作区'],
    [outsideFile, 'path_escape', '路径越出授权工作区'],
    ['leaf', 'symlink', '拒绝符号链接路径'],
    ['parent/outside.txt', 'symlink', '拒绝符号链接路径'],
    ['parent/new.txt', 'symlink', '拒绝符号链接路径'],
  ]) {
    rejected(await call('write', {path, content: 'replacement'}), code, message);
    rejected(await call('edit', {path, old: 'sentinel', replacement: 'replacement'}), code, message);
    assert.equal(await readFile(outsideFile, 'utf8'), 'sentinel');
    assert.deepEqual(await readdir(outside), ['outside.txt']);
    assert.deepEqual((await readdir(workspace)).sort(), ['leaf', 'parent']);
  }
});

test('missing grant and pre-aborted calls cannot create or overwrite a file', async context => {
  const ungranted = await fixture(context, []);
  const granted = await fixture(context);
  const path = 'sentinel.txt';
  const reason = new Error('stale generation');
  const signal = AbortSignal.abort(reason);
  for (const scope of [ungranted, granted]) await writeFile(join(scope.workspace, path), 'sentinel');
  for (const [name, payload] of [
    ['write', {content: 'altered'}], ['edit', {old: 'sentinel', replacement: 'altered'}],
  ]) {
    await assert.rejects(ungranted.call(name, {path, ...payload}), {code: 'permission'});
    await assert.rejects(granted.call(name, {path, ...payload}, signal), error => error === reason);
  }
  await assert.rejects(granted.call('write', {path: 'new.txt', content: 'altered'}, signal), error => error === reason);
  for (const {workspace} of [ungranted, granted]) {
    assert.deepEqual(await readdir(workspace), [path]);
    assert.equal(await readFile(join(workspace, path), 'utf8'), 'sentinel');
  }
});

test('the dispatch guard rejects a formerly authorized edit and write without changing files', async context => {
  let current = true;
  const reason = new Error('dispatch no longer current');
  const {workspace, call} = await fixture(context, ['write', 'edit'], () => { if (!current) throw reason; });
  const path = 'before.txt';
  accepted(await call('write', {path, content: 'before'}), {path, bytes: 6});
  current = false;
  await assert.rejects(call('edit', {path, old: 'before', replacement: 'after'}), error => error === reason);
  await assert.rejects(call('write', {path: 'after.txt', content: 'after'}), error => error === reason);
  assert.deepEqual(await readdir(workspace), [path]);
  assert.equal(await readFile(join(workspace, path), 'utf8'), 'before');
});
