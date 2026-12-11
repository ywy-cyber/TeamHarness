import assert from 'node:assert/strict';
import {spawn, spawnSync} from 'node:child_process';
import {once} from 'node:events';
import {mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {createServer} from 'node:https';
import {join} from 'node:path';
import {createInterface} from 'node:readline';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {setTimeout as sleep} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';
import {Ledger} from '../src/infrastructure/ledger.mjs';
import {SqliteDispatch} from '../src/infrastructure/sqlite-dispatch.mjs';
import {Store} from '../src/infrastructure/store.mjs';
import {Trace} from '../src/infrastructure/trace.mjs';
import {providerConfigEnv} from '../src/prototypes/team-runtime-host/provider-settings.mjs';
import {settingsFor} from './accept.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const binaries = process.env.RUST_HOST_REVIEW_BIN_DIR ?? join(root, 'tmp/g122-target/debug');
const binary = name => join(binaries, `teamharness-${name}`);

async function eventually(check, diagnostics) {
  for (let attempt = 0; attempt < 300; attempt++) {
    const result = await check();
    if (result) return result;
    await sleep(20);
  }
  assert.fail(diagnostics());
}

for (const wait of [false, true]) {
  test(`real Pi review round trip (${wait ? 'default wait' : 'requester continues'})`,
    {timeout: 20000}, async context => {
      const work = mkdtempSync(join(root, 'tmp/g122-review-'));
      const runtime = join(work, 'isolated.r5-runtime');
      mkdirSync(runtime);
      const file = join(runtime, 'team.manual-dispatch-fixture.sqlite');
      const store = new Store(file);
      let event;
      try {
        for (const marker of ['rust-r4-candidate', 'rust-manual-dispatch', 'r5-runtime-writer']) {
          store.put(`fixture:${marker}`, true);
        }
        store.put('fixture:rust-r4-recovery-team', 'fixture');
        store.put('control:run-generation', 7);
        store.put('active-profile', 'local');
        const ledger = new Ledger(store, {teamId: 'fixture', participants: ['A', 'B', 'C']});
        event = ledger.createEvent({title: '合成事项', createdBy: 'A'});
        const dispatch = new SqliteDispatch(store);
        new Trace(store).initialize();
        dispatch.enqueue(7, 'A', {prompt: 'G122 requester', replyMode: 'peer_message'});
        dispatch.enqueue(7, 'C', {prompt: 'G122 unauthorized reviewer', replyMode: 'peer_message'});
      } finally { store.close(); }

      const key = join(work, 'key.pem');
      const cert = join(work, 'cert.pem');
      const certificate = spawnSync('openssl', ['req', '-x509', '-nodes', '-newkey', 'rsa:2048', '-days', '1',
        '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1', '-keyout', key, '-out', cert]);
      assert.ifError(certificate.error);
      assert.equal(certificate.status, 0, certificate.stderr?.toString());
      const allowVerdict = Promise.withResolvers();
      const pending = Promise.withResolvers();
      const calls = new Map();
      const failures = [];
      const server = createServer({cert: readFileSync(cert), key: readFileSync(key)}, async (request, response) => {
        try {
          assert.equal(request.url, '/v1/chat/completions');
          let raw = '';
          for await (const chunk of request) raw += chunk;
          const body = JSON.parse(raw);
          assert.equal(body.stream, true);
          const names = body.tools.map(entry => entry.function.name).sort();
          assert.deepEqual(names, ['broadcast_to_team', 'handoff', 'reply_message', 'review_item', 'satisfy_item',
            'send_message_to_team_member', 'stop_working']);
          const messages = body.messages.filter(message => message.role === 'user').map(message => message.content).join('\n');
          const actor = messages.includes('G122 requester') ? 'requester' : messages.includes('G122 unauthorized reviewer')
            ? 'wrong' : messages.includes('[review_requested #') ? 'reviewer' : 'resumed';
          const count = (calls.get(actor) ?? 0) + 1;
          calls.set(actor, count);
          const resultFor = label => {
            const result = body.messages.find(message => message.tool_call_id === label);
            assert(result, `missing ${label} in ${actor} turn`);
            return JSON.parse(result.content);
          };
          let name = 'stop_working';
          let args = {action: 'stop', reason: '合成测试完成'};
          if (actor === 'requester' && count === 1) {
            name = 'satisfy_item';
            args = {action: 'request', event_id: event.id, reviewer: 'B', evidence: '合成申请证据',
              ...(wait ? {} : {wait_for_review: false})};
          } else if (actor === 'requester') {
            assert.equal(wait, false);
            assert.equal(count, 2);
            const result = resultFor('requester-1');
            assert.equal(result.event.status, 'review_pending');
            assert.equal(result.wait, undefined);
          } else if (actor === 'wrong') {
            assert.equal(count, 1);
            await pending.promise;
            name = 'review_item';
            args = {action: 'decide', review_id: 'R-0001', passed: true, evidence: '错人证据'};
          } else if (actor === 'reviewer' && count === 1) {
            assert.match(messages, /R-0001.*核查者 B/);
            assert.match(messages, /合成申请证据/);
            pending.resolve();
            await allowVerdict.promise;
            name = 'review_item';
            args = {action: 'decide', review_id: 'R-0001', passed: true, evidence: '合成通过证据'};
          } else if (actor === 'reviewer') {
            assert.equal(count, 2);
            assert.equal(resultFor('reviewer-1').event.status, 'done');
          } else {
            assert.equal(count, 1);
            assert.match(messages, /\[review_result #.*R-0001/);
            assert.match(messages, /合成通过证据/);
          }
          const delta = {tool_calls: [{index: 0, id: `${actor}-${count}`, type: 'function',
            function: {name, arguments: JSON.stringify(args)}}]};
          const frame = (value, reason) => `data: ${JSON.stringify({choices: [{index: 0, delta: value,
            finish_reason: reason}]})}\n\n`;
          response.writeHead(200, {'Content-Type': 'text/event-stream'});
          response.end(frame(delta, null) + frame({}, 'tool_calls') + 'data: [DONE]\n\n');
        } catch (error) {
          failures.push(error.stack);
          response.destroy();
        }
      });
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      const provider = join(work, 'provider.json');
      writeFileSync(provider, JSON.stringify({active: 'local', profiles: {local: {
        ...settingsFor(work), provider_id: 'loopback', model: 'local', network: true, timeout_ms: 10000,
        tools: ['satisfy_item', 'review_item'], max_turns: 8,
        base_url: `https://127.0.0.1:${server.address().port}/v1`, credential_ref: 'env:G122_PROVIDER_KEY',
      }}}));
      const child = spawn(binary('r5-sealed-api'), ['serve-runtime', file, binary('team-runtime-host'),
        binary('sqlite-manual-dispatch'), '--pi-node', process.execPath], {cwd: root,
        env: {...process.env, [providerConfigEnv]: provider, G122_PROVIDER_KEY: 'synthetic-only',
          NODE_EXTRA_CA_CERTS: cert, TEAMHARNESS_FIXTURE_EXIT_ON_STDIN_EOF: '1'}, stdio: ['pipe', 'pipe', 'pipe']});
      const closed = once(child, 'close');
      let stderr = '';
      let db;
      child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
      context.after(async () => {
        pending.resolve();
        allowVerdict.resolve();
        child.stdin.end();
        const guard = setTimeout(() => child.kill(), 3000);
        server.closeAllConnections();
        try { await Promise.all([closed, new Promise(done => server.close(done))]); }
        finally {
          clearTimeout(guard);
          db?.close();
          rmSync(work, {recursive: true, force: true});
        }
      });
      const output = createInterface({input: child.stdout});
      const ready = await Promise.race([once(output, 'line'), closed.then(() => null)]);
      assert(ready, stderr);
      const {address} = JSON.parse(ready[0]);
      assert.match(address, /^127\.0\.0\.1:\d+$/);
      assert.notEqual(address, '127.0.0.1:8765');
      db = new DatabaseSync(file, {readOnly: true});
      const scalar = query => Object.values(db.prepare(query).get() ?? {})[0];
      const status = agent => db.prepare('SELECT status FROM team_dispatch WHERE agent=? ORDER BY id DESC LIMIT 1').get(agent)?.status;
      const diagnostics = () => `${JSON.stringify([...calls])} ${failures.join('\n')} ${stderr}`;
      await eventually(() => failures.length || (status('A') === 'finished' && status('C') === 'needs_check'), diagnostics);
      assert.deepEqual(failures, [], diagnostics());
      assert.equal(scalar('SELECT count(*) FROM ledger_review'), 1);
      assert.equal(scalar('SELECT verdict FROM ledger_review'), 'pending');
      assert.equal(scalar("SELECT count(*) FROM stream WHERE kind='review_result'"), 0);
      assert.equal(scalar('SELECT count(*) FROM ledger_agent_wait'), Number(wait));
      assert.equal(scalar("SELECT state FROM ledger_agent_state WHERE agent='A'"), wait ? 'waiting' : 'idle');
      assert.equal(calls.get('requester'), wait ? 1 : 2);
      assert.equal(calls.get('reviewer'), 1);
      assert.equal(scalar("SELECT count(*) FROM records WHERE key='fixture:rust-event-review'"), 0);
      allowVerdict.resolve();
      await eventually(() => failures.length || (calls.get('resumed') === 1 &&
        status('A') === 'finished' && status('B') === 'finished'), diagnostics);
      assert.deepEqual(failures, [], diagnostics());
      assert.equal(scalar('SELECT count(*) FROM ledger_agent_wait'), 0);
      assert.equal(scalar('SELECT reviewer FROM ledger_review'), 'B');
      assert.equal(scalar('SELECT verdict FROM ledger_review'), 'passed');
      assert.equal(scalar('SELECT note FROM ledger_review'), '合成通过证据');
      assert.equal(scalar("SELECT count(*) FROM stream WHERE kind='review_result'"), 1);
      const response = await fetch(`http://${address}/api/v2/state`, {signal: AbortSignal.timeout(2500)});
      assert.equal(response.status, 200);
      const state = await response.json();
      assert.equal(state.events.find(row => row.id === event.id).status, 'done');
    });
}
