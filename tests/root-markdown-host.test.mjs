import assert from 'node:assert/strict';
import test from 'node:test';
import {createRoleReadHost} from '../src/prototypes/root-markdown-host/index.mjs';

const scope = {sessionId: 'session', memberId: 'member', bindingId: 'binding', generation: 7};

function fixture(options = {}) {
  const channel = new AbortController();
  const started = Promise.withResolvers();
  const reply = Promise.withResolvers();
  const counts = {reads: 0, closes: 0};
  const transport = {
    closed: channel.signal,
    read({signal}) {
      counts.reads++;
      started.resolve(signal);
      return reply.promise;
    },
    close() { counts.closes++; },
  };
  if (options.preclosed) channel.abort();
  const host = createRoleReadHost({scope: options.scope ?? scope, transport, timeoutMs: options.timeoutMs});
  return {host, channel, started, reply, counts};
}

test('only the pinned session, member, binding and generation can read', async () => {
  const mutable = {...scope};
  const {host, started, reply, counts} = fixture({scope: mutable});
  mutable.generation++;
  for (const mismatch of [{sessionId: 'other'}, {memberId: 'other'}, {bindingId: 'other'},
    {generation: 6}, {generation: 8}]) {
    await assert.rejects(host.read({...scope, ...mismatch}), {code: 'scope_mismatch'});
  }
  await assert.rejects(host.read({...scope, generation: '7'}), {code: 'invalid_scope'});
  assert.equal(counts.reads, 0);
  const read = host.read(scope);
  await started.promise;
  await assert.rejects(host.read(scope), {code: 'read_in_progress'});
  reply.resolve('# role');
  assert.equal(await read, '# role');
  host.revoke();
  assert.deepEqual(counts, {reads: 1, closes: 1});
});

for (const [scenario, code, interrupt] of [
  ['revocation', 'revoked', ({host}) => host.revoke()],
  ['helper crash', 'channel_lost', ({channel}) => channel.abort()],
  ['timeout', 'read_timeout', () => {}],
]) {
  test(`${scenario} denies pending and future reads even when transport ignores abort`, async () => {
    const current = fixture({timeoutMs: scenario === 'timeout' ? 15 : 1000});
    const {host, channel, started, reply, counts} = current;
    const read = host.read(scope);
    const denied = assert.rejects(read, {code});
    const signal = await started.promise;
    interrupt(current);
    await denied;
    assert(signal.aborted);
    reply.resolve('late private text');
    host.revoke();
    channel.abort();
    await assert.rejects(host.read(scope), {code});
    assert.deepEqual(counts, {reads: 1, closes: 1});
  });
}

test('revocation before dispatch and a preclosed channel do not reach transport', async () => {
  const {host, counts} = fixture();
  const read = host.read(scope);
  host.revoke();
  await assert.rejects(read, {code: 'revoked'});
  assert.deepEqual(counts, {reads: 0, closes: 1});
  const preclosed = fixture({preclosed: true});
  await assert.rejects(preclosed.host.read(scope), {code: 'channel_lost'});
  assert.deepEqual(preclosed.counts, {reads: 0, closes: 1});
});

test('a reply resolved just before revocation is still withheld', async () => {
  const {host, started, reply} = fixture();
  const read = host.read(scope);
  await started.promise;
  reply.resolve('not yet delivered');
  host.revoke();
  await assert.rejects(read, {code: 'revoked'});
});

test('transport rejection and malformed reply seal the channel', async () => {
  for (const [code, finish] of [
    ['channel_lost', reply => reply.reject(new Error('private transport detail'))],
    ['invalid_reply', reply => reply.resolve({body: 'not validated'})],
  ]) {
    const {host, started, reply, counts} = fixture();
    const read = host.read(scope);
    await started.promise;
    finish(reply);
    await assert.rejects(read, {code, message: `Role file read denied: ${code}`});
    await assert.rejects(host.read(scope), {code});
    assert.deepEqual(counts, {reads: 1, closes: 1});
  }
});
