import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {closeSync, constants, mkdirSync, mkdtempSync, openSync, renameSync, rmSync, symlinkSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import {createInterface} from 'node:readline';
import test from 'node:test';

const binary = path.resolve(process.env.ROOT_MARKDOWN_HELPER);
const fixturePath = path.resolve(process.env.ROOT_MARKDOWN_TEST_DIR);

function fixture(context) {
  const directory = mkdtempSync(path.join(fixturePath, 'helper-'));
  context.after(() => rmSync(directory, {recursive: true, force: true}));
  return directory;
}

function launch(context, anchor, inherit = true) {
  const fd = inherit ? openSync(anchor, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_DIRECTORY) : undefined;
  let child;
  try {
    child = spawn(binary, [], {shell: false, env: {}, stdio: ['pipe', 'pipe', 'ignore', fd ?? 'ignore']});
  } finally { if (fd !== undefined) closeSync(fd); }
  const exited = once(child, 'close');
  const output = createInterface({input: child.stdout})[Symbol.asyncIterator]();
  context.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await exited;
  });
  return {child, output, exited, async send(body) {
    child.stdin.write(JSON.stringify(body) + '\n');
    const response = await output.next();
    assert(!response.done);
    return JSON.parse(response.value);
  }};
}

const prepared = filename => ({op: 'prepare_grant', relative_root: 'parent/work', filename});
const denied = error => ({ok: false, error});

test('held root survives ancestor replacement; fixed file; revoke and restart reject old grant', {timeout: 5000}, async context => {
  const directory = fixture(context);
  const parent = path.join(directory, 'parent');
  const root = path.join(parent, 'work');
  mkdirSync(root, {recursive: true});
  writeFileSync(path.join(root, 'role.md'), 'authorized');
  writeFileSync(path.join(root, 'other.md'), 'not authorized');
  const first = launch(context, directory);
  const offer = await first.send(prepared('role.md'));
  assert(offer.ok);
  const {token, device, inode} = offer.data;
  assert.match(token, /^[0-9a-f]{64}$/);
  assert.match(device, /^\d+$/);
  assert.match(inode, /^\d+$/);
  assert.deepEqual(await first.send({op: 'read', token}), denied('grant_denied'));
  renameSync(parent, path.join(directory, 'moved'));
  mkdirSync(root, {recursive: true});
  writeFileSync(path.join(root, 'role.md'), 'replacement');
  assert.equal((await first.send({op: 'confirm_grant', token})).ok, true);
  assert.deepEqual(await first.send({op: 'read', token, filename: 'other.md'}), denied('invalid_request'));
  assert.equal((await first.send({op: 'read', token})).data.content, 'authorized');
  assert.equal((await first.send({op: 'revoke', token})).ok, true);
  assert.deepEqual(await first.send({op: 'read', token}), denied('grant_denied'));
  const live = (await first.send(prepared('role.md'))).data.token;
  assert.equal((await first.send({op: 'confirm_grant', token: live})).ok, true);
  first.child.stdin.end();
  assert.deepEqual(await first.exited, [0, null]);
  const restarted = launch(context, directory);
  for (const stale of [token, live]) {
    assert.deepEqual(await restarted.send({op: 'read', token: stale}), denied('grant_denied'));
    assert.deepEqual(await restarted.send({op: 'confirm_grant', token: stale}), denied('grant_denied'));
  }
  const newOffer = (await restarted.send(prepared('role.md'))).data;
  assert.notEqual(newOffer.token, live);
  assert.deepEqual(await restarted.send({op: 'read', token: newOffer.token}), denied('grant_denied'));
});

test('rejects invalid anchor, traversal, symlink and oversized frames/content', {timeout: 5000}, async context => {
  const directory = fixture(context);
  assert.notEqual((await launch(context, directory, false).exited)[0], 0);
  const root = path.join(directory, 'parent/work');
  mkdirSync(root, {recursive: true});
  symlinkSync(root, path.join(directory, 'alias'));
  const helper = launch(context, directory);
  for (const relative_root of ['../', '/parent/work', 'parent//work', 'alias']) {
    assert.deepEqual(await helper.send({...prepared('role.md'), relative_root}), denied('root_denied'));
  }
  assert.deepEqual(await helper.send(prepared('../other.md')), denied('invalid_filename'));
  const {token} = (await helper.send(prepared('role.md'))).data;
  assert.equal((await helper.send({op: 'confirm_grant', token})).ok, true);
  symlinkSync('other.md', path.join(root, 'role.md'));
  writeFileSync(path.join(root, 'other.md'), 'not authorized');
  assert.deepEqual(await helper.send({op: 'read', token}), denied('read_denied'));
  rmSync(path.join(root, 'role.md'));
  writeFileSync(path.join(root, 'role.md'), '\0'.repeat(30000));
  assert.equal((await helper.send({op: 'read', token})).data.content.length, 30000);
  writeFileSync(path.join(root, 'role.md'), 'x'.repeat(30001));
  assert.deepEqual(await helper.send({op: 'read', token}), denied('read_denied'));
  helper.child.stdin.write('x'.repeat(4097));
  assert.notEqual((await helper.exited)[0], 0);
  assert((await helper.output.next()).done);
});
