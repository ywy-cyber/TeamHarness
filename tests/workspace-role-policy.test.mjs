import assert from 'node:assert/strict';
import {open} from 'node:fs/promises';
import test from 'node:test';
import {createWorkspaceRolePolicy} from '../src/application/workspace-role-policy.mjs';

const scope = Object.freeze({conversationId: 'session', memberId: 'A', filename: 'role.md',
  profileId: 'local', providerId: 'provider', model: 'model', endpoint: 'https://example.invalid/v1',
  purpose: 'workspace-role-prompt'});
const denied = {code: 'workspace_role_denied'};

function fixture() {
  let time = 0;
  const policy = createWorkspaceRolePolicy({now: () => time, offerMs: 10, idleMs: 20});
  const input = {held: {}, scope};
  return {policy, input, advance: amount => { time += amount; }};
}

test('confirmation binds the live object, not another open of the same directory', async () => {
  const {policy} = fixture();
  const held = await open('.', 'r');
  try {
    const reopened = await open('.', 'r');
    try {
      const metadata = await held.stat();
      const other = await reopened.stat();
      assert.deepEqual([metadata.dev, metadata.ino], [other.dev, other.ino]);
      const offer = policy.offer({held, scope});
      assert.throws(() => policy.confirm({...offer}, {held, scope}), denied);
      assert.throws(() => policy.confirm(offer, {held: reopened, scope}), denied);
      assert.throws(() => policy.confirm(offer, {held, scope}), denied);
      const fresh = policy.offer({held, scope});
      policy.confirm(fresh, {held, scope});
      assert.throws(() => policy.confirm(fresh, {held, scope}), denied);
      assert.throws(() => policy.checkout({held: reopened, scope}), denied);
      assert.ok(policy.checkout({held, scope}));
    } finally {
      await reopened.close();
    }
  } finally {
    await held.close();
  }
});

test('scope snapshot prevents all cross-scope uses and rejects path-like filenames', () => {
  const {policy, input} = fixture();
  for (const filename of ['../role.md', 'sub/role.md', '..\\role.md', '.env.md', 'role.txt', 'role.md\n']) {
    assert.throws(() => policy.offer({...input, scope: {...scope, filename}}), denied);
  }
  const mutable = {...scope};
  const offer = policy.offer({...input, scope: mutable});
  assert.throws(() => policy.offer(input), denied);
  mutable.memberId = 'B';
  assert.equal(offer.scope.memberId, 'A');
  assert.throws(() => policy.confirm(offer, {...input, scope: mutable}), denied);
  policy.confirm(policy.offer(input), input);
  const epoch = policy.checkout(input);
  for (const field of Object.keys(scope)) {
    const wrong = {...input, scope: {...scope, [field]: 'another'}};
    assert.throws(() => policy.checkout(wrong), denied);
    assert.throws(() => policy.assertCurrent(epoch, wrong), denied);
  }
  policy.assertCurrent(epoch, input);
});

test('expiry is exact, only checkout renews idle time, and sweep releases stale policy slots', () => {
  const {policy, input, advance} = fixture();
  const expired = policy.offer(input);
  advance(10);
  assert.throws(() => policy.confirm(expired, input), denied);
  policy.confirm(policy.offer(input), input);
  advance(19);
  const epoch = policy.checkout(input);
  advance(19);
  policy.assertCurrent(epoch, input);
  advance(1);
  assert.equal(policy.sweep(), 'empty');
  assert.throws(() => policy.assertCurrent(epoch, input), denied);
  assert.equal(policy.sweep(), 'empty');
  assert.ok(policy.offer(input));
});

test('revocation, a new grant, another policy instance and a backwards clock reject stale capabilities', () => {
  const {policy, input, advance} = fixture();
  const revokedOffer = policy.offer(input);
  policy.revoke();
  assert.throws(() => policy.confirm(revokedOffer, input), denied);
  policy.confirm(policy.offer(input), input);
  const epoch = policy.checkout(input);
  policy.revoke();
  assert.throws(() => policy.assertCurrent(epoch, input), denied);
  policy.confirm(policy.offer(input), input);
  assert.throws(() => policy.assertCurrent(epoch, input), denied);
  const current = policy.checkout(input);
  const restarted = fixture().policy;
  assert.throws(() => restarted.checkout(input), denied);
  restarted.confirm(restarted.offer(input), input);
  assert.throws(() => restarted.assertCurrent(current, input), denied);
  advance(-1);
  assert.throws(() => policy.assertCurrent(current, input), denied);
  advance(1);
  assert.equal(policy.sweep(), 'empty');
});
