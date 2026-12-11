import assert from 'node:assert/strict';
import {mkdtempSync, readFileSync} from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {ConversationApplication} from '../src/application/conversations.mjs';
import {ledgerTools} from '../src/application/ledger-tools.mjs';
import {Store} from '../src/infrastructure/store.mjs';
import {callReply, settingsFor} from './accept.mjs';

const directory = mkdtempSync(fileURLToPath(new URL('../tmp/r4-runtime-', import.meta.url)));
const spec = JSON.parse(readFileSync(new URL('./r4-runtime-fixtures.json', import.meta.url), 'utf8'));
const api = '/api/v2/conversations';
const response = ({name, args}, id = name) => callReply(name, args, id);

function hold(label) {
  const started = Promise.withResolvers();
  const released = Promise.withResolvers();
  return {async request() {
    let timer;
    try {
      return await Promise.race([started.promise, new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`Missing model request: ${label}`)), 7000);
      })]);
    } finally { clearTimeout(timer); }
  }, release: released.resolve, wait(request) {
    started.resolve(request);
    return released.promise;
  }};
}

function application(test, transport) {
  const databasePath = path.join(directory, `${test.id}.sqlite`);
  const store = new Store(databasePath);
  const settings = {...settingsFor(directory), timeout_ms: 5000,
    tools: ledgerTools(null, {actor: test.agent}).map(tool => tool.name)};
  const profiles = {fixture: settings};
  const app = new ConversationApplication(store, settings, {databasePath, participants: test.participants,
    profiles, defaultProfile: 'fixture', presets: Object.fromEntries(test.participants.map(id => [id, 'fixture'])),
    transport});
  return {app, get: (resource, session = 'default') => app.dispatch('GET', `${api}/${session}/${resource}`),
    post: (resource, body = {}, session = 'default') => app.dispatch('POST', `${api}/${session}/${resource}`, body),
    async close() {
      await app.waitForTeamWork();
      app.closeConversations();
      store.close();
    }};
}

async function hardStop(test) {
  const pending = hold(test.id);
  const runner = application(test, (_url, request) => pending.wait(request));
  const stopper = application(test, () => assert.fail('Stopper must not request a model'));
  let tools;
  const prompt = runner.app.runtime.prompt.bind(runner.app.runtime);
  runner.app.runtime.prompt = (id, text, options) => {
    tools = options.extraTools;
    return prompt(id, text, options);
  };
  const execute = ({name, args}, id) => tools.find(tool => tool.name === name).execute(id, args);
  const initial = runner.app.teamService.generation.current();
  const run = runner.post('run', {agent: test.agent, prompt: test.prompt});
  const late = response(test.lateModelTool);
  try {
    await pending.request();
    assert.equal((await execute(test.committedTool, 'before-stop')).details.ok, true);
    const stop = await stopper.post('stop');
    assert.equal(stop.stopped.length, test.expect.stopped);
    assert.equal(runner.app.teamService.generation.current() - initial, test.expect.generationDelta);
    const snapshot = await stopper.get('state');
    assert.equal((await execute(test.lateTool, 'after-stop')).details.code, test.expect.lateCode);
    pending.release(late);
    const result = await run;
    assert.equal(result.status, test.expect.result);
    assert.equal(result.speech, null);
    await runner.app.waitForTeamWork();
    const after = await stopper.get('state');
    assert.deepEqual(after, snapshot);
    assert.deepEqual(after.events.map(event => event.title), test.expect.eventTitles);
    assert.deepEqual(after.running, []);
    assert.deepEqual(after.queued, []);
    const trace = (await stopper.get('trace')).events.filter(event => event.run_id === result.session);
    assert.deepEqual(trace.map(event => event.kind), test.expect.trace);
  } finally {
    pending.release(late);
    await Promise.allSettled([run]);
    await runner.close();
    await stopper.close();
  }
}

async function delivery(test) {
  const requests = Object.fromEntries(Object.keys(test.expect.requests).map(key => [key, []]));
  const gates = Object.fromEntries(Object.keys(requests).map(key => [key, hold(key)]));
  const done = response(test.stopTool);
  const fixture = application(test, (_url, request) => {
    const text = JSON.parse(request.body).messages.map(message => message.content).join('\n');
    const group = text.includes(test.otherPrompt) ? 'other' : text.includes(test.prompt) ? 'old'
      : text.includes(`你是Agent ${test.agent}`) ? 'replacement' : 'peer';
    requests[group].push(text);
    assert(requests[group].length <= test.expect.requests[group], `unexpected ${group} request`);
    return requests[group].length === 1 ? gates[group].wait(request) : done;
  });
  const other = await fixture.app.dispatch('POST', api, {title: test.otherTitle, agents: [test.agent]});
  const oldRun = fixture.post('run', {agent: test.agent, prompt: test.prompt});
  const otherRun = fixture.post('run', {agent: test.agent, prompt: test.otherPrompt}, other.id);
  try {
    const [old, separate] = await Promise.all([gates.old.request(), gates.other.request()]);
    const ordinary = await fixture.post('chat', {text: test.ordinary});
    assert.equal(ordinary.stopped.length, test.expect.ordinaryStopped);
    assert.deepEqual(ordinary.message.targets, test.expect.targets);
    const peer = await gates.peer.request();
    assert(!old.signal.aborted);
    const targeted = await fixture.post('chat', {text: test.targeted});
    assert.equal(targeted.stopped.length, test.expect.targetedStopped);
    assert.deepEqual(targeted.message.targets, test.expect.targets);
    assert.deepEqual({old: old.signal.aborted, peer: peer.signal.aborted, other: separate.signal.aborted},
      test.expect.abortedAfterTarget);
    await gates.replacement.request();
    gates.old.release(done);
    gates.replacement.release(done);
    gates.peer.release(response(test.continueTool));
    gates.other.release(done);
    await Promise.all([oldRun, otherRun]);
    await fixture.app.waitForTeamWork();
    assert.deepEqual(Object.fromEntries(Object.entries(requests).map(([key, values]) => [key, values.length])),
      test.expect.requests);
    const occurrences = (text, value) => text.split(value).length - 1;
    for (const [group, expectedRequests] of Object.entries(test.expect.contextOccurrences)) {
      for (const [index, markers] of expectedRequests.entries()) {
        for (const [marker, count] of Object.entries(markers)) {
          assert.equal(occurrences(requests[group][index], test[marker]), count, `${group}[${index}] ${marker}`);
        }
      }
    }
    const primary = await fixture.get('state');
    const isolated = await fixture.get('state', other.id);
    assert.equal(primary.messages.filter(message => message.kind === 'speech').length, test.expect.publicSpeechCount);
    assert.deepEqual(isolated.messages, []);
    for (const state of [primary, isolated]) {
      assert.deepEqual(state.running, []);
      assert.deepEqual(state.queued, []);
    }
  } finally {
    for (const gate of Object.values(gates)) gate.release(done);
    await Promise.allSettled([oldRun, otherRun]);
    await fixture.close();
  }
}

assert.equal(spec.version, 1);
const drivers = {'hard-stop-late-tool': hardStop, 'ordinary-preload-targeted-interrupt-isolation': delivery};
for (const test of spec.cases) {
  await drivers[test.id](test);
  console.log(`PASS ${test.id}`);
}
console.log(`Evidence SQLite: ${directory}`);
