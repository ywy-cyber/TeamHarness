import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const cli = path.join(root, 'src/interfaces/cli/main.mjs');
const chat = '/api/v2/chat';
const parserEnv = (mode, binary) => ({...process.env,
  TEAMHARNESS_COMMAND_PARSER: mode, TEAMHARNESS_COMMAND_PARSER_BIN: binary});
const post = text => ({method: 'POST', path: chat, body: {text, run: false}});

if (process.argv[2] === 'in-process-handler') {
  const [, , , filename, marker] = process.argv;
  const {Store} = await import('../src/infrastructure/store.mjs');
  const {loadConfig} = await import('../src/infrastructure/config.mjs');
  const {Application} = await import('../src/application/api.mjs');
  const {handle} = await import('../src/interfaces/http/server.mjs');
  const store = new Store(filename);
  try {
    const app = new Application(store, loadConfig(path.join(root, 'configs/teamharness.example.json')));
    const outcomes = await Promise.all(['/list_agent', '/satisfy_task T-1 bad', '/help'].map(text => handle(app, post(text))));
    assert.deepEqual(outcomes.map(response => response.status), [200, 400, 200]);
    assert.deepEqual(outcomes.map(response => response.body.kind || response.body.error), ['list_agent', 'command', 'help']);
    assert.deepEqual((await handle(app, post('/stop'))).body.kind, 'stop');
    const pids = fs.readFileSync(marker, 'utf8').trim().split('\n').map(Number);
    assert.equal(pids.length, 1);
    const read = () => handle(app, {method: 'GET', path: '/api/v2/state'});
    const before = await read();
    process.kill(pids[0], 'SIGKILL');
    for (const text of ['/new_task must not exist @A', '/help']) {
      const response = await handle(app, post(text));
      assert.equal(response.status, 400);
      assert.equal(response.body.error, 'command_parser');
    }
    assert.deepEqual(await read(), before);
    assert.equal(fs.readFileSync(marker, 'utf8').trim(), String(pids[0]));
  } finally {
    store.close();
  }
} else {
  const target = path.join(root, 'tmp/rust-parse-command-target');
  const dir = fs.mkdtempSync(path.join(root, 'tmp/rust-command-entry-'));
  const candidate = path.join(target, 'debug/teamharness-command-parser-worker');
  const run = (file, args, options) => {
    const output = spawnSync(file, args, {cwd: root, encoding: 'utf8', timeout: 20_000, ...options});
    if (output.error) throw output.error;
    return output;
  };
  const built = run(process.env.CARGO || 'cargo', ['build', '--offline', '--locked', '--manifest-path',
    'src/prototypes/command-parser-worker/Cargo.toml', '--target-dir', target]);
  assert.equal(built.status, 0, built.stderr);
  const call = (database, env, request, status = 0) => {
    const output = run(process.execPath, [cli, 'api', '--db', database, '--method', request.method,
      '--path', request.path, '--body', JSON.stringify(request.body || {})], {env});
    assert.equal(output.status, status, output.stderr || output.stdout);
    return JSON.parse(status === 0 ? output.stdout : output.stderr.split('\n').find(line => line.startsWith('{')));
  };
  const databases = ['default', 'rust'].map(name => path.join(dir, `${name}.sqlite`));
  const defaultEnv = {...process.env};
  delete defaultEnv.TEAMHARNESS_COMMAND_PARSER;
  defaultEnv.TEAMHARNESS_COMMAND_PARSER_BIN = path.join(dir, 'missing-binary');
  const config = [defaultEnv, parserEnv('rust', candidate)];
  const compare = (request, status = 0) => databases.map((db, index) => call(db, config[index], request, status));
  const [defaultTask, rustTask] = compare(post('/new_task 标题 | 目标 😀 | 验收 @A @B'));
  for (const receipt of [defaultTask, rustTask]) {
    assert.equal(receipt.kind, 'new_task');
    assert.deepEqual(receipt.agents, ['A', 'B']);
    assert.equal(receipt.dispatched, false);
  }
  for (const key of ['title', 'goal', 'acceptance', 'participants']) {
    assert.notEqual(defaultTask.task[key], undefined);
    assert.deepEqual(rustTask.task[key], defaultTask.task[key]);
  }
  for (const text of ['/satisfy_task T-1 bad', '/new_task valid @Unknown']) {
    const [js, rust] = compare(post(text), 1);
    assert.deepEqual(rust, js);
    assert.ok(['command', 'targets'].includes(rust.error));
  }
  const state = {method: 'GET', path: '/api/v2/state'};
  const before = call(databases[1], config[1], state);
  const bad = path.join(dir, 'malformed-worker');
  fs.writeFileSync(bad, '#!/bin/sh\nIFS= read -r request\nprintf "not-json\\n"\n', {mode: 0o700});
  const stalled = path.join(dir, 'stalled-worker');
  fs.writeFileSync(stalled, '#!/bin/sh\nIFS= read -r first\nIFS= read -r second\n', {mode: 0o700});
  for (const binary of [path.join(dir, 'missing-binary'), bad, './relative', stalled]) {
    const response = call(databases[1], parserEnv('rust', binary), post('/new_task must not exist @A'), 1);
    assert.equal(response.error, 'command_parser');
    if (binary === stalled) assert.match(response.message, /超时/);
    assert.deepEqual(call(databases[1], config[1], state), before);
  }

  const marker = path.join(dir, 'worker-pid');
  const wrapper = path.join(dir, 'observed-worker');
  const quote = value => `'${value.replaceAll("'", "'\\''")}'`;
  fs.writeFileSync(wrapper, `#!/bin/sh\nprintf '%s\\n' "$$" >>${quote(marker)}\nexec ${quote(candidate)}\n`, {mode: 0o700});
  const handler = run(process.execPath, [fileURLToPath(import.meta.url), 'in-process-handler',
    path.join(dir, 'handler.sqlite'), marker], {env: parserEnv('rust', wrapper)});
  assert.equal(handler.status, 0, handler.stderr || handler.stdout);
  console.log(`Rust command entry: CLI parity, fail-closed + unchanged state, HTTP handler persistent-worker reuse and death; fixtures ${dir}`);
}
