import assert from 'node:assert/strict';
import {spawn, spawnSync} from 'node:child_process';
import {once} from 'node:events';
import {mkdirSync, mkdtempSync, readFileSync, writeFileSync} from 'node:fs';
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
import {settingsFor} from './accept.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const build = join(root, 'tmp/g86-build');

function checked(command, args) {
  const result = spawnSync(command, args, {cwd: root, encoding: 'utf8', timeout: 90000});
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
}

const [front, host, dispatch] = ['r5-sealed-api', 'team-runtime-host', 'sqlite-manual-dispatch'].map(crate => {
  checked(process.env.CARGO ?? join(process.env.HOME, '.cargo/bin/cargo'),
    ['build', '--locked', '--offline', '--target-dir', build, '--manifest-path', `src/prototypes/${crate}/Cargo.toml`]);
  return join(build, 'debug', `teamharness-${crate}`);
});

test('Pi uses candidate Rust event and task tools without changing workflow status',
  {timeout: 30000}, async context => {
    const work = mkdtempSync(join(root, 'tmp/g102-ledger-'));
    const runtime = join(work, 'ledger.r5-runtime');
    mkdirSync(runtime);
    const file = join(runtime, 'team.manual-dispatch-fixture.sqlite');
    const seed = new Store(file);
    let task;
    try {
      for (const marker of ['rust-r4-candidate', 'rust-manual-dispatch', 'r5-runtime-writer']) seed.put(`fixture:${marker}`, true);
      seed.put('fixture:rust-r4-recovery-team', 'fixture');
      seed.put('control:run-generation', 7);
      seed.put('active-profile', 'local');
      const ledger = new Ledger(seed, {teamId: 'fixture', participants: ['A']});
      task = ledger.createTask({title: '原任务', goal: '原目标', acceptance: '合成标准', owner: 'A',
        grantId: ledger.issueGrant({kind: 'new_task', message: '合成用户授权'}).id});
      new SqliteDispatch(seed);
      new Trace(seed).initialize();
    } finally { seed.close(); }

    const key = join(work, 'key.pem');
    const cert = join(work, 'cert.pem');
    checked('openssl', ['req', '-x509', '-nodes', '-newkey', 'rsa:2048', '-days', '1',
      '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1', '-keyout', key, '-out', cert]);
    const eventId = 'E-0001';
    const planId = 'E-0002';
    const taskId = task.id;
    const validate = (id, status, revision) => value => {
      assert.equal(value.id, id);
      assert.equal(value.status, status);
      assert.equal(value.revision, revision);
    };
    const invalidStatus = value => assert.match(value, /status 仅用于列表筛选/);
    const steps = [
      ['team_event', {action: 'create', title: '禁止创建', assignee: ['Z']}, value => assert.match(value, /^targets:/)],
      ['team_event', {action: 'create', title: '独立事项', spec: '原正文', assignee: ['A']}, value => {
        validate(eventId, 'proposed', 1)(value);
        assert.equal(value.task_id, null);
        assert.equal(value.created_by, 'A');
      }],
      ['team_event', {action: 'create', kind: 'plan', parent_event_id: eventId, title: '独立计划'}, value => {
        validate(planId, 'proposed', 1)(value);
        assert.equal(value.parent_event_id, eventId);
        assert.equal(value.task_id, null);
      }],
      ['team_event', {action: 'list', parent_event_id: eventId, status: 'proposed'}, value =>
        assert.deepEqual(value.map(row => row.id), [planId])],
      ['team_event', {action: 'read', event_id: eventId}, value => assert.equal(value.spec, '原正文')],
      ['team_event', {action: 'update', event_id: eventId, status: 'done', title: '禁止修改'}, invalidStatus],
      ['team_event', {action: 'update', event_id: eventId, spec: '候选更新正文'}, validate(eventId, 'proposed', 2)],
      ['team_task', {action: 'create', title: '禁止创建'}, value => assert.match(value, /^arguments:/)],
      ['team_task', {action: 'get', task_id: taskId}, validate(taskId, 'active', 1)],
      ['team_task', {action: 'update', task_id: taskId, status: 'done'}, invalidStatus],
      ['team_task', {action: 'edit', task_id: taskId, priority: 4, goal: '新目标'}, validate(taskId, 'active', 2)],
      ['team_task', {action: 'list', status: 'active'}, value => {
        assert.deepEqual(value.map(row => row.id), [taskId]);
        assert.equal(value[0].priority, 4);
      }],
      ['stop_working', {action: 'stop', reason: '核验完成'}],
    ];
    let calls = 0;
    const failures = [];
    const server = createServer({cert: readFileSync(cert), key: readFileSync(key)}, async (request, response) => {
      try {
        assert.equal(request.url, '/v1/chat/completions');
        let raw = '';
        for await (const chunk of request) raw += chunk;
        const body = JSON.parse(raw);
        assert.equal(body.stream, true);
        const names = body.tools.map(entry => entry.function.name).sort();
        assert.deepEqual(names, ['broadcast_to_team', 'handoff', 'reply_message', 'send_message_to_team_member',
          'stop_working', 'team_event', 'team_task']);
        const call = calls++;
        if (call) {
          const result = body.messages.find(message => message.tool_call_id === `tool-${call - 1}`);
          assert(result, `missing tool result ${call - 1}`);
          const content = /^(arguments|targets):/.test(result.content) ? result.content : JSON.parse(result.content);
          steps[call - 1][2](content);
        }
        const [name, args] = steps[call];
        const delta = {tool_calls: [{index: 0, id: `tool-${call}`, type: 'function',
          function: {name, arguments: JSON.stringify(args)}}]};
        const frame = (value, reason) => `data: ${JSON.stringify({choices: [
          {index: 0, delta: value, finish_reason: reason},
        ]})}\n\n`;
        response.writeHead(200, {'Content-Type': 'text/event-stream'});
        response.end(frame(delta, null) + frame({}, 'tool_calls') + 'data: [DONE]\n\n');
      } catch (error) {
        failures.push(error.message);
        response.destroy();
      }
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    context.after(async () => {
      server.closeAllConnections();
      await new Promise(done => server.close(done));
    });
    const config = join(work, 'provider.json');
    writeFileSync(config, JSON.stringify({active: 'local', profiles: {local: {
      ...settingsFor(work), provider_id: 'loopback', model: 'local', network: true, timeout_ms: 5000,
      tools: ['team_event', 'team_task'], max_turns: 20,
      base_url: `https://127.0.0.1:${server.address().port}/v1`, credential_ref: 'env:G102_PROVIDER_KEY',
    }}}));
    const child = spawn(front, ['serve-runtime', file, host, dispatch, '--pi-node', process.execPath],
      {cwd: root, env: {...process.env, [providerConfigEnv]: config, G102_PROVIDER_KEY: 'synthetic-only',
        NODE_EXTRA_CA_CERTS: cert, TEAMHARNESS_FIXTURE_EXIT_ON_STDIN_EOF: '1'}, stdio: ['pipe', 'pipe', 'pipe']});
    const closed = once(child, 'close');
    let diagnostics = '';
    child.stderr.on('data', chunk => { diagnostics += chunk; });
    context.after(async () => {
      child.stdin.end();
      const guard = setTimeout(() => child.kill(), 3000);
      try { await closed; } finally { clearTimeout(guard); }
    });
    const output = createInterface({input: child.stdout});
    const ready = await Promise.race([once(output, 'line'), closed.then(() => null)]);
    assert(ready, diagnostics);
    const {address} = JSON.parse(ready[0]);
    assert.match(address, /^127\.0\.0\.1:\d+$/);
    assert.notEqual(address, '127.0.0.1:8765');
    const send = await fetch(`http://${address}/api/v2/chat`, {method: 'POST', signal: AbortSignal.timeout(2500),
      headers: {'Content-Type': 'application/json'}, body: JSON.stringify({text: '请维护团队事项和任务'})});
    assert.equal(send.status, 200);
    let state;
    for (let attempt = 0; attempt < 350; attempt++) {
      const response = await fetch(`http://${address}/api/v2/state`, {signal: AbortSignal.timeout(2500)});
      assert.equal(response.status, 200);
      state = await response.json();
      if (failures.length || (calls === steps.length && !state.running.length && !state.queued.length)) break;
      await sleep(20);
    }
    assert.deepEqual(failures, [], diagnostics);
    assert.equal(calls, steps.length, diagnostics);
    assert.deepEqual(state.running, []);
    assert.deepEqual(state.dispatch_needs_check, []);
    assert.deepEqual(state.tasks.map(row => [row.id, row.status, row.goal]), [[taskId, 'active', '新目标']]);
    assert.deepEqual(state.events.map(row => [row.id, row.status, row.task_id]).sort(),
      [[eventId, 'proposed', null], [planId, 'proposed', null]]);
    assert.equal(state.events.find(row => row.id === eventId).title, '独立事项');
    const reopened = new Store(file);
    try {
      const ledger = new Ledger(reopened, {teamId: 'fixture'});
      assert.equal(ledger.getEvent(eventId).spec, '候选更新正文');
      assert.equal(ledger.getEvent(planId).parent_event_id, eventId);
      assert.equal(ledger.getTask(taskId).priority, 4);
      assert(ledger.view({query: '候选更新正文'}).hits.some(row => row.ref_id === eventId));
    } finally { reopened.close(); }
  });
