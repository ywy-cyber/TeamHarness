import assert from 'node:assert/strict';
import {execFile, spawn} from 'node:child_process';
import {createHash} from 'node:crypto';
import {once} from 'node:events';
import {mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile} from 'node:fs/promises';
import {createServer} from 'node:net';
import path from 'node:path';
import {createInterface} from 'node:readline';
import {setTimeout as delay} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';
import {isDeepStrictEqual, promisify} from 'node:util';
import {payload, row, taskInput} from './coordination.mjs';

const [http, host, worker, mode] = process.argv.slice(2);
assert([http, host, worker].every(binary => binary && path.isAbsolute(binary)));
assert(['baseline', 'strict'].includes(mode));
const root = await realpath(fileURLToPath(new URL('../', import.meta.url)));
const fixture = await mkdtemp(path.join(root, 'tmp/r5-legacy-read-'));
const launch = promisify(execFile);
const cli = path.join(root, 'src/interfaces/cli/main.mjs');
const config = path.join(fixture, 'offline.json');
const web = path.join(fixture, 'web');
const database = path.join(fixture, 'harness.sqlite');
const environment = {PATH: process.env.PATH, HOME: fixture, NODE_NO_WARNINGS: '1'};
const missing = 'missing-G158';
let candidate, finished;
let diagnostics = '';

async function cliRequest(method, endpoint, options, env, body) {
  const args = [cli, 'api', '--method', method, ...(endpoint ? ['--path', endpoint] : []), ...options];
  if (body !== undefined) args.push('--body', JSON.stringify(body));
  try {
    const {stdout} = await launch(process.execPath, args, {env, cwd: fixture, timeout: 5000});
    return {exit: 0, body: stdout.trim() === 'undefined' ? undefined : JSON.parse(stdout)};
  } catch (error) {
    if (error.code !== 1 || error.killed) throw error;
    return {exit: 1, body: JSON.parse(error.stderr)};
  }
}

const node = (method, endpoint, body) => cliRequest(method, endpoint, ['--file', config, '--db', database], environment, body);
async function seed(endpoint, body) {
  const result = await node('POST', endpoint, body);
  assert.equal(result.exit, 0, JSON.stringify(result));
  return result.body;
}

async function fingerprint(files) {
  return Promise.all(files.map(async file => {
    const metadata = await stat(file, {bigint: true});
    const sha = createHash('sha256').update(await readFile(file)).digest('hex');
    const wal = await stat(file + '-wal').catch(error => {
      if (error.code !== 'ENOENT') throw error;
    });
    assert.equal(wal?.size ?? 0, 0, `unexpected WAL frames in ${path.basename(file)}`);
    await assert.rejects(stat(file + '-journal'), {code: 'ENOENT'});
    return [metadata.dev, metadata.ino, sha];
  }));
}

try {
  const settings = JSON.parse(await readFile(path.join(root, 'configs/teamharness.example.json'), 'utf8'));
  for (const profile of Object.values(settings.profiles)) {
    profile.network = false;
    profile.workspace = fixture;
  }
  await writeFile(config, JSON.stringify(settings), {mode: 0o600});
  await mkdir(web);
  await writeFile(path.join(web, 'index.html'), '<title>isolated legacy contract</title>');
  const legacyTask = await seed('/api/tasks', taskInput({goal: '历史任务 😀'}));
  const legacySession = await seed('/api/sessions', {allowed_tools: []});
  const team = await seed('/api/team/open', {task_id: legacyTask.id, actor: 'A', peer: 'B',
    submission_id: 'legacy-g158', payload: payload([row('I001', '合成历史依据')])});
  const saved = await seed('/api/v2/conversations', {title: '隔离履历', agents: ['B']});
  const savedPath = `/api/v2/conversations/${saved.id}`;
  await seed('/api/v2/chat', {text: '仅默认会话正文', run: false});
  await seed(`${savedPath}/chat`, {text: '仅保存会话正文', run: false});
  await seed('/api/v2/chat', {text: '/new_task 默认任务 | 目标 | 验收 @A', run: false, request_id: 'legacy-r5-default'});
  await seed(`${savedPath}/chat`, {text: '/new_task 保存任务 | 目标 | 验收 @B', run: false, request_id: 'legacy-r5-saved'});
  const event = await seed(`${savedPath}/events`, {title: '保存事项', assignee: ['B']});

  const legacy = ['/api/config', '/api/ready', '/api/tasks', `/api/tasks/${legacyTask.id}`, `/api/tasks/${missing}`,
    '/api/sessions', `/api/sessions/${legacySession.id}`, `/api/sessions/${missing}`,
    `/api/team/${team.id}`, `/api/team/${missing}`, '/api/team'];
  const isolated = [];
  for (const prefix of ['/api/v2', '/api/v2/conversations/default', savedPath]) {
    const routes = ['/roster', '/tasks', '/tasks/T-0001', `/tasks/${missing}`, '/events', `/events/${missing}`,
      '/messages', `/messages/${missing}`];
    if (prefix === savedPath) routes.push(`/events/${event.id}`);
    const messages = await node('GET', `${prefix}/messages`);
    assert.equal(messages.exit, 0, JSON.stringify(messages));
    assert.match(JSON.stringify(messages.body), prefix === savedPath ? /仅保存会话正文/ : /仅默认会话正文/);
    assert.doesNotMatch(JSON.stringify(messages.body), prefix === savedPath ? /仅默认会话正文/ : /仅保存会话正文/);
    routes.push(`/messages/${messages.body[0].id}`);
    isolated.push(...routes.map(route => `${prefix}${route}`));
  }
  const files = [database, path.join(`${database}.conversations`, `${saved.id}.sqlite`)];
  const control = ['/api/v2/conversations', savedPath, '/api/v2/conversations/default'];
  const matrix = [];
  for (const endpoint of [...control, ...legacy, ...isolated]) matrix.push({endpoint, node: await node('GET', endpoint)});
  const omitted = await node('GET', undefined);
  assert.deepEqual(omitted, matrix.find(row => row.endpoint === '/api/tasks').node);
  const before = await fingerprint(files);

  const reservation = createServer();
  reservation.listen(0, '127.0.0.1');
  await once(reservation, 'listening');
  const {port} = reservation.address();
  await new Promise((resolve, reject) => reservation.close(error => error ? reject(error) : resolve()));
  assert.notEqual(port, 8765);
  const origin = `http://127.0.0.1:${port}`;
  candidate = spawn(http, ['serve-operations', '--approve-write-root', database, config, web,
    String(port), host, worker], {env: {...environment, TEAMHARNESS_FIXTURE_EXIT_ON_STDIN_EOF: '1'},
    cwd: fixture, stdio: ['pipe', 'pipe', 'pipe']});
  finished = once(candidate, 'close');
  candidate.stderr.on('data', chunk => { diagnostics += chunk; });
  const lines = createInterface({input: candidate.stdout});
  const ready = await Promise.race([once(lines, 'line', {signal: AbortSignal.timeout(5000)}), finished.then(() => null)]);
  assert(ready, diagnostics);
  assert.equal(JSON.parse(ready[0]).address, `127.0.0.1:${port}`);
  const clientEnv = {...environment, HARNESS_RUNTIME_MODE: 'rust-http', HARNESS_RUST_HTTP_ORIGIN: origin};
  const differences = [];
  for (const entry of matrix) {
    const response = await fetch(origin + entry.endpoint, {signal: AbortSignal.timeout(5000)});
    assert.match(response.headers.get('content-type') ?? '', /^application\/json/i);
    const raw = await response.text();
    const candidateBody = raw === '' ? undefined : JSON.parse(raw);
    const client = await cliRequest('GET', entry.endpoint, [], clientEnv);
    if (raw === '') {
      assert.equal(client.exit, 1, entry.endpoint);
      assert.equal(client.body.error, 'rust_cli_transport', entry.endpoint);
    } else {
      assert.deepEqual(client, {exit: response.ok ? 0 : 1, body: candidateBody}, entry.endpoint);
    }
    const nodeStatus = entry.node.exit === 0 ? 200 : entry.node.body.error === 'not_found' ? 404 : 400;
    const equal = response.status === nodeStatus && isDeepStrictEqual(entry.node.body, candidateBody) &&
      isDeepStrictEqual(entry.node, client);
    if (!equal) differences.push(entry.endpoint);
    console.log(JSON.stringify({endpoint: entry.endpoint.replaceAll(saved.id, '<saved>')
      .replaceAll(legacySession.id, '<legacy-session>').replaceAll(legacyTask.id, '<legacy-task>').replaceAll(team.id, '<team>'),
      node: `${nodeStatus}:${entry.node.body?.error ?? (entry.node.body === undefined ? 'empty' : 'ok')}`,
      rust: `${response.status}:${candidateBody?.error ?? (raw === '' ? 'empty' : 'ok')}`, equal}));
  }
  assert.deepEqual(await cliRequest('GET', undefined, [], clientEnv), await cliRequest('GET', '/api/tasks', [], clientEnv));
  candidate.stdin.end();
  assert.deepEqual(await Promise.race([finished, delay(5000, 'fixture shutdown timed out', {ref: false})]), [0, null], diagnostics);
  assert.deepEqual(await fingerprint(files), before, 'legacy read probes changed an approved database');
  for (const endpoint of control) assert(!differences.includes(endpoint), `positive control differs: ${endpoint}`);
  console.log(`Compared ${matrix.length} direct HTTP/Node CLI pairs and explicit Rust CLI parity; ${differences.length} differences.`);
  if (mode === 'strict') assert.deepEqual(differences, [], 'legacy read cutover gate is not satisfied');
} finally {
  if (candidate && candidate.exitCode === null && candidate.signalCode === null) {
    candidate.kill('SIGTERM');
    await finished;
  }
  await rm(fixture, {recursive: true, force: true});
}
