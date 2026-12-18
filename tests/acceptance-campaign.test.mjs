import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {createServer} from 'node:http';
import {spawn, spawnSync} from 'node:child_process';
import {once} from 'node:events';
import {test} from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';
import {acceptance} from '../src/interfaces/cli/acceptance.mjs';
import {dispatchRustHttp} from '../src/interfaces/cli/rust-http.mjs';
import {inspectAcceptance} from '../scripts/acceptance-observation.mjs';
import {stageCutoverRuntime, verifyCutoverRuntime} from '../scripts/cutover-runtime.mjs';

const uuid1 = '23b7dcac-0d18-4ab0-8fe9-8d3135fdc4bd';
const uuid2 = 'c80e1028-0fa5-478a-8d1f-01b839a1b6bc';
const agents = ['Build', 'Review'];
const empty = () => ({participants: agents, running: [], queued: [], dispatch_needs_check: [],
  pending_async_tools: 0, goals: [], stream: [], run_status: 'ready'});
const emptyTrace = {events: [], next_cursor: 0};
const fixture = t => {
  const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'teamharness-acceptance-'));
  t.after(() => fs.rmSync(projectRoot, {recursive: true, force: true}));
  return projectRoot;
};
const hash = content => createHash('sha256').update(content).digest('hex');
const repository = fileURLToPath(new URL('..', import.meta.url));
const workerDirectory = 'src/prototypes/team-runtime-host';

function fakeWorkerRuntime(projectRoot, packageRoot) {
  const source = path.join(projectRoot, 'worker-fixture');
  const modules = {
    'pi-worker.mjs': 'import "fixture-dependency";',
    'run-preflight.mjs': '',
    'context-worker.mjs': '',
    'frozen-loader.mjs': fs.readFileSync(path.join(repository, workerDirectory, 'frozen-loader.mjs'), 'utf8'),
  };
  fs.mkdirSync(path.join(source, workerDirectory), {recursive: true});
  fs.mkdirSync(path.join(source, 'node_modules/fixture-dependency'), {recursive: true});
  const lock = {packages: {'node_modules/fixture-dependency': {version: '1.0.0'}}};
  fs.writeFileSync(path.join(source, 'package.json'), '{}');
  fs.writeFileSync(path.join(source, 'package-lock.json'), JSON.stringify(lock));
  fs.writeFileSync(path.join(source, 'node_modules/.package-lock.json'), JSON.stringify(lock));
  fs.writeFileSync(path.join(source, 'node_modules/fixture-dependency/package.json'),
    '{"version":"1.0.0","main":"index.js"}');
  fs.writeFileSync(path.join(source, 'node_modules/fixture-dependency/index.js'), 'console.log("frozen dependency");');
  const entries = Object.entries(modules).map(([name, content]) => {
    const relative = `${workerDirectory}/${name}`;
    fs.writeFileSync(path.join(source, relative), content);
    return {path: relative, sha256: hash(content)};
  });
  return stageCutoverRuntime(source, path.join(packageRoot, 'worker-runtime'), entries, () => false);
}

test('the frozen worker uses bundled dependencies and blocks ancestor fallback', t => {
  const root = fs.realpathSync(fixture(t));
  const release = path.join(root, 'package');
  const manifest = {worker_runtime: fakeWorkerRuntime(root, release)};
  const runtime = verifyCutoverRuntime(release, manifest);
  const rootDependency = path.join(root, 'node_modules/fixture-dependency');
  fs.mkdirSync(rootDependency, {recursive: true});
  fs.writeFileSync(path.join(rootDependency, 'index.js'), 'console.log("worktree dependency");');
  const worker = path.join(runtime, workerDirectory);
  const run = () => spawnSync(process.execPath, ['--import', path.join(worker, 'frozen-loader.mjs'),
    path.join(worker, 'pi-worker.mjs')], {encoding: 'utf8'});
  assert.equal(run().stdout.trim(), 'frozen dependency');
  fs.rmSync(path.join(runtime, 'node_modules/fixture-dependency'), {recursive: true});
  assert.throws(() => verifyCutoverRuntime(release, manifest), /运行时文件与制品清单不符/);
  const rejected = run();
  assert.notEqual(rejected.status, 0);
  assert.match(rejected.stderr, /拒绝加载制品目录外的模块/);
  assert.equal(rejected.stdout, '');
});

test('the launcher preserves the round on port conflict and drains trace before shutdown',
  {timeout: 15_000, skip: process.platform === 'win32'}, async t => {
    const projectRoot = fs.realpathSync(fixture(t));
    const lane = path.join(projectRoot, 'tmp', 'acceptance-campaigns', 'signal', '2.1', '1');
    const workspace = path.join(lane, 'work');
    const runtime = path.join(lane, 'runtime');
    const tail = path.join(projectRoot, 'terminal-event');
    const bin = path.join(projectRoot, 'bin');
    const webExport = path.join(projectRoot, 'web');
    for (const dirname of ['scripts', 'configs', 'bin', 'web']) fs.mkdirSync(path.join(projectRoot, dirname));
    for (const source of ['acceptance-run.mjs', 'acceptance-observation.mjs', 'cutover-runtime.mjs']) {
      fs.copyFileSync(path.join(repository, 'scripts', source), path.join(projectRoot, 'scripts', source));
    }
    fs.symlinkSync(path.join(repository, 'src'), path.join(projectRoot, 'src'), 'dir');
    const configPath = path.join(projectRoot, 'configs', 'teamharness.json');
    const initialConfig = {profiles: {one: {provider: 'gateway', reasoning_effort: 'medium'},
      two: {provider: 'gateway'}}, providers: {
      gateway: {api: 'openai-chat-completions', credential_ref: 'env:SYNTHETIC'},
      unrelated: {api: 'openai-chat-completions'}, defaulted: {},
    }};
    fs.writeFileSync(configPath, JSON.stringify(initialConfig));
    fs.writeFileSync(path.join(webExport, 'index.html'), 'original frontend');
    fs.mkdirSync(path.join(webExport, '_next'));
    fs.writeFileSync(path.join(webExport, '_next', 'app.js'), 'original client bundle');
    fs.writeFileSync(path.join(bin, 'teamharness-r5-sealed-api'), [
      '#!/bin/sh',
      'test "$FIXTURE_PORT_BUSY" != 1 || exit 1',
      'test -f "$TEAMHARNESS_FROZEN_RUNTIME/src/prototypes/team-runtime-host/pi-worker.mjs" || exit 1',
      'test "$5" = "$(dirname "$3")/web" && test -f "$5/_next/app.js" || exit 1',
      'trap \'printf stopped > "${3%.sqlite}.stub-stopped"; exit 0\' TERM',
      'printf "%s" "$$" > "${3%.sqlite}.stub-pid"',
      'printf \'%s\\n\' \'{"address":"127.0.0.1:8765"}\'',
      'while :; do sleep 0.05; done',
      '',
    ].join('\n'), {mode: 0o700});
    for (const binary of ['team-runtime-host', 'sqlite-manual-dispatch']) {
      fs.writeFileSync(path.join(bin, `teamharness-${binary}`), '');
    }
    const manifest = {schema: 'teamharness.cutover-package/1', build: {profile: 'release'},
      checks: {self_check: 'passed'}, platform: {os: process.platform, arch: process.arch, node: process.version},
      worker_runtime: fakeWorkerRuntime(projectRoot, projectRoot),
      binaries: ['r5-sealed-api', 'team-runtime-host', 'sqlite-manual-dispatch'].map(crate => {
        const relative = `bin/teamharness-${crate}`;
        return {crate, path: relative, sha256: hash(fs.readFileSync(path.join(projectRoot, relative)))};
      })};
    fs.writeFileSync(path.join(projectRoot, 'manifest.json'), JSON.stringify(manifest));
    const catalog = {sessions: [{id: uuid1, workspace, agents}]};
    const preload = `
      import {existsSync} from 'node:fs';
      globalThis.fetch = async (input, {signal, method}) => {
        signal.throwIfAborted();
        const url = new URL(input);
        if (url.origin !== 'http://127.0.0.1:8765') throw new Error('unexpected origin');
        if (url.pathname === '/' && method === 'HEAD') {
          if (process.env.FIXTURE_PORT_BUSY === '1') return new Response(null, {status: 404});
          throw new TypeError('fetch failed', {cause: {code: 'ECONNREFUSED'}});
        }
        if (url.pathname === '/api/v2/conversations') return Response.json(${JSON.stringify(catalog)});
        if (url.pathname.endsWith('/state')) return Response.json(${JSON.stringify(empty())});
        if (url.pathname.endsWith('/trace')) {
          const after = Number(url.searchParams.get('after'));
          const events = [{seq: 1, kind: 'run_started', agent_id: 'Build', run_id: 'run'}];
          if (existsSync(${JSON.stringify(tail)})) {
            if (existsSync(${JSON.stringify(path.join(runtime, 'harness.stub-stopped'))})) {
              throw new Error('service stopped before final trace request');
            }
            events.push({seq: 2, kind: 'run_finished', agent_id: 'Build', run_id: 'run'});
          }
          const remaining = events.filter(event => event.seq > after);
          return Response.json({events: remaining, next_cursor: remaining.at(-1)?.seq ?? after});
        }
        return Response.json({agent:url.pathname.split('/').at(-2), conversation_count:0, entries:[]});
      };
    `;
    const args = ['--import', `data:text/javascript,${encodeURIComponent(preload)}`,
      path.join(projectRoot, 'scripts', 'acceptance-run.mjs'), 'signal', '2.1', '1'];
    const env = {...process.env, NODE_OPTIONS: '', HARNESS_ACCEPTANCE_PORT: '8765',
      HARNESS_ACCEPTANCE_TIMEOUT_MS: '5000', HARNESS_ACCEPTANCE_BIN_DIR: bin, HARNESS_ACCEPTANCE_WEB_DIR: webExport,
      HARNESS_ACCEPTANCE_PROVIDER_API: 'gateway=openai-responses'};
    const refused = spawnSync(process.execPath, args, {cwd: projectRoot, env: {...env, FIXTURE_PORT_BUSY: '1'},
      timeout: 5_000, encoding: 'utf8'});
    assert.ifError(refused.error);
    assert.equal(refused.status, 1);
    assert(!fs.existsSync(lane), 'a busy port must not consume the next round');
    assert.match(refused.stderr, /8765 已被占用/);
    for (const override of ['one=openai-responses', 'gateway=responses']) {
      const invalid = spawnSync(process.execPath, args, {cwd: projectRoot,
        env: {...env, HARNESS_ACCEPTANCE_PROVIDER_API: override}, timeout: 5_000, encoding: 'utf8'});
      assert.ifError(invalid.error);
      assert.equal(invalid.status, 1);
      assert(!fs.existsSync(lane), 'an invalid provider override must not consume the next round');
      assert.match(invalid.stderr, /HARNESS_ACCEPTANCE_PROVIDER_API/);
    }
    const child = spawn(process.execPath, args, {cwd: projectRoot, env});
    const exited = once(child, 'close');
    let diagnostics = '';
    child.stdout.resume();
    child.stderr.setEncoding('utf8').on('data', chunk => { diagnostics += chunk; });
    try {
      const observations = path.join(runtime, 'observations.ndjson');
      const read = () => fs.existsSync(observations)
        ? fs.readFileSync(observations, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)) : [];
      const waitFor = async match => {
        for (let attempt = 0; attempt < 160 && child.exitCode === null; attempt++) {
          if (read().some(match)) return;
          await delay(25);
        }
        assert.fail(`expected observation missing: ${diagnostics}`);
      };
      await waitFor(row => row.event === 'ready');
      const ready = read().find(row => row.event === 'ready');
      assert.equal(ready.worker_runtime_sha256, manifest.worker_runtime.sha256);
      assert.equal(ready.release_manifest_sha256, hash(fs.readFileSync(path.join(projectRoot, 'manifest.json'))));
      fs.writeFileSync(path.join(webExport, 'index.html'), 'rebuilt frontend');
      fs.rmSync(path.join(webExport, '_next'), {recursive: true});
      assert.equal(fs.readFileSync(path.join(runtime, 'web', 'index.html'), 'utf8'), 'original frontend');
      assert.equal(fs.readFileSync(path.join(runtime, 'web', '_next', 'app.js'), 'utf8'), 'original client bundle');
      const frozenWeb = ['_next/app.js', 'index.html'].map(name =>
        [name, hash(fs.readFileSync(path.join(runtime, 'web', name)))]);
      assert.equal(ready.web_sha256, hash(JSON.stringify(frozenWeb)));
      const deployment = JSON.parse(fs.readFileSync(path.join(runtime, 'deployment.json')));
      for (const [key, value] of Object.entries(deployment)) assert.deepEqual(ready[key], value);
      assert.deepEqual(deployment.startup_provider_protocols, [
        {provider: 'defaulted', api: 'openai-responses'},
        {provider: 'gateway', api: 'openai-responses'},
        {provider: 'unrelated', api: 'openai-chat-completions'},
      ]);
      assert(!JSON.stringify(ready).includes('env:SYNTHETIC'));
      assert.deepEqual(JSON.parse(fs.readFileSync(configPath)), initialConfig);
      const roundConfig = JSON.parse(fs.readFileSync(path.join(runtime, 'teamharness.json')));
      assert.equal(roundConfig.providers.gateway.api, 'openai-responses');
      assert.equal(roundConfig.providers.unrelated.api, 'openai-chat-completions');
      assert.equal(roundConfig.profiles.one.reasoning_effort, 'medium');
      assert.equal(roundConfig.profiles.two.reasoning_effort, undefined);
      assert.deepEqual(Object.values(roundConfig.profiles).map(profile => [profile.provider, profile.api]), [
        ['gateway', undefined], ['gateway', undefined],
      ]);
      await acceptance(['bind', 'signal', '2.1', '1', uuid1], {
        projectRoot, get: async endpoint => endpoint === '/api/v2/conversations' ? catalog : empty(),
      });
      await waitFor(row => row.event === 'session' && row.trace_cursor === 1);
      fs.writeFileSync(tail, '');
      assert(child.kill('SIGTERM'));
      assert.deepEqual(await exited, [0, null], diagnostics);
      const rows = read();
      assert.equal(rows.filter(row => row.event === 'session').length, 2);
      assert(rows.some(row => row.event === 'session' && row.final && row.trace_cursor === 2));
      assert.deepEqual(rows.filter(row => row.event === 'run_lifecycle').flatMap(row => row.events.map(event => event.seq)), [1, 2]);
      assert(!rows.some(row => row.event === 'final_sample_incomplete'));
      assert.equal(rows.at(-1).event, 'stopped');
      assert.equal(fs.readFileSync(path.join(runtime, 'harness.stub-stopped'), 'utf8'), 'stopped');
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      const pid = path.join(runtime, 'harness.stub-pid');
      if (fs.existsSync(pid) && !fs.existsSync(path.join(runtime, 'harness.stub-stopped'))) {
        try { process.kill(Number(fs.readFileSync(pid, 'utf8')), 'SIGTERM'); }
        catch (error) { if (error.code !== 'ESRCH') throw error; }
      }
      await exited;
    }
  });

test('a failed state read keeps trace and agent monitoring for the verified session', async t => {
  const projectRoot = fixture(t);
  const sessions = [];
  let stateAvailable = true;
  const probes = [];
  const route = `/api/v2/conversations/${uuid1}`;
  const get = async endpoint => {
    probes.push(endpoint);
    if (endpoint === '/api/v2/conversations') return {sessions};
    if (endpoint === `${route}/state`) {
      if (!stateAvailable) throw Object.assign(new Error('private fixture'), {code: 'http_503'});
      return empty();
    }
    if (endpoint.startsWith(`${route}/trace?`))
      return {events: [{seq: 1, kind: 'run_failed', code: 'provider_timeout'}], next_cursor: 1};
    const [, agent] = /\/agents\/([^/]+)\/transcript\?view=monitor$/.exec(endpoint);
    return {agent, conversation_count: 0, entries: []};
  };
  const run = (verb, options = {}, extra = []) => acceptance([verb, 'smoke', '2.1', '1', ...extra],
    {projectRoot, get, ...options});
  const {workspace} = await run('prepare');
  sessions.push({id: uuid1, workspace, agents});
  await run('bind', {}, [uuid1]);
  stateAvailable = false;
  const monitored = await run('status', {observation: true});
  const {sample, anomalies} = await inspectAcceptance({...monitored, get});
  assert.equal(sample.state, null);
  assert.equal(sample.state_error, 'http_503');
  assert.equal(sample.trace_cursor, 1);
  assert.deepEqual(sample.agents.map(({agent}) => agent), agents);
  assert.deepEqual(anomalies.map(({code}) => code), ['provider_timeout']);
  assert(!JSON.stringify(sample).includes('private fixture'));
  await assert.rejects(run('status'), {code: 'http_503'});
  await assert.rejects(run('snapshot'), {code: 'http_503'});
  sessions[0].workspace = projectRoot;
  probes.length = 0;
  await assert.rejects(run('status', {observation: true}), /隔离目录/);
  assert.deepEqual(probes, ['/api/v2/conversations']);
});

test('each round starts clean only after an immutable, comparable snapshot', async t => {
  const projectRoot = fixture(t);
  const sessions = [];
  let state = empty();
  const run = (verb, round, extra) => acceptance([verb, 'smoke', '2.1', round, ...(extra ? [extra] : [])],
    {projectRoot, get: async endpoint => {
      if (endpoint === '/api/v2/conversations') return {sessions};
      return endpoint.endsWith('/trace?recent=1&limit=1') ? emptyTrace : state;
    }});
  const {workspace: first} = await run('prepare', '1');
  assert.deepEqual(fs.readdirSync(first), []);
  sessions.push({id: uuid1, workspace: first, agents});
  await assert.rejects(run('prepare', '2'), /上一轮/);
  await run('bind', '1', uuid1);
  await assert.rejects(run('bind', '1', uuid1), {code: 'EEXIST'});
  const [{state: beforeStatus}, entries] = await Promise.all([run('status', '1'), fs.promises.readdir(path.dirname(first))]);
  assert.equal(beforeStatus.queued, 0);
  assert.equal(beforeStatus.phase, 'idle');
  assert.equal(beforeStatus.acceptance_verdict, 'not_assessed');
  assert.deepEqual(entries.sort(), ['session.json', 'work']);
  fs.writeFileSync(path.join(first, 'old.txt'), 'old');
  fs.writeFileSync(path.join(first, 'change.txt'), 'first');
  const scratch = path.join(first, '.teamharness', 'bash-runtime');
  fs.mkdirSync(scratch, {recursive: true});
  fs.writeFileSync(path.join(scratch, 'large-cache'), '');
  fs.truncateSync(path.join(scratch, 'large-cache'), 65 * 1024 * 1024);
  fs.mkdirSync(path.join(first, 'fixtures', '.teamharness', 'bash-runtime'), {recursive: true});
  fs.writeFileSync(path.join(first, 'fixtures', '.teamharness', 'bash-runtime', 'sample.txt'), 'deliverable');
  const external = path.join(projectRoot, 'outside');
  fs.writeFileSync(external, 'do not read outside workspace');
  fs.symlinkSync(external, path.join(first, 'outside-link'));
  fs.linkSync(external, path.join(first, 'outside-hardlink'));
  state = empty();
  delete state.pending_async_tools;
  const {state: unknown} = await run('status', '1');
  assert.equal(unknown.pending_async_tools, null);
  await assert.rejects(run('snapshot', '1'), /后台活动状态未知/);
  assert.equal(unknown.phase, 'unknown');
  assert(!fs.existsSync(path.join(path.dirname(first), 'snapshot.json')));
  state = {...empty(), running: ['Build']};
  await assert.rejects(run('snapshot', '1'), /仍在执行/);
  state = {...empty(), pending_async_tools: 1};
  assert.equal((await run('status', '1')).state.phase, 'background');
  await assert.rejects(run('snapshot', '1'), /异步工具/);
  state = {...empty(), queued: [
    ['Review', {goalId: 'G-0001'}],
    ['Review', {replyMode: 'peer_message', prompt: 'not copied'}],
    ['Build', {asyncWake: true, prompt: 'not copied'}],
    {id: 9},
  ]};
  const {state: queued} = await run('status', '1');
  assert.equal(queued.phase, 'queued');
  assert.equal(queued.queued, 4);
  assert.deepEqual(queued.queued_by_member, [
    {agent: 'Build', counts: {async_result: 1}}, {agent: 'Review', counts: {goal: 1, peer_message: 1}},
  ]);
  assert.equal(queued.queued_unattributed, 1);
  assert.equal(queued.running_dispatches, null);
  assert(!JSON.stringify(queued).includes('not copied'));
  const active = {agent: 'Review', dispatch: 8, kind: 'goal'};
  state = {...empty(), running: ['Review'], running_dispatches: [{...active, context: 'not copied'}]};
  const {state: running} = await run('status', '1');
  assert.deepEqual(running.running_dispatches, [active]);
  assert(!JSON.stringify(running).includes('not copied'));
  state.running_dispatches = [{...active, kind: 'not copied'}];
  assert.equal((await run('status', '1')).state.running_dispatches, null);
  state = {...empty(), dispatch_needs_check: [{id: 8, agent: 'Build', context: {needsCheckReason: 'pi_failed'}}],
    goals: [{id: 'G-0001', status: 'paused', round: 2, reason: 'not copied'}],
    stream: [{seq: 11, kind: 'system', source: 'Build', payload: {error: 'pi_failed', text: 'not copied'}}]};
  const before = await run('snapshot', '1');
  assert(!before.files.some(file => file.path.startsWith('.teamharness/bash-runtime')));
  assert.equal(fs.statSync(path.join(scratch, 'large-cache')).size, 65 * 1024 * 1024);
  assert.equal(before.state.phase, 'needs_check');
  assert.equal(before.deployment, null);
  assert.deepEqual(before.state.needs_check, [{id: 8, agent: 'Build', reason: 'pi_failed'}]);
  assert.deepEqual(before.state.recent_failures, [{seq: 11, agent: 'Build', code: 'pi_failed'}]);
  assert.deepEqual(before.state.goals, [{id: 'G-0001', status: 'paused', round: 2}]);
  assert(!JSON.stringify(before).includes('not copied'));
  assert.deepEqual(before.files.filter(x => x.path.startsWith('outside')), [
    {path: 'outside-hardlink', type: 'non_regular_or_shared'}, {path: 'outside-link', type: 'symlink'},
  ]);
  assert.equal(before.files.find(x => x.path === 'old.txt').sha256, createHash('sha256').update('old').digest('hex'));
  await assert.rejects(run('snapshot', '1'), {code: 'EEXIST'});
  const {workspace: second} = await run('prepare', '2');
  assert.notEqual(first, second);
  assert.deepEqual(fs.readdirSync(second), []);
  assert.equal(fs.readFileSync(path.join(first, 'old.txt'), 'utf8'), 'old');
  sessions.push({id: uuid2, workspace: second, agents});
  state = empty();
  await run('bind', '2', uuid2);
  fs.writeFileSync(path.join(second, 'new.txt'), 'new');
  fs.writeFileSync(path.join(second, 'change.txt'), 'second');
  const runtime = path.join(path.dirname(second), 'runtime');
  fs.mkdirSync(runtime);
  const deployment = {release_manifest_sha256: hash('release'), worker_runtime_sha256: hash('worker'),
    web_sha256: hash('web'), startup_provider_protocols: [{provider: 'gateway', api: 'openai-responses'}]};
  fs.writeFileSync(path.join(runtime, 'deployment.json'), JSON.stringify({...deployment, ignored: 'not copied',
    startup_provider_protocols: deployment.startup_provider_protocols.map(item => ({...item, ignored: 'not copied'}))}));
  await run('snapshot', '2');
  const compared = await run('compare', '1', '2');
  assert.equal(compared.before.goals[0].status, 'paused');
  assert.deepEqual(compared.after.goals, []);
  assert.deepEqual(compared.deployments, {before: null, after: deployment});
  assert.deepEqual(compared.artifacts, {
    added: ['new.txt'], removed: ['fixtures/.teamharness/bash-runtime/sample.txt', 'old.txt', 'outside-hardlink', 'outside-link'],
    changed: ['change.txt'],
  });
});

test('rejects non-test sessions, reused workspaces and filesystem escapes', async t => {
  const projectRoot = fixture(t);
  let sessions = [];
  let state = empty();
  const run = (...args) => acceptance(args, {projectRoot,
    get: async endpoint => endpoint === '/api/v2/conversations' ? {sessions} : state});
  await assert.rejects(run('prepare', '../tmp', '2.1', '1'), /用法/);
  assert.equal((await run('prepare', 'news', '3.1', '1')).required_agents, 2);
  const {workspace} = await run('prepare', 'smoke', '2.1', '1');
  await assert.rejects(run('bind', 'smoke', '2.1', '1', 'default'), /用法/);
  sessions = [{id: uuid1, workspace: projectRoot, agents}];
  await assert.rejects(run('bind', 'smoke', '2.1', '1', uuid1), /隔离目录/);
  sessions[0].workspace = workspace;
  sessions[0].agents = ['Build'];
  await assert.rejects(run('bind', 'smoke', '2.1', '1', uuid1), /数量/);
  sessions[0].agents = agents;
  sessions.push({id: uuid2, workspace, agents});
  await assert.rejects(run('bind', 'smoke', '2.1', '1', uuid1), /复用/);
  sessions.pop();
  state = {...empty(), goals: [{id: 'G-0001', status: 'running'}]};
  await assert.rejects(run('bind', 'smoke', '2.1', '1', uuid1), /空历史/);
  state = empty();
  await run('bind', 'smoke', '2.1', '1', uuid1);
  sessions[0].workspace = projectRoot;
  await assert.rejects(run('status', 'smoke', '2.1', '1'), /隔离目录/);
  fs.symlinkSync(projectRoot, path.join(projectRoot, 'tmp/acceptance-campaigns/escape'));
  await assert.rejects(run('prepare', 'escape', '2.1', '1'), /符号链接/);
});

test('snapshot rejects tool-only activity between identical idle summaries', async t => {
  const projectRoot = fixture(t);
  let workspace;
  let cursor = 19;
  let invalidTrace = false;
  let sampling = false;
  let stateReads = 0;
  const run = (verb, extra = []) => acceptance([verb, 'smoke', '2.1', '1', ...extra], {
    projectRoot,
    get: async endpoint => {
      if (endpoint === '/api/v2/conversations') return {sessions: [{id: uuid1, workspace, agents}]};
      if (endpoint === `/api/v2/conversations/${uuid1}/trace?recent=1&limit=1`) {
        return {events: [{seq: cursor}], next_cursor: invalidTrace ? cursor + 1 : cursor};
      }
      assert.equal(endpoint, `/api/v2/conversations/${uuid1}/state`);
      if (sampling && ++stateReads === 2) {
        fs.writeFileSync(path.join(workspace, 'result.txt'), 'new');
        cursor += 4;
      }
      return empty();
    },
  });
  ({workspace} = await run('prepare'));
  fs.writeFileSync(path.join(workspace, 'result.txt'), 'old');
  await run('bind', [uuid1]);
  sampling = true;
  await assert.rejects(run('snapshot'), /运行轨迹已变化/);
  assert(!fs.existsSync(path.join(path.dirname(workspace), 'snapshot.json')));
  sampling = false;
  invalidTrace = true;
  await assert.rejects(run('snapshot'), /运行轨迹游标无效/);
  assert(!fs.existsSync(path.join(path.dirname(workspace), 'snapshot.json')));
  invalidTrace = false;
  const record = await run('snapshot');
  assert.equal(record.trace_cursor, 23);
  assert.equal(record.files[0].sha256, hash('new'));
});

test('CLI uses GET only against the loopback API', async t => {
  const projectRoot = fixture(t);
  const {workspace} = await acceptance(['prepare', 'smoke', '2.1', '1'], {projectRoot});
  const requests = [];
  const server = createServer((req, res) => {
    requests.push([req.method, req.url]);
    res.setHeader('Content-Type', 'application/json');
    const response = req.url === '/api/v2/conversations' ? {sessions: [{id: uuid1, workspace, agents}]}
      : req.url.endsWith('/trace?recent=1&limit=1') ? emptyTrace : empty();
    res.end(JSON.stringify(response));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const options = {projectRoot, origin: `http://127.0.0.1:${server.address().port}`};
  await acceptance(['bind', 'smoke', '2.1', '1', uuid1], options);
  await acceptance(['status', 'smoke', '2.1', '1'], options);
  await acceptance(['snapshot', 'smoke', '2.1', '1'], options);
  assert.equal(requests.length, 9);
  assert(requests.every(([method]) => method === 'GET'));
  assert.deepEqual(await dispatchRustHttp([], options.origin), empty());
  assert.deepEqual(requests.at(-1), ['GET', '/api/v2/state']);
  await assert.rejects(acceptance(['status', 'smoke', '2.1', '1'], {...options, origin: 'http://localhost:1234'}),
    {code: 'rust_cli_config'});
  const child = spawn(process.execPath, [new URL('../src/interfaces/cli/main.mjs', import.meta.url).pathname, 'help']);
  let stdout = '';
  child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
  assert.equal((await once(child, 'close'))[0], 0);
  assert(JSON.parse(stdout).commands.some(command => command.startsWith('acceptance prepare')));
});
