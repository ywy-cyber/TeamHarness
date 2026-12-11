import assert from 'node:assert/strict';
import path from 'node:path';
import {Ledger} from '../src/infrastructure/ledger.mjs';
import {Store} from '../src/infrastructure/store.mjs';

export async function verifyRoleFlow({database, directory, saved, edition, open, rustServer}) {
  const session = `/api/v2/conversations/${saved.id}`;
  const endpoint = `${session}/agents/B/role`;
  const defaultRole = '/api/v2/conversations/default/agents/B/role';
  const binding = version => ({
    agent_ref: {id: edition.id, version}, workspace_prompt: null, workspace_prompt_available: false,
  });
  const prior = binding(1);
  const next = binding(2);
  const savedFile = path.join(`${database}.conversations`, `${saved.id}.sqlite`);
  for (const [file, participants] of [[database, ['A', 'B', 'C']], [savedFile, ['B']]]) {
    const store = new Store(file);
    try { new Ledger(store, {teamId: 'fixture', participants}); }
    finally { store.close(); }
  }
  const editFixture = sql => {
    const store = new Store(savedFile);
    try { store.database.exec(sql); } finally { store.close(); }
  };
  editFixture(`CREATE TRIGGER r5_role_reject_discard BEFORE UPDATE OF status ON team_dispatch
    WHEN OLD.agent='B' AND NEW.status='discarded'
    BEGIN SELECT RAISE(ABORT, 'forced role discard failure'); END`);
  const candidate = await rustServer(database, {pi: true});
  const request = async (method, url, body, status = 200) => {
    const reply = await candidate.request(method, url, body);
    assert.equal(reply.status, status, reply.bytes.toString());
    return JSON.parse(reply.bytes);
  };
  try {
    await request('POST', `${session}/chat`, {text: 'Saved role cancellation', run: true});
    await request('POST', '/api/v2/chat', {text: 'Independent default run', run: true});
    await candidate.waitForPi([saved.id, 'default']);
    assert.deepEqual((await request('GET', `${session}/state`)).running, ['B']);
    assert.match((await request('PATCH', endpoint, {agent_ref: next.agent_ref}, 400)).message, /forced role discard failure/);
    assert.deepEqual(await request('GET', endpoint), prior);
    assert.deepEqual((await request('GET', `${session}/state`)).running, ['B']);
    editFixture('DROP TRIGGER r5_role_reject_discard');
    assert.equal((await request('PATCH', endpoint, {agent_ref: {id: edition.id, version: 123}}, 404)).error, 'not_found');
    assert.equal((await request('PATCH', endpoint, {workspace_prompt: 'ROLE.md'}, 400)).error, 'instructions');
    assert.deepEqual(await request('PATCH', endpoint, {agent_ref: prior.agent_ref}), prior);
    assert.deepEqual((await request('GET', `${session}/state`)).running, ['B']);
    assert.deepEqual(await request('PATCH', endpoint, {agent_ref: next.agent_ref}), next);
    assert.deepEqual((await request('GET', `${session}/state`)).running, []);
    assert((await request('GET', '/api/v2/state')).running.includes('B'));
    assert.equal((await request('GET', defaultRole)).agent_ref, null);
  } finally {
    editFixture('DROP TRIGGER IF EXISTS r5_role_reject_discard');
    await candidate.close();
  }
  const reopened = open(database, directory);
  try {
    assert.deepEqual(await reopened.app.dispatch('GET', endpoint), next);
    assert.equal((await reopened.app.dispatch('GET', defaultRole)).agent_ref, null);
  } finally { reopened.close(); }
  const store = new Store(savedFile);
  try {
    assert.deepEqual(store.database.prepare('SELECT status FROM team_dispatch ORDER BY id').all().map(row => row.status),
      ['discarded']);
  } finally { store.close(); }
  console.log('Rust G75 role flow passed: active Pi, rollback, same-body retry, session isolation and Node reopen');
}
