import assert from 'node:assert/strict';
import {mkdtemp, rm} from 'node:fs/promises';
import {Server} from 'node:http';
import path from 'node:path';
import test from 'node:test';
import {ConversationApplication} from '../src/application/conversations.mjs';
import {TeamService} from '../src/application/team-service.mjs';
import {main, projectRoot} from '../src/interfaces/cli/main.mjs';

test('formal serve shares the default chat lane and admits saved chat independently', {timeout: 5000}, async t => {
  const directory = await mkdtemp(path.join(projectRoot, 'tmp', 'cli-admission-'));
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const command = TeamService.prototype.command;
  const previousApproval = process.env.HARNESS_LAUNCHER_APPROVED;
  let listener, application;
  t.mock.method(ConversationApplication.prototype, 'recoverTeamDispatch', function () { application = this; });
  t.mock.method(Server.prototype, 'listen', function (port, host, ready) {
    listener = this.listeners('request')[0];
    ready();
    return this;
  });
  t.mock.method(TeamService.prototype, 'command', async function (text, options) {
    if (text === '/add_agent @D') {
      entered.resolve();
      await release.promise;
    }
    return command.call(this, text, options);
  });

  async function post(url, body) {
    let status, result;
    await listener({method: 'POST', url, headers: {host: '127.0.0.1:8765'},
      async *[Symbol.asyncIterator]() { yield Buffer.from(JSON.stringify(body)); },
    }, {
      writeHead(code) { status = code; },
      end(payload) { result = JSON.parse(payload); },
    });
    return {status, body: result};
  }

  let adding, following;
  try {
    process.env.HARNESS_LAUNCHER_APPROVED = '1';
    await main(['serve', '--file', path.join(projectRoot, 'configs/teamharness.example.json'),
      '--db', path.join(directory, 'harness.sqlite')]);
    const saved = await post('/api/v2/conversations', {title: 'Admission fixture', agents: ['A']});
    assert.equal(saved.status, 200);
    adding = post('/api/v2/chat', {text: '/add_agent @D', run: false});
    await entered.promise;
    following = post('/api/v2/conversations/default/chat', {text: 'Use D', targets: ['D'], run: false});
    const independent = await post(`/api/v2/conversations/${saved.body.id}/chat`,
      {text: 'Saved conversation', run: false});
    assert.equal(independent.status, 200);
    assert.deepEqual(independent.body.message.targets, ['A']);
    assert(!application.participants.includes('D'));
    release.resolve();
    const added = await adding;
    const followed = await following;
    assert.equal(added.status, 200);
    assert.equal(followed.status, 200);
    assert(followed.body.message.targets.includes('D'));
  } finally {
    release.resolve();
    await Promise.allSettled([adding, following]);
    if (previousApproval === undefined) delete process.env.HARNESS_LAUNCHER_APPROVED;
    else process.env.HARNESS_LAUNCHER_APPROVED = previousApproval;
    await application?.waitForTeamWork();
    application?.closeConversations();
    application?.store.close();
    await rm(directory, {recursive: true});
  }
});
