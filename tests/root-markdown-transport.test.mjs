import assert from 'node:assert/strict';
import {mkdtemp, open, rename, rm, mkdir, writeFile} from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import {createRoleReadHost} from '../src/prototypes/root-markdown-host/index.mjs';
import {startRoleReadTransport} from '../src/prototypes/root-markdown-transport/index.mjs';

const scope = {sessionId: 'fixture', memberId: 'A', bindingId: 'role', generation: 3};

async function fixture(run) {
  const directory = await mkdtemp(path.resolve('tmp/g29-fixture-'));
  const root = path.join(directory, 'root');
  await mkdir(root);
  const anchor = await open(root);
  const channels = [];
  try {
    await run({directory, root, start(binary, timeoutMs) {
      const channel = startRoleReadTransport({binary, directoryFd: anchor.fd, timeoutMs});
      channels.push(channel);
      return channel;
    }});
  } finally {
    for (const channel of channels) channel.close();
    await Promise.all(channels.map(channel => channel.exited));
    await anchor.close();
    await rm(directory, {recursive: true});
  }
}

test('G28 reads via the real G27 helper only after explicit confirmation and through the inherited root', async () => {
  assert(process.env.ROOT_MARKDOWN_HELPER, 'Set ROOT_MARKDOWN_HELPER to the offline G27 build');
  await fixture(async ({directory, root, start}) => {
    await writeFile(path.join(root, 'role.md'), '# held root');
    const channel = start(process.env.ROOT_MARKDOWN_HELPER);
    await assert.rejects(channel.read(), {code: 'invalid_state'});
    const offer = await channel.prepare({relativeRoot: '.', filename: 'role.md'});
    assert.deepEqual(Object.keys(offer).sort(), ['device', 'filename', 'inode']);
    await assert.rejects(channel.confirm({...offer}), {code: 'offer_mismatch'});
    await assert.rejects(channel.read(), {code: 'invalid_state'});
    await rename(root, path.join(directory, 'held'));
    await mkdir(root);
    await writeFile(path.join(root, 'role.md'), '# replacement');
    await channel.confirm(offer);
    const host = createRoleReadHost({scope, transport: channel});
    await assert.rejects(host.read({...scope, generation: 4}), {code: 'scope_mismatch'});
    assert.equal(await host.read(scope), '# held root');
    host.revoke();
    await channel.exited;
    await assert.rejects(host.read(scope), {code: 'revoked'});
    const replacement = start(process.env.ROOT_MARKDOWN_HELPER);
    await assert.rejects(replacement.confirm(offer), {code: 'invalid_state'});
    await assert.rejects(replacement.read(), {code: 'invalid_state'});
  });
});

test('oversized and compound response frames are rejected before delivery, and exit seals the channel', async () => {
  await fixture(async ({directory, start}) => {
    for (const [name, body, code] of [
      ['oversized', 'process.stdout.write(Buffer.alloc(192000, 120))', 'invalid_frame'],
      ['compound', `process.stdout.write('{}\\n{}\\n')`, 'invalid_frame'],
      ['exit', 'process.exit(2)', 'channel_lost'],
      ['hung', '', 'request_timeout'],
    ]) {
      const binary = path.join(directory, name);
      await writeFile(binary, `#!${process.execPath}\nprocess.stdin.once('data', () => {${body}});\nprocess.stdin.resume();`, {mode: 0o700});
      const channel = start(binary, name === 'hung' ? 100 : 2000);
      await assert.rejects(channel.prepare({relativeRoot: '.', filename: 'role.md'}), {code});
      await channel.exited;
      assert(channel.closed.aborted);
      await assert.rejects(channel.read(), {code: 'invalid_state'});
    }
  });
});
