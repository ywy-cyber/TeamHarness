import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {once} from 'node:events';
import {createServer} from 'node:http';
import {fileURLToPath} from 'node:url';
import {promisify} from 'node:util';
import test from 'node:test';

const cli = fileURLToPath(new URL('../src/interfaces/cli/main.mjs', import.meta.url));
const execute = promisify(execFile);

test('Rust HTTP CLI sends JSON without filesystem writes or local fallback', async context => {
  const requests = [];
  const server = createServer(async (request, response) => {
    let body = '';
    request.setEncoding('utf8');
    for await (const chunk of request) body += chunk;
    requests.push({method: request.method, url: request.url, body});
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify({ok: true}));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  context.after(() => { if (server.listening) return new Promise(resolve => server.close(resolve)); });
  const origin = `http://127.0.0.1:${server.address().port}`;
  const invoke = async args => execute(process.execPath, ['--permission', '--allow-fs-read=*', cli, 'api', ...args], {
    env: {...process.env, HARNESS_RUNTIME_MODE: 'rust-http', HARNESS_RUST_HTTP_ORIGIN: origin}, timeout: 5000,
  });
  const errorCode = code => error => {
    assert.equal(error.code, 1);
    assert.equal(JSON.parse(error.stderr).error, code);
    return true;
  };
  assert.deepEqual(JSON.parse((await invoke(['--path', '/api/v2/state'])).stdout), {ok: true});
  await invoke(['--method', 'POST', '--path', '/api/v2/conversations', '--body', '{"title":"fixture"}']);
  await assert.rejects(invoke(['--db', 'missing.sqlite']), errorCode('rust_cli_config'));
  assert.deepEqual(requests, [
    {method: 'GET', url: '/api/v2/state', body: ''},
    {method: 'POST', url: '/api/v2/conversations', body: '{"title":"fixture"}'},
  ]);
  await new Promise(resolve => server.close(resolve));
  await assert.rejects(invoke(['--path', '/api/v2/state']), errorCode('rust_cli_transport'));
});
