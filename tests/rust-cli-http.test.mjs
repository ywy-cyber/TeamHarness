import assert from 'node:assert/strict';
import {execFile, spawn} from 'node:child_process';
import {once} from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import {createInterface} from 'node:readline';
import {fileURLToPath} from 'node:url';
import {promisify} from 'node:util';
import test from 'node:test';

const root = fs.realpathSync(fileURLToPath(new URL('../', import.meta.url)));
const cli = path.join(root, 'src/interfaces/cli/main.mjs');
const fixture = fs.mkdtempSync(path.join(root, 'tmp/rust-cli-http-'));
const build = process.env.RUST_CLI_TEST_BIN_DIR;
const port = process.env.RUST_CLI_TEST_PORT;
assert(build && path.isAbsolute(build) && /^[1-9]\d{4}$/.test(port ?? '') &&
  Number(port) >= 49152 && Number(port) < 65535, 'Set absolute RUST_CLI_TEST_BIN_DIR and an unused isolated RUST_CLI_TEST_PORT');
const origin = `http://127.0.0.1:${port}`;
const environment = {PATH: process.env.PATH, HOME: process.env.HOME, NODE_NO_WARNINGS: '1'};
const candidate = spawn(process.execPath, ['tests/r5-ops-start.mjs',
  ...['r5-sealed-api', 'team-runtime-host', 'sqlite-manual-dispatch'].map(id => path.join(build, `teamharness-${id}`)),
  port, '--browser'], {cwd: root, env: environment, stdio: ['pipe', 'pipe', 'pipe']});
const exited = once(candidate, 'exit');
const terminal = createInterface({input: candidate.stdout});
let transcript = '';
candidate.stderr.on('data', chunk => { transcript += chunk; });
const ready = (async () => {
  for await (const line of terminal) {
    transcript += `${line}\n`;
    if (line.startsWith('Operations UI ')) return new URL(line.slice('Operations UI '.length)).searchParams.get('session');
  }
  throw new Error(transcript);
})();
const execute = promisify(execFile);

async function invoke(args, errorCode, overrides = {}) {
  const processEnvironment = {...environment, HARNESS_RUNTIME_MODE: 'rust-http', HARNESS_RUST_HTTP_ORIGIN: origin, ...overrides};
  const execution = execute(process.execPath, ['--permission', '--allow-fs-read=*', cli, ...args],
    {cwd: fixture, env: processEnvironment, timeout: 5000});
  if (!errorCode) return JSON.parse((await execution).stdout);
  let payload;
  await assert.rejects(execution, error => {
    assert.equal(error.code, 1, error.stderr);
    assert.equal(error.stdout, '');
    payload = JSON.parse(error.stderr);
    assert.equal(payload.error, errorCode, error.stderr);
    return true;
  });
  return payload;
}

test('Rust HTTP CLI reads default/saved history and creates a saved session without filesystem write permission', {timeout: 30_000}, async () => {
  const saved = await ready;
  assert(saved);
  const defaultState = await invoke(['api', '--path', '/api/v2/state']);
  assert.equal(defaultState.messages[0].body, '隔离默认历史');
  const savedState = await invoke(['api', '--path', `/api/v2/conversations/${saved}/state`]);
  assert.equal(savedState.messages[0].body, '隔离保存历史');
  const input = path.join(fixture, 'input.json');
  fs.writeFileSync(input, JSON.stringify({title: 'Rust CLI 独占宿主', agents: ['B']}));
  const created = await invoke(['api', '--method', 'POST', '--path', '/api/v2/conversations', '--input', input]);
  assert.deepEqual((await invoke(['api', '--path', `/api/v2/conversations/${created.id}/state`])).participants, ['B']);
  assert.match((await invoke(['api', '--method', 'POST', '--path', '/api/v2/conversations', '--body', '{}'], 'conversation')).message, /名称/);
  await invoke(['api', '--method', 'POST', '--path', '/api/sessions'], 'not_found');
});

test('Rust mode rejects local overrides, unsupported execution and unknown mode without opening the absent DB', async () => {
  const missing = path.join(fixture, 'not-created.sqlite');
  for (const flag of ['--db', '--file', '--profile']) await invoke(['api', flag, missing], 'rust_cli_config');
  for (const command of ['agent', 'serve']) await invoke([command, '--db', missing], 'rust_cli_unavailable');
  await invoke(['api', '--db', missing], 'rust_cli_config', {HARNESS_RUNTIME_MODE: 'rust-typo'});
  await invoke(['api'], 'rust_cli_config', {HARNESS_RUST_HTTP_ORIGIN: `${origin}/wrong`});
  assert.equal(fs.existsSync(missing), false);
});

test('stopped candidate produces an explicit transport error and never falls back', {timeout: 30_000}, async () => {
  await ready;
  candidate.stdin.end('\n');
  assert.equal((await exited)[0], 0, transcript);
  await invoke(['api', '--path', '/api/v2/state'], 'rust_cli_transport');
  const result = await invoke(['api', '--method', 'POST', '--path', '/api/v2/conversations', '--body', '{}'], 'rust_cli_transport');
  assert.match(result.message, /结果未知.*未重试或回退/);
});

test.after(async () => {
  candidate.stdin.end();
  await exited;
  fs.rmSync(fixture, {recursive: true});
});
