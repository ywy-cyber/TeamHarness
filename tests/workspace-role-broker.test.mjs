import assert from 'node:assert/strict';
import {mkdtemp, mkdir, open, rename, rm, writeFile} from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import {setTimeout as sleep} from 'node:timers/promises';
import {createWorkspaceRoleBroker} from '../src/application/workspace-role-broker.mjs';

const scope = Object.freeze({conversationId: 'session', memberId: 'A', filename: 'role.md',
  profileId: 'approved', providerId: 'provider', model: 'model', endpoint: 'https://example.invalid/v1',
  purpose: 'workspace-role-prompt'});
const denied = {code: 'workspace_role_denied'};

async function fixture(run) {
  const binary = process.env.ROOT_MARKDOWN_HELPER;
  assert(binary, 'Set ROOT_MARKDOWN_HELPER to the absolute path of the offline G27 build');
  const directory = await mkdtemp(path.resolve('tmp/g32-fixture-'));
  const root = path.join(directory, 'root');
  const brokers = [];
  const anchors = [];
  try {
    await mkdir(root);
    await writeFile(path.join(root, scope.filename), '# held');
    await run({directory, root, async broker(options) {
      const broker = createWorkspaceRoleBroker({binary, ...options});
      brokers.push(broker);
      await broker.operator.setBinding(scope);
      return broker;
    }, async anchor() {
      const anchor = await open(root);
      anchors.push(anchor);
      return anchor;
    }});
  } finally {
    await Promise.all(brokers.map(broker => broker.operator.close()));
    await Promise.all(anchors.map(anchor => anchor.close()));
    await rm(directory, {recursive: true});
  }
}

async function automaticallyClosed(anchor) {
  const deadline = performance.now() + 3000;
  while (anchor.fd !== -1 && performance.now() < deadline) await sleep(10);
  assert.equal(anchor.fd, -1, 'broker must close the parent FD after the helper exits, without a new API call');
}

test('exposes only local operator capability; confirms held root after path replacement; restart starts empty', async () => {
  await fixture(async ({directory, root, broker, anchor}) => {
    const first = await broker();
    const held = await anchor();
    const offer = await first.operator.prepare(held);
    await assert.rejects(first.reader.read(scope), denied);
    await assert.rejects(first.operator.confirm({...offer}), denied);
    await rename(root, path.join(directory, 'held'));
    await mkdir(root);
    await writeFile(path.join(root, scope.filename), '# replacement');
    await first.operator.confirm(offer);
    await assert.rejects(first.operator.confirm(offer), denied);
    const {content, receipt} = await first.reader.read(scope);
    assert.equal(content, '# held');
    first.reader.assertCurrent(receipt, scope);
    await first.operator.close();
    assert.equal(held.fd, -1);
    assert.throws(() => first.reader.assertCurrent(receipt, scope), denied);

    const restarted = await broker();
    await assert.rejects(restarted.operator.confirm(offer), denied);
    await assert.rejects(restarted.reader.read(scope), denied);
    const newOffer = await restarted.operator.prepare(await anchor());
    await restarted.operator.confirm(newOffer);
    assert.throws(() => restarted.reader.assertCurrent(receipt, scope), denied);
    assert.equal((await restarted.reader.read(scope)).content, '# replacement');
  });
});

test('real helper offer and active grant are reaped automatically without access', async () => {
  await fixture(async ({broker, anchor}) => {
    const pending = await broker({offerMs: 35});
    const pendingAnchor = await anchor();
    const expired = await pending.operator.prepare(pendingAnchor);
    await automaticallyClosed(pendingAnchor);
    await assert.rejects(pending.operator.confirm(expired), denied);

    const active = await broker({idleMs: 100});
    const activeAnchor = await anchor();
    await active.operator.confirm(await active.operator.prepare(activeAnchor));
    const {receipt} = await active.reader.read(scope);
    await automaticallyClosed(activeAnchor);
    assert.throws(() => active.reader.assertCurrent(receipt, scope), denied);
    await assert.rejects(active.reader.read(scope), denied);
  });
});

test('revocation beats a real in-flight read, and scope changes or owner exit retire the child', async () => {
  await fixture(async ({broker, anchor}) => {
    for (const field of ['conversationId', 'memberId', 'filename', 'providerId']) {
      const current = await broker();
      const held = await anchor();
      await current.operator.confirm(await current.operator.prepare(held));
      const {receipt} = await current.reader.read(scope);
      const reading = current.reader.read(scope);
      const cutover = current.operator.setBinding({...scope, [field]: 'new'});
      assert.throws(() => current.reader.assertCurrent(receipt, scope), denied);
      await assert.rejects(reading, {code: 'closed'});
      await cutover;
      assert.equal(held.fd, -1);
      await assert.rejects(current.reader.read(scope), denied);
    }
    const shutdown = new AbortController();
    const current = await broker({shutdown: shutdown.signal});
    const held = await anchor();
    await current.operator.confirm(await current.operator.prepare(held));
    shutdown.abort();
    await assert.rejects(current.reader.read(scope), denied);
    await automaticallyClosed(held);
    assert.throws(() => current.operator.setBinding(scope), denied);
  });
});
