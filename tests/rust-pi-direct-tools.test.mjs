import assert from 'node:assert/strict';
import {spawn, spawnSync} from 'node:child_process';
import {once} from 'node:events';
import {existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {createServer} from 'node:https';
import {join} from 'node:path';
import {createInterface} from 'node:readline';
import {setTimeout as sleep} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';
import test from 'node:test';
import {Ledger} from '../src/infrastructure/ledger.mjs';
import {SqliteDispatch} from '../src/infrastructure/sqlite-dispatch.mjs';
import {Store} from '../src/infrastructure/store.mjs';
import {Trace} from '../src/infrastructure/trace.mjs';
import {providerConfigEnv} from '../src/prototypes/team-runtime-host/provider-settings.mjs';
import {openContextReader} from '../src/prototypes/team-runtime-host/context.mjs';
import {inspectAcceptance} from '../scripts/acceptance-observation.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const build = join(root, 'tmp/g86-build');
const configuredBinaries = process.env.HARNESS_ACCEPTANCE_BIN_DIR;
const binaries = ['r5-sealed-api', 'team-runtime-host', 'sqlite-manual-dispatch'].map(crate => {
  if (configuredBinaries) return join(configuredBinaries, `teamharness-${crate}`);
  const built = spawnSync(process.env.CARGO ?? join(process.env.HOME, '.cargo/bin/cargo'),
    ['build', '--locked', '--offline', '--target-dir', build, '--manifest-path', `src/prototypes/${crate}/Cargo.toml`],
    {cwd: root, encoding: 'utf8', timeout: 90_000});
  assert.ifError(built.error);
  assert.equal(built.status, 0, built.stderr);
  return join(build, 'debug', `teamharness-${crate}`);
});

function fixture() {
  const work = mkdtempSync(join(root, 'tmp/g95-direct-'));
  const runtime = join(work, 'direct.r5-runtime');
  mkdirSync(runtime);
  const file = join(runtime, 'team.manual-dispatch-fixture.sqlite');
  const inspect = callback => {
    const store = new Store(file);
    try { return callback(store); } finally { store.close(); }
  };
  inspect(store => {
    for (const name of ['rust-r4-candidate', 'rust-manual-dispatch', 'r5-runtime-writer']) store.put(`fixture:${name}`, true);
    store.put('fixture:rust-r4-recovery-team', 'fixture');
    store.put('control:run-generation', 7);
    store.put('active-profile', 'local');
    store.put('conversation-permission', 'read-only');
    for (const id of ['A', 'B', 'C']) store.put(`agent-library:${id}:1`, {id, version: 1, profile: 'local', prompt: 'fixture'});
    new Ledger(store, {teamId: 'fixture', participants: ['A', 'B', 'C']});
    new SqliteDispatch(store);
    new Trace(store).initialize();
  });
  return {work, file, inspect};
}

test('trace history scopes transcripts, paginates and searches only visible content', context => {
  const {work, file, inspect} = fixture();
  context.after(() => rmSync(work, {recursive: true, force: true}));
  const id = inspect(store => {
    const queue = new SqliteDispatch(store);
    const id = queue.enqueue(7, 'A', {});
    assert(queue.claim(id, 7));
    for (const agent of ['A', 'B']) {
      const dispatch = queue.enqueue(7, agent, {goalId: 'G-0001'});
      store.put(`agent-transcript:${agent}:${dispatch}:1`, {dispatch, sequence: 1, entries: [
        {kind: 'tool', name: 'bash', call_ref: 'c1', text: 'private'},
        {kind: 'tool_result', name: 'bash', call_ref: 'c1', status: 'failed', text: 'private'},
        {kind: 'tool', name: 'ask_for_confirmation', call_ref: 'c2', text: 'private question'},
        {kind: 'tool_result', name: 'ask_for_confirmation', call_ref: 'c2', text: 'private answer'},
        {kind: 'thinking', text: 'hidden'}]});
    }
    return id;
  });
  const reader = openContextReader(file, {id, generation: 7, owner: process.pid});
  context.after(() => reader.close());
  const history = args => reader.readAgentView({action: 'history', agent: 'B', ...args});
  const page = history({limit: 1});
  assert.equal(page.hits[0].status, 'failed');
  assert.equal(page.hits[0].excerpt, null);
  assert.equal(history({cursor: page.next_cursor}).hits[0].kind, 'tool');
  assert.equal(history({query: 'private'}).hits.length, 0);
  assert.equal(history({agent: 'A', query: 'private'}).hits.length, 2);
  assert.equal(history({agent: 'A', query: 'hidden'}).hits.length, 0);
  assert.equal(history({query: 'ask_for_confirmation'}).hits.length, 0);
});

function start(context, executable, args, env) {
  const child = spawn(executable, args, {cwd: root, env, stdio: ['pipe', 'pipe', 'pipe']});
  const closed = once(child, 'close');
  const frames = [];
  let diagnostics = '';
  createInterface({input: child.stdout}).on('line', line => frames.push(JSON.parse(line)));
  child.stderr.on('data', chunk => { diagnostics += chunk; });
  context.after(async () => {
    child.stdin.end();
    const guard = setTimeout(() => child.kill(), 3000);
    try { await closed; } finally { clearTimeout(guard); }
  });
  return {child, closed, async wait(predicate) {
    for (let attempt = 0; attempt < 300; attempt++) {
      const match = frames.find(predicate);
      if (match) return match;
      if (child.exitCode !== null) break;
      await sleep(15);
    }
    assert.fail(`${JSON.stringify(frames)} ${diagnostics}`);
  }};
}

function writeWorkerShim(file, source) {
  writeFileSync(file, `#!${process.execPath}
const entryIndex = process.argv[2] === '--import' ? 4 : 2;
const [dispatchId, epoch, database] = process.argv.slice(entryIndex + 1);
const id = Number(dispatchId);
const generation = Number(epoch);
${source}`, {mode: 0o700});
}

function respond(response, api, name, args) {
  const callId = `call-${args.async ? 'async-' : ''}${name}`;
  const encoded = JSON.stringify(args);
  response.writeHead(200, {'Content-Type': 'text/event-stream'});
  if (api === 'openai-responses') {
    const output = [{type: 'function_call', id: `item-${name}`, call_id: callId, name, arguments: encoded}];
    response.end(`data: ${JSON.stringify({type: 'response.completed', response: {status: 'completed', output}})}\n\n`);
    return;
  }
  const delta = {tool_calls: [{index: 0, id: callId, type: 'function', function: {name, arguments: encoded}}]};
  const frame = (data, reason) => `data: ${JSON.stringify({choices: [{index: 0, delta: data, finish_reason: reason}]})}\n\n`;
  response.end(frame(delta, null) + frame({}, 'tool_calls') + 'data: [DONE]\n\n');
}

test('a dedicated async wake only restores chat already read by the originating member in this generation', context => {
  const {work, file, inspect} = fixture();
  let reader;
  context.after(() => {
    reader?.close();
    rmSync(work, {recursive: true, force: true});
  });
  const originText = 'original scoped chat instruction';
  const {wake, chatSeq, job} = inspect(store => {
    const ledger = new Ledger(store, {teamId: 'fixture'});
    const queue = new SqliteDispatch(store);
    store.database.prepare(`INSERT INTO ledger_message(id,team_id,kind,source,targets,points,body,created_at)
      VALUES ('M-origin','fixture','user','user','["A"]','[]',?,0)`).run(originText);
    const chatSeq = ledger.writeStream({kind: 'user', source: 'user', refId: 'M-origin',
      summary: 'fixture chat', payload: {message: {body: originText}}});
    const origin = queue.enqueue(7, 'A', {chatSeq, replyMode: 'user_chat'});
    assert(queue.claim(origin, 7));
    queue.finish(origin);
    const job = {agent: 'A', generation: 7, origin, job: `${origin}-1`};
    store.put(`async-tool:${job.job}`, job);
    const wake = queue.enqueue(7, 'A', {asyncWake: true, asyncJob: `async-tool:${job.job}`});
    assert(queue.claim(wake, 7));
    return {wake, chatSeq, job};
  });
  reader = openContextReader(file, {id: wake, generation: 7, owner: process.pid});
  assert.equal(reader.readRunContext().asyncOrigin, undefined);
  inspect(store => new Ledger(store, {teamId: 'fixture'}).putAgentState('A', {chat_cursor: chatSeq}));
  assert.equal(reader.readRunContext().asyncOrigin, originText);
  for (const patch of [{agent: 'B'}, {generation: 6}, {origin: wake}]) {
    inspect(store => store.put(`async-tool:${job.job}`, {...job, ...patch}));
    assert.equal(reader.readRunContext().asyncOrigin, undefined);
  }
  inspect(store => {
    const queue = new SqliteDispatch(store);
    const wrongOrigin = queue.enqueue(7, 'B', {chatSeq, replyMode: 'user_chat'});
    store.put(`async-tool:${job.job}`, {...job, origin: wrongOrigin});
  });
  assert.equal(reader.readRunContext().asyncOrigin, undefined);
});

for (const [member, failure] of Object.entries({A: 'provider_transport_error', B: 'provider_protocol_error', C: 'provider_in_band_error'}))
test(`Responses ${failure} after a committed broadcast reaches monitoring without replay`, {timeout: 15000}, async context => {
  const {work, file, inspect} = fixture();
  const expected = {[member]: failure};
  inspect(store => {
    const queue = new SqliteDispatch(store);
    queue.enqueue(7, member, {replyMode: member === 'A' ? 'peer_message' : 'user_chat'});
  });
  const key = join(work, 'key.pem');
  const cert = join(work, 'cert.pem');
  const generated = spawnSync('openssl', ['req', '-x509', '-nodes', '-newkey', 'rsa:2048', '-days', '1',
    '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1', '-keyout', key, '-out', cert],
  {encoding: 'utf8'});
  assert.ifError(generated.error);
  assert.equal(generated.status, 0, generated.stderr);
  const privateMarker = 'synthetic secret provider error detail';
  const failures = [];
  const calls = new Map();
  const release = Promise.withResolvers();
  const server = createServer({key: readFileSync(key), cert: readFileSync(cert)}, async (request, response) => {
    try {
      assert.equal(request.url, '/v1/responses');
      let raw = '';
      for await (const chunk of request) raw += chunk;
      const {input} = JSON.parse(raw);
      const actor = input.find(message => message.role === 'user' && /你是Agent [ABC]/.test(message.content))
        ?.content.match(/你是Agent ([ABC])/)[1];
      assert(actor);
      calls.set(actor, (calls.get(actor) ?? 0) + 1);
      if (calls.get(actor) === 1) {
        respond(response, 'openai-responses', 'broadcast', {audience: 'user', type: 'update', subject: '提交记录', text: `committed by ${actor}`});
        return;
      }
      assert(calls.get(actor) === 2 || (actor === 'A' && calls.get(actor) === 3));
      assert(input.some(item => item.type === 'function_call_output' && item.call_id === 'call-broadcast'));
      await release.promise;
      response.writeHead(200, {'Content-Type': 'text/event-stream'});
      const partial = {type: 'response.output_item.added', item: {type: 'function_call', call_id: 'partial',
        name: 'broadcast', arguments: ''}};
      response.write(`data: ${JSON.stringify(partial)}\n\n`);
      if (actor === 'A') response.destroy();
      else if (actor === 'B') response.end();
      else response.end(`data: ${JSON.stringify({type: 'response.failed',
        response: {status: 'failed', error: {code: 'private_gateway_code', message: privateMarker}}})}\n\n`);
    } catch (error) {
      failures.push(error.message);
      response.destroy();
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  context.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  });

  const config = join(work, 'provider.json');
  writeFileSync(config, JSON.stringify({active: 'local', providers: {loopback: {
    provider_id: 'loopback', api: 'openai-responses', network: true,
    base_url: `https://127.0.0.1:${server.address().port}/v1`, credential_ref: 'env:G95_PROVIDER_KEY',
  }}, profiles: {local: {
    provider: 'loopback', model: 'local', workspace: work, retries: 1, timeout_ms: 5000, system_prompt: 'fixture',
  }}}));
  const [front, host, dispatch] = binaries;
  const candidate = start(context, front, ['serve-runtime', file, host, dispatch, '--pi-node', process.execPath],
    {...process.env, [providerConfigEnv]: config, NODE_EXTRA_CA_CERTS: cert,
      G95_PROVIDER_KEY: 'synthetic-only', TEAMHARNESS_FIXTURE_EXIT_ON_STDIN_EOF: '1'});
  const {address} = await candidate.wait(frame => frame.address);
  const get = async route => {
    const response = await fetch(`http://${address}${route}`, {signal: AbortSignal.timeout(2500)});
    assert.equal(response.status, 200);
    return response.json();
  };
  let state;
  try {
    for (let attempt = 0; attempt < 150 && !failures.length && calls.get(member) !== 2; attempt++) {
      await sleep(20);
    }
    assert.deepEqual(failures, []);
    const active = await get('/api/v2/state');
    assert.deepEqual(active.running, [member]);
    assert.deepEqual(active.running_dispatches, [{agent: member, dispatch: 1, kind: member === 'A' ? 'peer_message' : 'other'}]);
  } finally {
    release.resolve();
  }
  for (let attempt = 0; attempt < 250; attempt++) {
    state = await get('/api/v2/state');
    if (failures.length || (!state.running.length && !state.queued.length)) break;
    await sleep(20);
  }
  assert.deepEqual(failures, []);
  assert.deepEqual(Object.fromEntries(calls), {[member]: member === 'A' ? 3 : 2});
  assert.deepEqual(state.running, []);
  assert.deepEqual(state.queued, []);
  assert.deepEqual(state.dispatch_needs_check, []);
  const trace = await get('/api/v2/trace?limit=200');
  const observed = await inspectAcceptance({session: 'default', participants: Object.keys(expected), get});
  assert.deepEqual(Object.fromEntries(observed.failures.map(({agent_id, code}) => [agent_id, code])), expected);
  assert.deepEqual(observed.anomalies, observed.failures);
  assert(!JSON.stringify({state, trace, observed}).includes(privateMarker));
  assert(!JSON.stringify({state, trace, observed}).includes('private_gateway_code'));
  for (const agent of Object.keys(expected)) {
    assert.deepEqual(trace.events.filter(event => event.agent_id === agent).map(({kind, code}) => [kind, code]), [
      ['run_started', undefined], ['tool_started', undefined], ['tool_finished', undefined], ['run_failed', expected[agent]],
    ]);
  }
});

for (const api of ['openai-responses', 'openai-chat-completions']) for (const liveReply of [false, true])
test(`${api} SSE delivers peer reply ${liveReply ? 'after the generated tool' : 'by waking after stop'} and one async result`,
  {timeout: 30_000}, async context => {
    const {work, file, inspect} = fixture();
    inspect(store => {
      const queue = new SqliteDispatch(store);
      queue.enqueue(7, 'A', {replyMode: 'user_chat'});
      queue.enqueue(7, 'C', {replyMode: 'user_chat'});
    });
    const key = join(work, 'key.pem');
    const cert = join(work, 'cert.pem');
    const generated = spawnSync('openssl', ['req', '-x509', '-nodes', '-newkey', 'rsa:2048', '-days', '1',
      '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1', '-keyout', key, '-out', cert],
    {encoding: 'utf8'});
    assert.ifError(generated.error);
    assert.equal(generated.status, 0, generated.stderr);
    const delivered = Promise.withResolvers();
    const receiverInFlight = Promise.withResolvers();
    const privateText = '乙方专收甲的合成正文';
    const privatePoint = '乙方专收甲的合成要点';
    const replyText = '甲方专收乙的合成回复';
    const requests = [];
    const failures = [];
    let asyncJob;
    const stop = ['stop_working', {reason: '处理完毕'}];
    const server = createServer({key: readFileSync(key), cert: readFileSync(cert)}, async (request, response) => {
      try {
        const responses = api === 'openai-responses';
        assert.equal(request.url, responses ? '/v1/responses' : '/v1/chat/completions');
        let raw = '';
        for await (const chunk of request) raw += chunk;
        const body = JSON.parse(raw);
        const messages = responses ? body.input : body.messages;
        if (responses) assert.equal(body.store, false);
        const actor = messages.find(message => message.role === 'user' && /你是Agent [ABC]/.test(message.content))
          ?.content.match(/你是Agent ([ABC])/)[1];
        assert(actor);
        const seen = messages.filter(message => message.role === 'user').map(message => message.content).join('\n');
        const toolResult = responses
          ? messages.find(message => message.type === 'function_call_output')
          : messages.find(message => message.role === 'tool');
        const toolOutputs = messages.filter(message => responses
          ? message.type === 'function_call_output' : message.role === 'tool');
        const outputFor = id => toolOutputs.find(message => (message.call_id ?? message.tool_call_id) === id);
        const outputText = message => message?.output ?? message?.content;
        if (responses && toolResult) assert(messages.some(message =>
          message.type === 'function_call' && message.call_id === toolResult.call_id));
        requests.push({actor, toolResult: !!toolResult, seen});
        assert(body.tools.some(entry => (responses ? entry.name : entry.function.name) === 'send_message'));
        const direct = body.tools.map(entry => responses ? entry : entry.function)
          .find(entry => entry.name === 'send_message');
        assert.deepEqual(direct.parameters.required, ['text']);
        assert.equal(direct.parameters.properties.targets.type, 'array');
        assert.equal(direct.parameters.properties.reply_to.type, 'string');
        const send = (name, args) => respond(response, api, name, args);
        if (actor === 'A' && !toolResult && !seen.includes(replyText)) {
          send('send_message', {targets: ['B'],
            text: privateText, points: [privatePoint]});
        } else if (actor === 'A' && toolResult && !seen.includes(replyText)) {
          assert.equal(JSON.parse(toolResult.output ?? toolResult.content).source, 'A');
          receiverInFlight.resolve();
          await delivered.promise;
          if (liveReply) {
            assert(!seen.includes(replyText));
            send('trace', {action: 'list', limit: 1});
          } else send(...stop);
        } else if (actor === 'A') {
          if (liveReply) {
            assert.doesNotThrow(() => JSON.parse(outputText(outputFor('call-trace'))));
          } else {
            assert(seen.includes('这是队友消息触发的轮次'));
          }
          assert.equal(seen.split(replyText).length - 1, 1);
          assert.match(seen, /B -> A｜你是收件人，用户可展开全文\n这是对你发出的 M-\d+ 的回复/);
          assert.doesNotMatch(seen, /direct_exchange #/);
          send(...stop);
        } else if (actor === 'B' && !toolResult) {
          assert(seen.includes(privateText) && seen.includes(privatePoint));
          assert.match(seen, /A -> B｜你是收件人，用户可展开全文/);
          assert.doesNotMatch(seen, /direct_exchange #/);
          assert(seen.includes('这是队友消息触发的轮次'));
          const id = seen.match(/\[点对点 (M-\d+)\] A -> B/)?.[1];
          assert(id);
          await receiverInFlight.promise;
          send('send_message', {reply_to: id, text: replyText});
        } else if (actor === 'B') {
          assert.equal(JSON.parse(toolResult.output ?? toolResult.content).source, 'B');
          delivered.resolve();
          send(...stop);
        } else if (actor === 'C' && !toolResult) {
          const asyncView = body.tools.map(entry => responses ? entry : entry.function)
            .find(entry => entry.name === 'trace');
          assert(asyncView?.parameters.properties.action.enum.includes('list'));
          send('trace', {async: true, action: 'list', limit: 5});
        } else if (actor === 'C' && requests.filter(request => request.actor === 'C').length === 2) {
          const queued = JSON.parse(outputText(outputFor('call-async-trace')));
          assert.equal(queued.status, 'queued');
          asyncJob = queued.job_id;
          assert.match(asyncJob, /^\d+-\d+$/);
          for (let attempt = 0; attempt < 100; attempt++) {
            if (inspect(store => store.get(`async-tool:${asyncJob}`)?.result)) break;
            await sleep(10);
          }
          assert.equal(inspect(store => store.get(`async-tool:${asyncJob}`)?.result?.ok), true);
          send('trace', {action: 'invalid', query: privatePoint});
        } else if (actor === 'C' && requests.filter(request => request.actor === 'C').length === 3) {
          assert.match(outputText(outputFor('call-trace')), /arguments/);
          const finalId = `th-result-${asyncJob}`;
          assert.match(outputText(outputFor(finalId)), /已完成/);
          assert.equal(toolOutputs.filter(message => (message.call_id ?? message.tool_call_id) === finalId).length, 1);
          await delivered.promise;
          send('broadcast', {audience: 'user', type: 'update', subject: '同步', text: '合成同步点'});
        } else {
          if (actor === 'C') assert(!seen.includes(privateText) && !seen.includes(privatePoint) && !seen.includes(replyText));
          send(...stop);
        }
      } catch (error) {
        failures.push(error.message);
        receiverInFlight.resolve();
        delivered.resolve();
        response.destroy();
      }
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    context.after(async () => {
      receiverInFlight.resolve();
      delivered.resolve();
      server.closeAllConnections();
      await new Promise(done => server.close(done));
    });
    const config = join(work, 'provider.json');
    writeFileSync(config, JSON.stringify({active: 'local', providers: {loopback: {
      provider_id: 'loopback', api, network: true,
      base_url: `https://127.0.0.1:${server.address().port}/v1`, credential_ref: 'env:G95_PROVIDER_KEY',
    }}, profiles: {local: {
      provider: 'loopback', model: 'local', workspace: work, timeout_ms: 8000, system_prompt: 'fixture',
    }}}));
    const [front, host, dispatch] = binaries;
    const candidate = start(context, front, ['serve-runtime', file, host, dispatch, '--pi-node', process.execPath],
      {...process.env, [providerConfigEnv]: config, NODE_EXTRA_CA_CERTS: cert,
        G95_PROVIDER_KEY: 'synthetic-only', TEAMHARNESS_FIXTURE_EXIT_ON_STDIN_EOF: '1'});
    const {address} = await candidate.wait(frame => frame.address);
    assert.match(address, /^127\.0\.0\.1:\d+$/);
    assert.notEqual(address, '127.0.0.1:8765');
    let state;
    for (let attempt = 0; attempt < 350; attempt++) {
      const response = await fetch(`http://${address}/api/v2/state`, {signal: AbortSignal.timeout(2500)});
      assert.equal(response.status, 200);
      state = await response.json();
      assert(!JSON.stringify(state.stream).includes(privatePoint));
      if (failures.length || (requests.length >= 7 && !state.running.length && !state.queued.length)) break;
      await sleep(20);
    }
    assert.deepEqual(failures, []);
    assert.deepEqual(state.running, []);
    assert.deepEqual(state.queued, []);
    assert.deepEqual(state.dispatch_needs_check, []);
    assert(requests.some(request => request.actor === 'A' && request.seen.includes(replyText)));
    assert(requests.some(request => request.actor === 'C' && request.toolResult));
    assert(requests.filter(request => request.actor === 'C').every(request => !request.seen.includes(privateText)));
    assert.equal(state.stream.filter(entry => entry.kind === 'direct_exchange').length, 2);
    const traceReply = await fetch(`http://${address}/api/v2/trace?limit=200`, {signal: AbortSignal.timeout(2500)});
    assert.equal(traceReply.status, 200);
    const {events} = await traceReply.json();
    assert.equal(events.filter(event => event.kind === 'run_started' && event.agent_id === 'A').length, liveReply ? 1 : 2);
    assert.equal(events.filter(event => event.kind === 'tool_finished' && event.agent_id === 'A' &&
      event.tool_name === 'stop_working').length, liveReply ? 1 : 2);
    const view = events.filter(event => event.agent_id === 'C' && event.tool_name === 'trace');
    assert.deepEqual(view.map(({kind, code}) => [kind, code]), [
      ['tool_started', undefined], ['tool_finished', undefined],
      ['tool_started', undefined], ['tool_failed', 'invalid_tool_arguments'],
    ]);
    assert.equal(view[0].step_id, view[1].step_id);
    assert.equal(view[0].run_id, view[1].run_id);
    assert.equal(view[2].step_id, view[3].step_id);
    assert.notEqual(view[0].step_id, view[2].step_id);
    assert(!JSON.stringify(view).includes(privatePoint));
    assert.deepEqual(events.filter(event => event.agent_id === 'C' && event.tool_name === 'broadcast')
      .map(({kind}) => kind), ['tool_started', 'tool_finished']);
    inspect(store => {
      const ledger = new Ledger(store, {teamId: 'fixture'});
      assert.deepEqual(ledger.inbox('B').map(message => message.body), [privateText]);
      assert.deepEqual(ledger.inbox('A').map(message => message.body), [replyText]);
      assert.deepEqual(ledger.inbox('C'), []);
      const notices = ledger.preload('C').messages.filter(message => message.streamKind === 'direct_exchange');
      assert.equal(notices.length, 2);
      assert.match(notices[0].content[0].text, /旁观通知.*A → B/);
      assert.match(notices[1].content[0].text, /旁观通知.*B → A/);
      for (const secret of [privateText, privatePoint, replyText]) assert(!JSON.stringify(notices).includes(secret));
      const dispatches = store.database.prepare('SELECT agent,status,claimant_pid FROM team_dispatch ORDER BY id').all();
      assert.deepEqual(dispatches.map(row => [row.agent, row.status]),
        [['A', 'finished'], ['C', 'finished'], ['B', 'finished'], ['A', 'finished']]);
      assert.deepEqual(dispatches.map(row => row.claimant_pid === null), [false, false, false, liveReply]);
      assert.equal(store.database.prepare("SELECT inbox_cursor FROM ledger_agent_state WHERE agent='A'").get().inbox_cursor,
        ledger.inbox('A')[0].seq);
      for (let sequence = 81; sequence <= 110; sequence++) {
        const entries = [{kind: 'thinking', text: privateText.repeat(500)},
          sequence === 109 ? {kind: 'tool_result', name: 'trace', status: 'queued', text: '{"job_id":"4-1"}'}
            : {kind: 'tool_result', name: 'bash', status: 'error', text: 'tool_timeout'}];
        store.put(`agent-transcript:A:4:${sequence}`, {dispatch: 4, sequence, entries});
      }
    });
    const transcript = `http://${address}/api/v2/conversations/default/agents/A/transcript`;
    const [full, monitor, missing] = await Promise.all([transcript, `${transcript}?view=monitor`,
      transcript.replace('/agents/A/', '/agents/Unknown/') + '?view=monitor']
      .map(url => fetch(url, {signal: AbortSignal.timeout(2500)})));
    assert.equal(full.status, 200);
    assert.equal(monitor.status, 200);
    assert.equal(missing.status, 404);
    const [fullBody, monitorBody] = await Promise.all([full.text(), monitor.text()]);
    assert(fullBody.includes(privateText));
    assert(!monitorBody.includes(privateText));
    assert(monitorBody.length < 4096);
    const fullTranscript = JSON.parse(fullBody);
    const summary = JSON.parse(monitorBody);
    assert.equal(summary.conversation_count, fullTranscript.conversation.length);
    assert.equal(summary.last_message, fullTranscript.conversation.at(-1)?.seq ?? null);
    assert.equal(summary.run, 4);
    assert.equal(summary.entries.length, 24);
    assert.equal(summary.entries[0].sequence, 99);
    assert.deepEqual(summary.entries[0], {sequence: 99, kind: 'thinking', status: null,
      text_bytes: Buffer.byteLength(privateText.repeat(500))});
    assert.deepEqual(summary.entries.at(-3),
      {sequence: 109, kind: 'tool_result', name: 'trace', status: 'queued'});
    assert(fullTranscript.runs.at(-1).entries.some(entry => entry.name === 'trace' && entry.status === 'queued'));
    assert(!monitorBody.includes('job_id'));
    assert.deepEqual(summary.entries.at(-1),
      {sequence: 110, kind: 'tool_result', name: 'bash', status: 'error', code: 'tool_timeout'});
    const tail = summary.entries.at(-2);
    const extraText = '新增回复片段🙂';
    inspect(store => {
      const key = 'agent-transcript:A:4:110';
      const row = store.get(key);
      row.entries[0].text += extraText;
      store.put(key, row);
    });
    const {sample} = await inspectAcceptance({session: 'default', participants: ['A'], get: async route => {
      const response = await fetch(`http://${address}${route}`, {signal: AbortSignal.timeout(2500)});
      assert.equal(response.status, 200);
      return response.json();
    }});
    assert.equal(sample.agents[0].run, summary.run);
    const updated = sample.agents[0].entries.at(-2);
    assert.equal(updated.sequence, tail.sequence);
    assert.equal(updated.text_bytes, tail.text_bytes + Buffer.byteLength(extraText));
    assert(!JSON.stringify(sample).includes(extraText));
});

test('the transcript window is limited after filtering messages visible to the agent', {timeout: 15000}, async context => {
  const {file, inspect} = fixture();
  inspect(store => {
    const insert = store.database.prepare(`INSERT INTO ledger_message(id,team_id,kind,source,targets,points,body,created_at)
      VALUES(?,?,?,?,?,'[]',?,0)`);
    const visible = JSON.stringify(['A']);
    for (let index = 1; index <= 202; index++) {
      insert.run(`visible-${index}`, 'fixture', 'direct', 'B', visible, `visible-${index}`);
    }
    for (let index = 1; index <= 205; index++) {
      insert.run(`hidden-${index}`, 'fixture', 'direct', 'B', '["C"]', `hidden-${index}`);
    }
    insert.run('other-team', 'unrelated', 'user', 'user', visible, 'other-team');
  });
  const [front, host, dispatch] = binaries;
  const candidate = start(context, front, ['serve-runtime', file, host, dispatch, '--pi-node', process.execPath],
    {...process.env, TEAMHARNESS_FIXTURE_EXIT_ON_STDIN_EOF: '1'});
  const {address} = await candidate.wait(frame => frame.address);
  const endpoint = `http://${address}/api/v2/conversations/default/agents/A/transcript`;
  const load = async url => {
    const response = await fetch(url, {signal: AbortSignal.timeout(4000)});
    assert.equal(response.status, 200);
    return response.json();
  };
  const [full, monitor] = await Promise.all([load(endpoint), load(`${endpoint}?view=monitor`)]);
  assert.deepEqual(full.conversation.map(({text}) => text),
    Array.from({length: 200}, (_, index) => `visible-${index + 3}`));
  assert.equal(monitor.conversation_count, 200);
  assert.equal(monitor.last_message, full.conversation.at(-1).seq);
});

test('transcript history pages recover every evicted frame without mixing agents or changing the live tail',
  {timeout: 15000}, async context => {
    const {file, inspect} = fixture();
    const expected = [];
    inspect(store => {
      for (const [actor, created_at] of [['A', 1], ['A', 2], ['B', 3]]) {
        const id = `legacy-${created_at}`;
        store.put(`session:${id}`, {id, actor, created_at});
      }
      for (const [dispatch, total] of [[9, 135], [10, 4], [11, 6]]) {
        for (let sequence = 1; sequence <= total; sequence++) {
          const text = `${dispatch}.${sequence}`;
          expected.push(text);
          store.put(`agent-transcript:A:${text.replace('.', ':')}`, {dispatch, sequence,
            entries: [{kind: 'text', text: dispatch === 11 ? `${text}:${'x'.repeat(150_000)}` : text}]});
        }
      }
      store.put('agent-transcript:B:10:2', {dispatch: 10, sequence: 2,
        entries: [{kind: 'text', text: 'not visible to A'}]});
    });
    const [front, host, dispatch] = binaries;
    const candidate = start(context, front, ['serve-runtime', file, host, dispatch, '--pi-node', process.execPath],
      {...process.env, TEAMHARNESS_FIXTURE_EXIT_ON_STDIN_EOF: '1'});
    const {address} = await candidate.wait(frame => frame.address);
    const endpoint = `http://${address}/api/v2/conversations/default/agents/A/transcript`;
    const load = async (suffix = '') => {
      const response = await fetch(endpoint + suffix, {signal: AbortSignal.timeout(4000)});
      assert.equal(response.status, 200);
      return response.json();
    };
    const window = await load();
    assert.equal(window.session, 'legacy-2');
    assert.equal(window.older_cursor, '11.3');
    inspect(store => store.put('agent-transcript:A:11:7', {dispatch: 11, sequence: 7,
      entries: [{kind: 'text', text: 'new live frame'}]}));
    const pages = [window];
    for (let before = window.older_cursor; before;) {
      assert(pages.length < 5);
      const page = await load(`?before=${before}`);
      assert.equal(page.agent, 'A');
      assert.equal(page.conversation, undefined);
      pages.unshift(page);
      before = page.older_cursor;
    }
    assert(pages.length >= 3);
    assert.deepEqual(pages.flatMap(page => page.runs.flatMap(run => run.entries.map(entry => entry.text.split(':', 1)[0]))), expected);
    assert.equal((await load('?before=9.1')).older_cursor, null);
    const invalid = await fetch(`${endpoint}?before=11.bad`, {signal: AbortSignal.timeout(4000)});
    assert.equal(invalid.status, 400);
});

for (const detached of [false, true])
test(`a transcript burst preserves tool diagnostics before ${detached ? 'background detach' : 'dispatch exit'}`,
  {timeout: 15000}, async context => {
    const {work, file, inspect} = fixture();
    const gate = join(work, 'release-transcript');
    const ready = join(work, 'ready-transcript');
    const sent = join(work, 'sent-transcript');
    const shim = join(work, 'transcript-pi');
    const dispatch = inspect(store => new SqliteDispatch(store).enqueue(7, 'A', {replyMode: 'user_chat'}));
    const count = 180;
    writeWorkerShim(shim, `
const fs = require('node:fs');
const sleep = require('node:timers/promises').setTimeout;
const frames = [];
for (let sequence = 1; sequence <= ${count}; sequence++) {
  for (const text of ['intermediate', 'settled']) {
    frames.push({event:'pi_transcript', id, generation, sequence, entries:[{kind:'text', text}]});
  }
}
frames.push({event:'pi_local_tool', id, generation, name:'trace', failure:null});
(async () => {
  fs.writeFileSync(${JSON.stringify(ready)}, '');
  while (!fs.existsSync(${JSON.stringify(gate)})) await sleep(5);
  if (${detached}) {
    const reader = require('node:readline').createInterface({input:process.stdin});
    reader.once('line', line => {
      if (JSON.parse(line).ok !== true) process.exitCode = 1;
      reader.close();
    });
    frames.push({event:'pi_detach', id, generation, call_id:'detach', cursors:[0,0,0]});
  } else {
    frames.push({event:'pi_cursors', id, generation, cursors:[0,0,0]});
  }
  process.stdout.write(frames.map(frame => JSON.stringify(frame)).join('\\n')+'\\n',
    () => fs.writeFileSync(${JSON.stringify(sent)}, ''));
})();
`);
    const [, host, worker] = binaries;
    const run = start(context, host, [file, worker, '--pi-node', shim], process.env);
    await run.wait(frame => frame.event === 'started' && frame.id === dispatch);
    for (let attempt = 0; attempt < 250 && !existsSync(ready); attempt++) await sleep(10);
    assert(existsSync(ready), 'worker must be ready before holding the fixture write lock');
    const lock = new Store(file);
    try {
      lock.database.exec('BEGIN IMMEDIATE');
      try {
        writeFileSync(gate, '');
        for (let attempt = 0; attempt < 250 && !existsSync(sent); attempt++) await sleep(10);
        assert(existsSync(sent), 'worker transcript must reach the pipe while writes are held');
      } finally {
        lock.database.exec('COMMIT');
      }
    } finally {
      lock.close();
    }
    await run.wait(frame => ['finished', 'needs_check'].includes(frame.event) && frame.id === dispatch);
    inspect(store => {
      assert.equal(store.database.prepare('SELECT status FROM team_dispatch WHERE id=?').get(dispatch).status, 'finished');
      const transcript = store.list(`agent-transcript:A:${dispatch}:`);
      assert.equal(transcript.length, count);
      assert(transcript.every(frame => frame.entries[0].text === 'settled'));
      const events = store.database.prepare('SELECT event FROM runtime_trace ORDER BY seq').all()
        .map(row => JSON.parse(row.event));
      assert.deepEqual(events.map(event => event.kind), ['run_started', 'tool_started', 'tool_finished', 'run_finished']);
    });
  });

test('memory pressure keeps automatic work pending and rejects manual runs before claim',
  {skip: process.platform === 'win32'}, async context => {
    const {file, inspect} = fixture();
    inspect(store => new SqliteDispatch(store).enqueue(7, 'A', {replyMode: 'user_chat'}));
    const [front, host, dispatch] = binaries;
    const candidate = start(context, front, ['serve-runtime', file, host, dispatch, '--pi-node', process.execPath, '--memory_limit', '1'],
      {...process.env, TEAMHARNESS_FIXTURE_EXIT_ON_STDIN_EOF: '1'});
    const {address} = await candidate.wait(frame => frame.address);
    const state = async () => (await fetch(`http://${address}/api/v2/state`)).json();
    const queued = await state();
    assert.equal(queued.memory_limit_mib, 1);
    assert.equal(queued.memory_blocked, true);
    const request = endpoint => fetch(`http://${address}/api/v2/${endpoint}`, {method: 'POST',
      headers: {'Content-Type': 'application/json'}, body: JSON.stringify(endpoint === 'run' ? {agent: 'B', prompt: 'test'} : {})});
    const response = await request('run');
    assert.equal(response.status, 503);
    const failure = await response.json();
    assert.equal(failure.error, 'memory_limit');
    assert.match(failure.message, /内存不足/);
    inspect(store => assert.deepEqual(store.database.prepare('SELECT status FROM team_dispatch').all()
      .map(row => row.status), ['pending']));
    assert.equal((await request('stop')).status, 200);
    assert.equal((await state()).memory_blocked, false);
  });

test('startup reservations across hosts expire while the first worker is still alive',
  {skip: process.platform === 'win32', timeout: 15000}, async context => {
    const {file, work, inspect} = fixture();
    const peer = join(work, 'direct.r5-runtime', 'peer.manual-dispatch-fixture.sqlite');
    inspect(store => store.database.prepare('VACUUM INTO ?').run(peer));
    const shim = join(work, 'hold-worker');
    writeWorkerShim(shim, `process.stdin.resume();`);
    const [, host, worker] = binaries;
    const launch = database => start(context, host, [database, worker, '--pi-node', shim],
      {...process.env, TEAMHARNESS_MEMORY_LIMIT: '480'});
    inspect(store => new SqliteDispatch(store).enqueue(7, 'A', {replyMode: 'user_chat'}));
    const first = launch(file);
    await first.wait(frame => frame.event === 'started');
    const secondStore = new Store(peer);
    try {
      new SqliteDispatch(secondStore).enqueue(7, 'B', {replyMode: 'user_chat'});
      const second = launch(peer);
      const ready = await second.wait(frame => frame.event === 'ready');
      assert(ready.nextDeadline > 0);
      assert.equal(secondStore.database.prepare('SELECT status FROM team_dispatch').get().status, 'pending');
      await second.wait(frame => frame.event === 'started');
      assert.equal(first.child.exitCode, null);
      first.child.stdin.end();
      await first.closed;
    } finally { secondStore.close(); }
  });

test('session limit clamps saved concurrency without rewriting it and rejects larger updates', async context => {
  const {file, inspect} = fixture();
  inspect(store => store.put('conversation-concurrency', 8));
  const [front, host, dispatch] = binaries;
  const candidate = start(context, front, ['serve-runtime', file, host, dispatch, '--pi-node', process.execPath],
    {...process.env, TEAMHARNESS_FIXTURE_EXIT_ON_STDIN_EOF: '1', TEAMHARNESS_SESSION_LIMIT: '2'});
  const {address} = await candidate.wait(frame => frame.address);
  const api = `http://${address}/api/v2`;
  const state = await (await fetch(`${api}/state`)).json();
  assert.equal(state.concurrency, 2);
  assert.deepEqual(state.permission.concurrency_range, [1, 2]);
  const update = concurrency => fetch(`${api}/permission`, {method: 'PATCH',
    headers: {'Content-Type': 'application/json'}, body: JSON.stringify({concurrency})});
  const denied = await update(3);
  assert.equal(denied.ok, false);
  assert.match(await denied.text(), /1–2/);
  inspect(store => assert.equal(store.get('conversation-concurrency'), 8));
  const accepted = await update(1);
  assert.equal(accepted.status, 200);
  assert.equal((await accepted.json()).concurrency, 1);
});

test('mention interrupts A, preloads running B and leaves idle C asleep', {timeout: 15000}, async context => {
  const {file, inspect} = fixture();
  const [front, host, dispatch] = binaries;
  const candidate = start(context, front, ['serve-runtime', file, host, dispatch, '--pi-node', process.execPath],
    {...process.env, TEAMHARNESS_FIXTURE_EXIT_ON_STDIN_EOF: '1'});
  const {address} = await candidate.wait(frame => frame.address);
  inspect(store => {
    const queue = new SqliteDispatch(store);
    assert(queue.claim(queue.enqueue(7, 'B', {}), 7));
  });
  const response = await fetch(`http://${address}/api/v2/chat`, {
    method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify({text:'@A 处理预览'})});
  assert.equal(response.status, 200, await response.text());
  inspect(store => {
    const ledger = new Ledger(store, {teamId:'fixture'});
    const latest = (name, wake) => ledger.preload(name, {wake}).messages.find(item => item.streamKind === 'user');
    assert.equal(latest('A', true).delivery, 'interrupt');
    assert.equal(latest('B', false).delivery, 'preload');
    assert.equal(latest('C', false), undefined);
    assert.equal(latest('C', true).delivery, 'deferred');
    assert.deepEqual(store.database.prepare("SELECT agent FROM team_dispatch WHERE json_extract(context,'$.chatSeq')>0")
      .all().map(row => row.agent), ['A']);
  });
});

test('record-only chat delivers visible context without dispatch or mention interrupts', {timeout: 15000}, async context => {
  const {file, inspect} = fixture();
  const [front, host, dispatch] = binaries;
  const candidate = start(context, front, ['serve-runtime', file, host, dispatch, '--pi-node', process.execPath],
    {...process.env, TEAMHARNESS_FIXTURE_EXIT_ON_STDIN_EOF: '1'});
  const {address} = await candidate.wait(frame => frame.address);
  const text = '@all 只记录此条测试上下文';
  const response = await fetch(`http://${address}/api/v2/chat`, {
    method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify({text, run: false}),
    signal: AbortSignal.timeout(4000),
  });
  const receipt = await response.json();
  assert.equal(response.status, 200, JSON.stringify(receipt));
  assert.equal(receipt.message.body, text);
  assert.deepEqual(receipt.message.targets, ['A', 'B', 'C']);
  assert.equal(receipt.deferred, true);
  assert.deepEqual(receipt.stopped, []);
  inspect(store => {
    assert.equal(store.get('control:run-generation'), 7);
    assert.equal(store.database.prepare('SELECT count(*) AS count FROM team_dispatch').get().count, 0);
    assert.equal(store.database.prepare("SELECT count(*) AS count FROM stream WHERE kind='user'").get().count, 1);
    const ledger = new Ledger(store, {teamId: 'fixture'});
    const busy = ledger.preload('A', {wake: false});
    assert.deepEqual(busy.messages, []);
    assert.equal(busy.chatCursor, 0);
    const awake = ledger.preload('A', {chatCursor: busy.chatCursor, wake: true});
    assert.equal(awake.messages[0].delivery, 'deferred');
    assert(awake.messages[0].content[0].text.includes(text));
    assert.deepEqual(ledger.preload('A', awake).messages, []);
  });
});

test('Rust state counts active background work without disclosing its contents', {timeout: 15000}, async context => {
  const {work, file, inspect} = fixture();
  context.after(() => rmSync(work, {recursive: true, force: true}));
  const [front, host, worker] = binaries;
  const candidate = start(context, front, ['serve-runtime', file, host, worker, '--pi-node', process.execPath],
    {...process.env, TEAMHARNESS_FIXTURE_EXIT_ON_STDIN_EOF: '1'});
  const {address} = await candidate.wait(frame => frame.address);
  const load = async () => {
    const response = await fetch(`http://${address}/api/v2/state`, {signal: AbortSignal.timeout(2500)});
    assert.equal(response.status, 200);
    return response.json();
  };
  const marker = 'private-async-fixture';
  const job = inspect(store => {
    const origin = new SqliteDispatch(store).enqueue(7, 'A', {policyGoal: 'G-0001'});
    store.database.prepare("UPDATE team_dispatch SET status='finished' WHERE id=?").run(origin);
    store.put('goal:G-0001', {id: 'G-0001', objective: '后台目标', status: 'running'});
    const pending = {agent: 'A', generation: 7, origin, job: `${origin}-1`, name: marker, delegated: 1, wake: 1};
    store.put(`async-tool:${pending.job}`, pending);
    store.put(`async-tool:${origin}-2`, {...pending, job: `${origin}-2`, generation: 6});
    return pending;
  });
  const pending = await load();
  assert.deepEqual(pending.running, []);
  assert.equal(pending.pending_async_tools, 1);
  assert.deepEqual(pending.background_goal_ids, ['G-0001']);
  assert(!JSON.stringify(pending).includes(marker));
  inspect(store => store.put(`async-tool:${job.job}`, {...job, wake: 0, result: {ok: true, text: marker}}));
  const settled = await load();
  assert.equal(settled.pending_async_tools, 0);
  assert.deepEqual(settled.background_goal_ids, []);
  assert(!JSON.stringify(settled).includes(marker));
  assert(!Object.hasOwn(settled, 'background_waits'));
});

test('reception resume wakes background results, not discarded chat', {timeout: 15000}, async context => {
  const {work, file, inspect} = fixture();
  const job = '1-1';
  inspect(store => {
    store.put('agent-reception:A', {blocked: true});
    store.put(`async-tool:${job}`, {agent: 'A', generation: 7, origin: 1, job, name: 'trace',
      wake: 0, result: {ok: true, result: {fixture: true}}});
    const queue = new SqliteDispatch(store);
    queue.enqueue(7, 'A', {replyMode: 'user_chat', prompt: 'paused chat'});
    queue.enqueue(7, 'A', {replyMode: 'user_chat', asyncWake: true, asyncJob: `async-tool:${job}`});
  });
  const shim = join(work, 'synthetic-pi');
  writeWorkerShim(shim, `
const {DatabaseSync} = require('node:sqlite');
const store = new DatabaseSync(database, {readOnly:true});
const {context} = store.prepare('SELECT context FROM team_dispatch WHERE id=?').get(id);
store.close();
if (JSON.parse(context).asyncJob === 'async-tool:${job}')
  process.stdout.write(JSON.stringify({event:'async_tool_ack',jobs:['${job}'],id,generation})+'\\n');
process.stdout.write(JSON.stringify({event:'pi_cursors',cursors:[0,0,0],id,generation})+'\\n');
`);
  const [front, host, dispatch] = binaries;
  const candidate = start(context, front, ['serve-runtime', file, host, dispatch, '--pi-node', shim],
    {...process.env, TEAMHARNESS_FIXTURE_EXIT_ON_STDIN_EOF: '1'});
  const {address} = await candidate.wait(frame => frame.address);
  const endpoint = `http://${address}/api/v2/conversations/default/agents/A/reception`;
  const resume = await fetch(endpoint, {method: 'PATCH', headers: {'content-type': 'application/json'},
    body: JSON.stringify({blocked: false}), signal: AbortSignal.timeout(4000)});
  const receipt = await resume.json();
  assert.equal(resume.status, 200, JSON.stringify(receipt));
  assert.deepEqual(receipt, {agent: 'A', blocked: false});
  const dispatches = () => inspect(store => store.database.prepare(
    `SELECT status,json_extract(context,'$.asyncJob') AS job,
       json_extract(context,'$.backgroundResult.outcome') AS outcome FROM team_dispatch ORDER BY id`).all());
  for (let attempt = 0; attempt < 200 && !dispatches().some(row => row.status === 'finished' && row.job); attempt++) {
    await sleep(15);
  }
  assert.deepEqual(dispatches().map(row => [row.status, row.job, row.outcome]), [
    ['discarded', null, null], ['discarded', `async-tool:${job}`, null], ['finished', `async-tool:${job}`, null],
  ]);
  assert.equal(inspect(store => store.get(`async-tool:${job}`)), undefined);
});

test('Rust coalesces peer wakeups after a worker commits its inbox cursor', {timeout: 15000}, async context => {
  const {work, file, inspect} = fixture();
  const ids = inspect(store => {
    const queue = new SqliteDispatch(store);
    return {
      active: queue.enqueue(7, 'A', {replyMode: 'user_chat'}),
      firstRead: queue.enqueue(7, 'A', {replyMode: 'peer_message', inboxSeq: 1}),
      secondRead: queue.enqueue(7, 'A', {replyMode: 'peer_message', inboxSeq: 2}),
      unread: queue.enqueue(7, 'A', {replyMode: 'peer_message', inboxSeq: 3}),
      otherAgent: queue.enqueue(7, 'B', {replyMode: 'peer_message', inboxSeq: 2}),
      nextTask: queue.enqueue(7, 'A', {replyMode: 'user_chat', prompt: 'independent user request'}),
    };
  });
  const shim = join(work, 'synthetic-pi');
  writeWorkerShim(shim, `
const inbox = id === ${ids.active} ? 2 : id === ${ids.unread} ? 3 : id === ${ids.otherAgent} ? 2 : 0;
process.stdout.write(JSON.stringify({event:'pi_cursors', id, generation, cursors:[0,inbox,0]})+'\\n');
`);
  const [, host, dispatch] = binaries;
  const run = start(context, host, [file, dispatch, '--pi-node', shim], process.env);
  for (const id of [ids.active, ids.unread, ids.otherAgent, ids.nextTask]) {
    await run.wait(frame => frame.event === 'finished' && frame.id === id);
  }
  inspect(store => {
    const state = store.database.prepare('SELECT id,status,claimant_pid FROM team_dispatch ORDER BY id').all();
    assert(state.every(row => row.status === 'finished'));
    assert.deepEqual(state.filter(row => row.claimant_pid === null).map(row => row.id), [ids.firstRead, ids.secondRead]);
    assert.equal(store.database.prepare("SELECT inbox_cursor FROM ledger_agent_state WHERE agent='A'").get().inbox_cursor, 3);
  });
});

test('emergency pressure kills only the tracked worker and records an uncertain outcome',
  {skip: !['darwin', 'linux'].includes(process.platform), timeout: 15000}, async context => {
    const {work, file, inspect} = fixture();
    inspect(store => new SqliteDispatch(store).enqueue(7, 'A', {replyMode: 'user_chat'}));
    const shim = join(work, 'pressure-pi');
    writeWorkerShim(shim, `
if (require('node:v8').getHeapStatistics().heap_size_limit > 640 * 1048576) process.exit(2);
globalThis.pressure = Buffer.alloc(360 * 1048576, 1);
process.stdin.resume();
`);
    const [, host, dispatch] = binaries;
    const run = start(context, host, [file, dispatch, '--pi-node', shim],
      {...process.env, TEAMHARNESS_MEMORY_LIMIT: '360'});
    const {id} = await run.wait(frame => frame.event === 'started');
    await run.wait(frame => frame.event === 'needs_check' && frame.id === id);
    assert.equal(run.child.exitCode, null);
    inspect(store => {
      const row = store.database.prepare('SELECT context FROM team_dispatch WHERE id=?').get(id);
      assert.equal(JSON.parse(row.context).needsCheckReason, 'worker_memory_limit');
    });
  });

test('a memory-blocked Bash waits inside the host and runs once without a denial',
  {skip: process.platform === 'win32'}, async context => {
    const {work, file, inspect} = fixture();
    const workspace = join(work, 'workspace');
    mkdirSync(workspace);
    const info = lstatSync(workspace, {bigint: true});
    inspect(store => {
      store.put('conversation-permission', 'full-access');
      store.put('fixture:rust-r4-tool-policy:A', {tools: ['bash']});
      new SqliteDispatch(store).enqueue(7, 'A', {replyMode: 'user_chat'});
    });
    const shim = join(work, 'memory-pi');
    const receipt = join(work, 'receipt');
    writeWorkerShim(shim, `
require('node:readline').createInterface({input:process.stdin}).once('line', line => {
  require('node:fs').writeFileSync(${JSON.stringify(receipt)}, line);
  process.stdout.write(JSON.stringify({event:'pi_cursors', id, generation, cursors:[0,0,0]})+'\\n', () => process.exit());
});
process.stdout.write(JSON.stringify({event:'tool_request', id, generation, name:'bash',
  call_id:'probe', observed_broadcast_seq:0, args:{command:'ulimit -Sc; ulimit -Hc; echo started >> started'}})+'\\n');
`);
    const [, host, dispatch] = binaries;
    const run = start(context, host, [file, dispatch, '--pi-node', shim, '--workspace-root', workspace,
      '--workspace-root-identity', `${info.dev}:${info.ino}`], {...process.env, TEAMHARNESS_MEMORY_LIMIT: '360',
      TEAMHARNESS_ENABLE_FULL_ACCESS: '1'});
    await run.wait(frame => frame.event === 'started');
    await sleep(200);
    assert.equal(existsSync(receipt), false);
    assert.equal(existsSync(join(workspace, 'started')), false);
    await run.wait(frame => frame.event === 'finished');
    assert.equal(JSON.parse(readFileSync(receipt, 'utf8')).ok, true);
    assert.equal(JSON.parse(readFileSync(receipt, 'utf8')).result.stdout, '0\n0\n');
    assert.equal(readFileSync(join(workspace, 'started'), 'utf8'), 'started\n');
    inspect(store => assert.equal(store.database.prepare(
      "SELECT count(*) AS total FROM audit_event WHERE tool='bash'").get().total, 1));
  });

test('4 GiB allows 16 concurrent lightweight async Bash jobs after startup bursts',
  {skip: !['darwin', 'linux'].includes(process.platform), timeout: 15000}, async context => {
    const {work, file, inspect} = fixture();
    const workspace = join(work, 'workspace');
    mkdirSync(workspace);
    const info = lstatSync(workspace, {bigint: true});
    assert.equal(spawnSync('mkfifo', [join(workspace, 'barrier')]).status, 0);
    inspect(store => {
      store.put('conversation-permission', 'full-access');
      store.put('fixture:rust-r4-tool-policy:A', {tools: ['bash']});
      new SqliteDispatch(store).enqueue(7, 'A', {replyMode: 'user_chat'});
    });
    const shim = join(work, 'memory-pi');
    writeWorkerShim(shim, `
process.stdin.resume();
const send = frame => process.stdout.write(JSON.stringify({id, generation, name:'bash', ...frame})+'\\n');
for (let index = 1; index <= 16; index++) {
  const job = id + '-' + index;
  send({event:'async_tool_begin', call_id:'begin-' + index, job});
  send({event:'tool_request', async_job:job, call_id:job, observed_broadcast_seq:0,
    args:{command:'echo ' + index + ' >> started; read -r line < barrier'}});
}
`);
    const [, host, dispatch] = binaries;
    const run = start(context, host, [file, dispatch, '--pi-node', shim, '--workspace-root', workspace,
      '--workspace-root-identity', `${info.dev}:${info.ino}`], {...process.env, TEAMHARNESS_ENABLE_FULL_ACCESS: '1',
      TEAMHARNESS_MEMORY_LIMIT: '4096'});
    await run.wait(frame => frame.event === 'started');
    const marker = join(workspace, 'started');
    const count = () => existsSync(marker) ? new Set(readFileSync(marker, 'utf8').trim().split('\n')).size : 0;
    for (let attempt = 0; attempt < 80 && count() < 16; attempt++) await sleep(100);
    assert.equal(count(), 16);
    inspect(store => assert.equal(store.database.prepare(
      "SELECT count(*) AS total FROM records WHERE key GLOB 'async-tool:*' AND json_type(value,'$.result') IS NULL"
    ).get().total, 16));
    run.child.stdin.write('stop\n');
    await run.wait(frame => frame.event === 'stopped');
  });

test('Bash RSS watchdog stops a heavy descendant, releases its permit and lets the next command run',
  {skip: !['darwin', 'linux'].includes(process.platform), timeout: 15000}, async context => {
    const {work, file, inspect} = fixture();
    const workspace = join(work, 'workspace');
    mkdirSync(workspace);
    const info = lstatSync(workspace, {bigint: true});
    inspect(store => {
      store.put('conversation-permission', 'full-access');
      store.put('fixture:rust-r4-tool-policy:A', {tools: ['bash']});
      new SqliteDispatch(store).enqueue(7, 'A', {replyMode: 'user_chat'});
    });
    const shim = join(work, 'memory-pi');
    const receipt = join(work, 'receipt');
    const heavy = `"${process.execPath}" -e 'global.data=Buffer.alloc(64*1024*1024,1);setInterval(()=>{},1000)' & wait`;
    writeWorkerShim(shim, `
const replies = [];
const send = (call_id, command) => process.stdout.write(JSON.stringify({event:'tool_request', id, generation,
  name:'bash', call_id, observed_broadcast_seq:0, args:{command,timeout:4}})+'\\n');
require('node:readline').createInterface({input:process.stdin}).on('line', line => {
  replies.push(JSON.parse(line));
  if (replies.length === 1) return send('small','printf alive');
  require('node:fs').writeFileSync(${JSON.stringify(receipt)}, JSON.stringify(replies));
  process.stdout.write(JSON.stringify({event:'pi_cursors', id, generation, cursors:[0,0,0]})+'\\n', () => process.exit());
});
send('heavy',${JSON.stringify(heavy)});
`);
    const [, host, dispatch] = binaries;
    const run = start(context, host, [file, dispatch, '--pi-node', shim, '--workspace-root', workspace,
      '--workspace-root-identity', `${info.dev}:${info.ino}`], {...process.env, TEAMHARNESS_ENABLE_FULL_ACCESS: '1',
      TEAMHARNESS_MEMORY_LIMIT: '740', TEAMHARNESS_PER_BASH_MB: '40'});
    await run.wait(frame => frame.event === 'finished');
    const [heavyReply, smallReply] = JSON.parse(readFileSync(receipt, 'utf8'));
    assert.equal(heavyReply.error, 'bash_memory_limit');
    assert.equal(smallReply.result.stdout, 'alive');
    inspect(store => assert.equal(store.database.prepare(
      "SELECT count(*) AS total FROM audit_event WHERE tool='bash' AND reason='bash_memory_limit'").get().total, 1));
  });

test('a crashed worker closes its foreground Bash trace without pretending to know the outcome',
  {timeout: 15_000, skip: process.platform !== 'darwin'}, async context => {
    const {work, file, inspect} = fixture();
    const workspace = join(work, 'workspace');
    mkdirSync(workspace);
    const info = lstatSync(workspace, {bigint: true});
    const id = inspect(store => {
      store.put('conversation-permission', 'workspace-write');
      store.put('fixture:rust-r4-tool-policy:A', {tools: ['bash']});
      return new SqliteDispatch(store).enqueue(7, 'A', {replyMode: 'user_chat'});
    });
    const shim = join(work, 'synthetic-pi');
    writeWorkerShim(shim, `
process.stdin.resume();
process.stdout.write(JSON.stringify({event:'tool_request', id, generation, name:'bash',
  call_id:'probe', observed_broadcast_seq:0,
  args:{command:'mkfifo pending && printf started > started.tmp && mv started.tmp started; cat pending', timeout:25}})+'\\n');
`);
    const [, host, dispatch] = binaries;
    const run = start(context, host, [file, dispatch, '--pi-node', shim, '--workspace-root', workspace,
      '--workspace-root-identity', `${info.dev}:${info.ino}`], process.env);
    const started = await run.wait(frame => frame.event === 'started' && frame.id === id);
    for (let attempt = 0; attempt < 200 && !existsSync(join(workspace, 'started')); attempt++) await sleep(15);
    assert.equal(readFileSync(join(workspace, 'started'), 'utf8'), 'started');
    process.kill(started.pid, 'SIGKILL');
    await run.wait(frame => frame.event === 'needs_check' && frame.id === id);
    const events = inspect(store => store.database.prepare('SELECT event FROM runtime_trace ORDER BY seq').all()
      .map(row => JSON.parse(row.event)));
    assert.deepEqual(events.map(({kind, code}) => [kind, code]), [
      ['run_started', undefined], ['tool_started', undefined],
      ['tool_failed', 'unknown_outcome'], ['run_cancelled', 'unknown_outcome'],
    ]);
    assert.equal(events[2].step_id, events[1].step_id);
    assert.equal(events[2].run_id, events[1].run_id);
  });

test('Rust rejects a child-bound send after the persisted generation advances', {timeout: 15000}, async context => {
  const {work, file, inspect} = fixture();
  inspect(store => new SqliteDispatch(store).enqueue(7, 'A', {replyMode: 'user_chat'}));
  const shim = join(work, 'synthetic-pi');
  writeWorkerShim(shim, `
const lines = require('node:readline').createInterface({input: process.stdin});
process.stdout.write(JSON.stringify({event:'stale_fixture_ready', id, generation})+'\\n');
lines.on('line', line => {
  if (line === 'finish') process.stdout.write(JSON.stringify({event:'tool_request', id, generation,
    name:'send_message', call_id:'late', observed_broadcast_seq:0,
    args:{targets:['B'],text:'stale synthetic body'}})+'\\n');
  else if (line.startsWith('{')) {
    const result = JSON.parse(line);
    process.stdout.write(JSON.stringify({event:'stale_fixture_result',id,generation,
      ok:result.ok,error:result.error})+'\\n', () => process.exit(1));
  }
});
`);
  const [, host, dispatch] = binaries;
  const run = start(context, host, [file, dispatch, '--pi-node', shim], process.env);
  const started = await run.wait(frame => frame.event === 'stale_fixture_ready');
  inspect(store => store.put('control:run-generation', 8));
  run.child.stdin.write(`release ${started.id}\n`);
  const result = await run.wait(frame => frame.event === 'stale_fixture_result');
  assert.equal(result.ok, false);
  assert.equal(result.error, 'control_stop');
  run.child.stdin.write('refresh\n');
  await sleep(50);
  inspect(store => {
    assert.equal(store.database.prepare('SELECT count(*) AS count FROM ledger_message').get().count, 0);
    assert.equal(store.database.prepare("SELECT count(*) AS count FROM team_dispatch WHERE agent='B'").get().count, 0);
  });
});
