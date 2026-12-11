import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';
import {createChatAdmissionLane} from '../src/prototypes/chat-admission-lane/index.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const mode = process.argv[2];

if (mode) {
  const [, , , directory] = process.argv;
  const {Store} = await import('../src/infrastructure/store.mjs');
  const {loadConfig} = await import('../src/infrastructure/config.mjs');
  const {ConversationApplication} = await import('../src/application/conversations.mjs');
  const {handle, server} = await import('../src/interfaces/http/server.mjs');
  const databasePath = path.join(directory, 'probe.sqlite');
  const store = new Store(databasePath);
  const app = new ConversationApplication(store, loadConfig(path.join(root, 'configs/teamharness.example.json')),
    {databasePath});
  const release = path.join(directory, 'release');
  const ready = path.join(directory, 'ready');
  const admit = createChatAdmissionLane();
  const post = (session, text, direct = false) => {
    const route = direct ? '/api/v2/chat' : `/api/v2/conversations/${session}/chat`;
    const apply = () => handle(app, {method: 'POST', path: route, body: {text, run: false}});
    return mode === 'rust-lane' || mode === 'rust-lane-error' ? admit(session, apply) : apply();
  };
  const refs = () => app.ledger.recentStream().map(row => row.ref_id);
  try {
    const saved = app.createConversation({title: 'Independent session', agents: ['A']});
    if (mode === 'js-body-order') {
      const listener = server(app, root).listeners('request')[0];
      let finishBody;
      const held = new Promise(resolve => { finishBody = resolve; });
      let reading = false;
      const receive = async (text, wait) => {
        let status;
        let body;
        await listener({method: 'POST', url: '/api/v2/chat', headers: {host: '127.0.0.1:8765'},
          async *[Symbol.asyncIterator]() {
            if (wait) {
              reading = true;
              await wait;
            }
            yield JSON.stringify({text, run: false});
          }}, {writeHead(code) { status = code; }, end(payload) { body = JSON.parse(payload); }});
        assert.equal(status, 200);
        return body;
      };
      const earlier = receive('/help', held);
      assert.ok(reading);
      const later = await receive('Complete body first');
      assert.deepEqual(refs(), [later.message.id]);
      finishBody();
      await earlier;
      assert.deepEqual(refs(), [later.message.id, 'help']);
      console.log(`${mode}: first request callback lost to later complete body (no socket opened)`);
    } else if (mode === 'js-reverse') {
      const plain = post('default', 'Plain speech', true);
      const command = post('default', '/help');
      const [speech, help] = await Promise.all([plain, command]);
      assert.equal(speech.status, 200);
      assert.equal(help.status, 200);
      assert.deepEqual(refs(), [speech.body.message.id, 'help']);
      console.log(`${mode}: plain -> command`);
    } else {
      const command = post('default', mode === 'rust-lane-error' ? '/stop invalid' : '/help', true);
      if (mode.startsWith('rust')) {
        const deadline = Date.now() + 3500;
        while (!fs.existsSync(ready) && Date.now() < deadline) await delay(5);
        assert.ok(fs.existsSync(ready), 'real Rust worker must reach held-response barrier');
        assert.deepEqual(refs(), []);
      }
      const plain = post('default', 'Plain speech');
      if (mode === 'rust-open') {
        const early = await plain;
        assert.equal(early.status, 200);
        assert.deepEqual(refs(), [early.body.message.id]);
      }
      if (mode.startsWith('rust-lane')) {
        const other = await post(saved.id, 'Independent speech');
        assert.equal(other.status, 200);
        assert.deepEqual(app.openConversation(saved).ledger.recentStream().map(row => row.ref_id), [other.body.message.id]);
        assert.deepEqual(refs(), [], 'same-session plain chat must not persist during the barrier');
      }
      fs.writeFileSync(release, '');
      const [parsed, speech] = await Promise.all([command, plain]);
      assert.equal(speech.status, 200);
      const messageId = speech.body.message.id;
      if (mode === 'rust-lane-error') {
        assert.equal(parsed.status, 400);
        assert.equal(parsed.body.error, 'command');
        assert.deepEqual(refs(), [messageId]);
        console.log(`${mode}: rejected command released lane; other session committed during barrier`);
      } else {
        assert.equal(parsed.status, 200);
        assert.equal(parsed.body.kind, 'help');
        const commandFirst = mode !== 'rust-open';
        assert.deepEqual(refs(), commandFirst ? ['help', messageId] : [messageId, 'help']);
        console.log(`${mode}: ${commandFirst ? 'command -> plain' : 'plain -> command'}${mode === 'rust-lane' ? '; other session committed during barrier' : ''}`);
      }
    }
  } finally {
    fs.writeFileSync(release, '');
    app.closeConversations();
    store.close();
  }
} else {
  const directory = fs.mkdtempSync(path.join(root, 'tmp/rust-command-order-'));
  const run = (file, args, env = process.env) => {
    const result = spawnSync(file, args, {cwd: root, env, encoding: 'utf8', timeout: 120_000});
    if (result.error) throw result.error;
    assert.equal(result.status, 0, result.stderr || result.stdout);
    return result.stdout;
  };
  const target = path.join(root, 'tmp/rust-parse-command-target');
  const binary = path.join(target, 'debug/teamharness-command-parser-worker');
  run(process.env.CARGO || 'cargo', ['build', '--offline', '--locked', '--manifest-path',
    'src/prototypes/command-parser-worker/Cargo.toml', '--target-dir', target]);
  const quote = value => `'${value.replaceAll("'", "'\\''")}'`;
  for (const variant of ['js-forward', 'js-reverse', 'js-body-order', 'rust-open', 'rust-lane', 'rust-lane-error']) {
    const fixture = path.join(directory, variant);
    fs.mkdirSync(fixture);
    const proxy = path.join(fixture, 'response-barrier');
    fs.writeFileSync(proxy, `#!/bin/sh
${quote(binary)} | {
  IFS= read -r frame || exit 1
  : > ${quote(path.join(fixture, 'ready'))}
  until [ -f ${quote(path.join(fixture, 'release'))} ]; do /bin/sleep 0.01; done
  printf '%s\\n' "$frame"
  exec /bin/cat
}
`, {mode: 0o700});
    process.stdout.write(run(process.execPath, [fileURLToPath(import.meta.url), variant, fixture], {
      ...process.env,
      TEAMHARNESS_COMMAND_PARSER: variant.startsWith('rust') ? 'rust' : 'js',
      TEAMHARNESS_COMMAND_PARSER_BIN: proxy,
    }));
  }
  console.log(`6/6 order scenarios; fixtures ${directory}`);
}
