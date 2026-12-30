import assert from 'node:assert/strict';
import {spawn, spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {once} from 'node:events';
import {
  lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs';
import {createServer} from 'node:https';
import {join} from 'node:path';
import {createInterface} from 'node:readline';
import {DatabaseSync} from 'node:sqlite';
import {setTimeout as sleep} from 'node:timers/promises';
import {fileURLToPath, pathToFileURL} from 'node:url';
import test from 'node:test';
import {Ledger} from '../src/infrastructure/ledger.mjs';
import {SqliteDispatch} from '../src/infrastructure/sqlite-dispatch.mjs';
import {Store} from '../src/infrastructure/store.mjs';
import {Trace} from '../src/infrastructure/trace.mjs';
import {providerConfigEnv} from '../src/prototypes/team-runtime-host/provider-settings.mjs';
import {settingsFor} from './fixtures/chat-completions.mjs';
import {rustBinaries} from './fixtures/rust-binaries.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const binary = rustBinaries(['team-runtime-host', 'sqlite-manual-dispatch'], process.env.HARNESS_ACCEPTANCE_BIN_DIR);

const STOP = {name: 'stop_working', args: {reason: 'synthetic'}};
const liveSkills = process.env.TEAMHARNESS_TEST_WEB_SKILLS === '1';
const [research, review] = JSON.parse(readFileSync(join(root, 'configs/news-agents.json'), 'utf8'));
const webSkills = research.skills;
assert.deepEqual(review.skills, webSkills);
const skillRoot = join(process.env.HOME, '.agents/skills');
const scriptPath = relative => `'${join(skillRoot, relative).replaceAll("'", "'\\''")}'`;
const WAIT = mode => ({name: encodedAsyncTool('custom.delay'), args: {async: true, marker: `G162_MODE_${mode}`}});
const encodedAsyncTool = name => `fn_${createHash('sha256').update(name).digest('hex').slice(0, 61)}`;
const scripts = {
  skillcheck: [{name: 'skill', args: {name: 'sample'}}, STOP],
  webskills: [...webSkills.map(name => ({name: 'skill', args: {name}})),
    {name: 'bash', args: {command: `node ${scriptPath('free-web-search/scripts/fws.mjs')} search 'European Commission press releases' -n 2 --json`}},
    {name: 'bash', args: {command: `node ${scriptPath('free-web-fetch/scripts/fwf.mjs')} get https://commission.europa.eu/index_en --backend direct --max-chars 600`}}, STOP],
  positive: [{name: 'read', args: {path: 'fixture.txt'}}, STOP],
  readonly: [{name: 'read', args: {path: 'fixture.txt'}}, STOP],
  pinned: [{name: 'read', args: {path: 'fixture.txt'}}, STOP],
  escape: [{name: 'read', args: {path: '../outside.txt'}}, STOP],
  symlink: [{name: 'read', args: {path: 'link.txt'}}, STOP],
  fifo: [{name: 'read', args: {path: 'fifo'}}, STOP],
  large: [{name: 'read', args: {path: 'large.txt'}}, STOP],
  tighten: [{name: 'read', args: {path: 'fixture.txt'}}, STOP],
  revoked: [{name: 'read', args: {path: 'fixture.txt'}}, STOP],
  asyncactive: [WAIT('asyncactive'), {name: 'read', args: {path: 'fixture.txt'}}, STOP],
  asyncidle: [WAIT('asyncidle'), STOP, STOP],
  asyncbash: [{name: 'bash', args: {async: true, command: `node -e 'setTimeout(()=>process.stdout.write("G162_MODE_asyncbash"),1000)'; exit 7`}}, STOP, STOP],
  asyncbashtimeout: [{name: 'bash', args: {async: true, command: 'cat fifo', timeout: 1}}, STOP, STOP],
  bashsleep: [{name: 'bash', args: {command: 'echo changed > fixture.txt; sleep 290; date', timeout: 350}}, STOP],
  bashnonzero: [{name: 'bash', args: {command: 'printf DIAGNOSTIC; exit 7', timeout: 60}}, STOP],
  editmismatch: [{name: 'edit', args: {path: 'fixture.txt', old: 'FIXTURE_STALE_TEXT', replacement: 'unexpected'}}, STOP],
  asynccustom: [{name: 'custom_delay', args: {async: true, marker: 'G162_MODE_asynccustom'}}, STOP, STOP],
  asyncdotted: [{name: encodedAsyncTool('custom.delay'), args: {async: true, marker: 'G162_MODE_asyncdotted'}}, STOP, STOP],
  asyncunicode: [{name: encodedAsyncTool('自定义校验'), args: {async: true, marker: 'G162_MODE_asyncunicode'}}, STOP, STOP],
  asynccustomerror: [{name: 'custom_delay', args: {async: true, marker: 'G162_MODE_asynccustomerror'}}, STOP, STOP],
  asynccancel: [{name: 'custom_delay', args: {marker: 'unexpected completion'}, async: true}, STOP],
  asyncresume: [STOP, STOP, STOP],
};

function textContent(message) {
  if (typeof message?.content === 'string') return message.content;
  if (Array.isArray(message?.content)) return message.content.map(part => part?.text ?? '').join('');
  return '';
}

const scenario = liveSkills ? 'Pi loads installed skills and runs public search and fetch' : 'real Pi preserves rooted reads and async receipts';
for (const api of ['openai-chat-completions', 'openai-responses']) test(`${api}: ${scenario}`,
  {timeout: 90_000}, async context => {
  const responses = api === 'openai-responses';
  const work = mkdtempSync(join(root, 'tmp/g162-'));
  const catalog = liveSkills ? skillRoot : join(work, 'skills');
  if (!liveSkills) {
    mkdirSync(join(catalog, 'sample'), {recursive: true});
    writeFileSync(join(catalog, 'sample/SKILL.md'), '---\nname: sample\ndescription: sample summary\n---\nprivate skill body');
  }
  const workspace = join(work, 'workspace');
  const moved = join(work, 'workspace-moved');
  mkdirSync(workspace);
  writeFileSync(join(workspace, 'fixture.txt'), 'G162_POSITIVE_BYTES');
  writeFileSync(join(work, 'outside.txt'), 'G162_OUTSIDE_SECRET');
  symlinkSync(join(work, 'outside.txt'), join(workspace, 'link.txt'));
  writeFileSync(join(workspace, 'large.txt'), 'x'.repeat(256 * 1024 + 1));
  assert.equal(spawnSync('mkfifo', [join(workspace, 'fifo')]).status, 0);
  const rootIdentity = (() => {
    const stat = lstatSync(workspace, {bigint: true});
    return `${stat.dev}:${stat.ino}`;
  })();

  const key = join(work, 'key.pem');
  const cert = join(work, 'cert.pem');
  const generated = spawnSync('openssl', ['req', '-x509', '-nodes', '-newkey', 'rsa:2048', '-days', '1',
    '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1', '-keyout', key, '-out', cert]);
  assert.ifError(generated.error);
  assert.equal(generated.status, 0, generated.stderr?.toString());

  const file = join(work, 'team.manual-dispatch-fixture.sqlite');
  const received = new Map();
  const advertised = new Map();
  const asyncReceipts = new Map();
  const asyncModes = new Map();
  const failures = [];
  const server = createServer({key: readFileSync(key), cert: readFileSync(cert)}, async (request, response) => {
    try {
      assert.equal(request.method, 'POST');
      assert.equal(request.url, responses ? '/v1/responses' : '/v1/chat/completions');
      let payload = '';
      for await (const chunk of request) payload += chunk;
      const body = JSON.parse(payload);
      const bash = body.tools?.map(tool => responses ? tool : tool.function).find(tool => tool.name === 'bash');
      if (bash) assert.match(bash.description, liveSkills ? /full-access.*可联网/ : /workspace-write.*不能访问宿主网络/);
      const history = responses ? body.input.flatMap(item => {
        if (item.type === 'function_call') return [{role: 'assistant', tool_calls: [{id: item.call_id}]}];
        if (item.type === 'function_call_output') return [{role: 'tool', tool_call_id: item.call_id, content: item.output}];
        return [item];
      }) : body.messages;
      const messages = history.slice(Math.max(0, history.findLastIndex(message => message.role === 'user')));
      const receipt = messages.find(message => message.role === 'tool' &&
        message.tool_call_id?.startsWith('th-result-'));
      const mode = asyncModes.get(receipt?.tool_call_id) ?? history.filter(message => message.role === 'user')
        .map(textContent).reverse().join('\n').match(/G162_MODE_(\w+)/)?.[1];
      assert(mode, 'mode marker missing from provider request');
      if (mode === 'skillcheck') {
        assert.equal(history.filter(message => message.role === 'user' && textContent(message).includes('sample summary')).length, 1);
        assert.match(JSON.stringify(body.tools), /sample/);
        assert(!JSON.stringify(body.tools).includes('private skill body'));
      }
      if (!advertised.has(mode)) advertised.set(mode,
        (body.tools ?? []).map(entry => responses ? entry.name : entry.function?.name).filter(Boolean));
      const completed = messages.filter(message => message.role === 'assistant' &&
        message.tool_calls?.some(call => !call.id.startsWith('th-result-'))).length;
      if (mode.startsWith('async')) {
        if (receipt) {
          const pair = messages[messages.indexOf(receipt) - 1];
          assert.equal(pair.tool_calls[0].id, receipt.tool_call_id);
          const expected = {asyncbash: /"stdout":"G162_MODE_asyncbash"/, asyncbashtimeout: /tool_timeout/,
            asynccustom: /G162_MODE_asynccustom/, asyncdotted: /G162_MODE_asyncdotted/, asyncunicode: /G162_MODE_asyncunicode/,
            asynccustomerror: /未成功\nG162_MODE_asynccustomerror/, asyncresume: /interrupted/};
          assert.match(receipt.content, expected[mode] ?? new RegExp(`G162_MODE_${mode}`));
          if (mode === 'asyncbash') assert.match(receipt.content, /exec_failed[\s\S]*"exit":7/);
          asyncReceipts.set(mode, (asyncReceipts.get(mode) ?? 0) + 1);
        }
        if (completed === 1) {
          assert.equal(receipt, undefined, 'follow-up must not wait for the background timer');
          if (mode === 'asyncactive') await sleep(1800);
        }
        if (mode !== 'asyncactive' && receipt) {
          assert.equal(completed, 0, 'idle result must arrive in a new dispatch');
        }
      }
      if (completed > 0) {
        const callId = `${mode}-${completed - 1}`;
        const result = messages.find(message => message.tool_call_id === callId);
        if (result && !received.has(`${mode}:${completed - 1}`)) {
          const text = textContent(result);
          received.set(`${mode}:${completed - 1}`, text);
          if (mode === 'asyncbashtimeout' && completed === 1) {
            const queued = JSON.parse(text);
            assert.equal(queued.status, 'queued');
            assert.match(queued.job_id, /^\d+-\d+$/);
            asyncModes.set(`th-result-${queued.job_id}`, mode);
          }
        }
      }
      if (mode === 'revoked' && completed === 0) {
        const revoke = new DatabaseSync(file);
        try {
          revoke.exec('PRAGMA busy_timeout=3000');
          revoke.prepare("UPDATE ledger_roster SET active=0 WHERE team_id='fixture' AND agent='A'").run();
        } finally { revoke.close(); }
      }
      const step = scripts[mode][mode.startsWith('async') && mode !== 'asyncactive' && receipt ? 2 : completed];
      assert(step, `unexpected continuation for ${mode}`);
      const call = {id: `${mode}-${completed}`, type: 'function',
        ...(step.async ? {async: true} : {}),
        function: {name: step.name, arguments: JSON.stringify(step.args)}};
      const frame = (delta, reason) => `data: ${JSON.stringify({choices: [
        {index: 0, delta, finish_reason: reason},
      ]})}\n\n`;
      response.writeHead(200, {'Content-Type': 'text/event-stream'});
      if (responses) {
        const output = [{type: 'function_call', id: `item-${call.id}`, call_id: call.id,
          ...call.function, ...(step.async ? {async: true} : {})}];
        response.end(`data: ${JSON.stringify({type: 'response.completed', response: {status: 'completed', output}})}\n\n`);
      } else response.end(frame({tool_calls: [{index: 0, ...call}]}, null) + frame({}, 'tool_calls') + 'data: [DONE]\n\n');
    } catch (error) {
      failures.push(error.stack);
      response.destroy();
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');

  const seed = new Store(file);
  try {
    for (const marker of ['rust-r4-candidate', 'rust-manual-dispatch', 'r5-runtime-writer']) {
      seed.put(`fixture:${marker}`, true);
    }
    seed.put('fixture:rust-r4-recovery-team', 'fixture');
    seed.put('control:run-generation', 7);
    seed.put('active-profile', 'local');
    if (liveSkills) seed.put('conversation-permission', 'full-access');
    seed.put('agent-library:A:1', {id: 'A', version: 1, profile: 'local', prompt: 'fixture'});
    new Ledger(seed, {teamId: 'fixture', participants: ['A']});
    new SqliteDispatch(seed);
    new Trace(seed).initialize();
  } finally { seed.close(); }

  const config = join(work, 'provider.json');
  const writeConfig = (tools, skills = []) => {
    const base = settingsFor(workspace);
    delete base.api;
    for (const field of ['provider_id', 'base_url', 'credential_ref', 'network']) delete base[field];
    writeFileSync(config, JSON.stringify({active: 'local', skills_root: catalog, providers: {loopback: {
      api, provider_id: 'loopback', network: true, base_url: `https://127.0.0.1:${server.address().port}/v1`,
      credential_ref: 'env:G162_PROVIDER_KEY',
    }}, profiles: {local: {...base, provider: 'loopback', model: 'g162-local', timeout_ms: 5000, max_output: 256}}}));
    const store = new Store(file);
    try { store.put('agent-library:A:1', {id: 'A', version: 1, profile: 'local', prompt: 'fixture', tools, skills}); }
    finally { store.close(); }
  };
  if (liveSkills) writeConfig(research.tools, webSkills);
  else writeConfig(['read'], ['sample']);

  const child = spawn(binary('team-runtime-host'),
    [file, binary('sqlite-manual-dispatch'), '--pi-node', process.execPath,
      '--workspace-root', workspace, '--workspace-root-identity', rootIdentity], {cwd: root,
      env: {...process.env, [providerConfigEnv]: config, NODE_EXTRA_CA_CERTS: cert,
        TEAMHARNESS_ENABLE_FULL_ACCESS: liveSkills ? '1' : '0',
        NODE_OPTIONS: [process.env.NODE_OPTIONS, `--import=${pathToFileURL(join(root, 'tests/fixtures/async-custom-tool-hook.mjs'))}`]
          .filter(Boolean).join(' '),
        G162_PROVIDER_KEY: 'synthetic-only'}, stdio: ['pipe', 'pipe', 'pipe']});
  let stderr = '';
  child.stderr.on('data', chunk => { stderr += chunk; });
  const closed = once(child, 'close');
  const frames = [];
  createInterface({input: child.stdout}).on('line', line => {
    try { frames.push(JSON.parse(line)); } catch { frames.push({event: 'unparsed', line}); }
  });
  context.after(async () => {
    child.stdin.end();
    const guard = setTimeout(() => child.kill(), 3000);
    server.closeAllConnections();
    try { await Promise.all([closed, new Promise(done => server.close(done))]); }
    finally {
      clearTimeout(guard);
      const evidence = join(root, 'tmp/flash-g162-evidence');
      mkdirSync(evidence, {recursive: true});
      writeFileSync(join(evidence, `pi-${liveSkills ? 'webskills' : 'workspace'}-${api}-frames.json`),
        JSON.stringify({stderr, frames, advertised: [...advertised], received: [...received]}, null, 2));
      rmSync(work, {recursive: true, force: true});
    }
  });
  const waitFrame = async (predicate, timeout = 20_000) => {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
      const found = frames.find(predicate);
      if (found) return found;
      if (child.exitCode !== null) break;
      await sleep(20);
    }
    throw new Error(`frame timeout; failures=${failures.join('; ')}; stderr=${stderr}; frames=${JSON.stringify(frames.slice(-6))}`);
  };
  await waitFrame(frame => frame.event === 'ready');

  const clean = () => {
    const db = new DatabaseSync(file);
    try {
      db.exec('PRAGMA busy_timeout=3000');
      db.prepare("UPDATE team_dispatch SET status='finished' WHERE agent='A' " +
        "AND status IN ('pending','claimed','needs_check')").run();
    } finally { db.close(); }
  };
  const run = async mode => {
    const requestId = `run-${mode}`;
    child.stdin.write(`${JSON.stringify({request_id: requestId, op: 'manual_run',
      body: {agent: 'A', prompt: `G162_MODE_${mode}`}})}\n`);
    const control = await waitFrame(frame => frame.event === 'control_result' && frame.request_id === requestId);
    if (!control.ok) throw new Error(`${mode} control rejected: ${control.error}; stderr=${stderr}`);
    if (control.result.status === 'busy') { clean(); return {busy: true}; }
    const id = control.result.dispatch;
    const done = await waitFrame(frame => ['finished', 'needs_check', 'interrupted'].includes(frame.event) &&
      (frame.id === undefined || frame.id === id));
    if (done.event !== 'finished') clean();
    return {id, event: done.event};
  };

  if (liveSkills) {
    assert.equal((await run('webskills')).event, 'finished', stderr);
    assert.deepEqual(failures, []);
    for (const [index, name] of webSkills.entries()) {
      assert(received.get(`webskills:${index}`)?.includes(join(catalog, name)), name);
    }
    const search = JSON.parse(received.get('webskills:2'));
    assert.equal(search.exit, 0);
    assert(JSON.parse(search.stdout).results.some(item => item.url.startsWith('https://')));
    const page = JSON.parse(received.get('webskills:3'));
    assert.equal(page.exit, 0);
    assert.match(page.stdout, /European Commission/);
    return;
  }
  assert.equal((await run('skillcheck')).event, 'finished', stderr);
  assert.match(received.get('skillcheck:0') ?? '', /不能执行[\s\S]*private skill body/);
  writeConfig(['read']);
  assert.equal((await run('positive')).event, 'finished', stderr);
  assert(!advertised.get('positive').includes('skill'));
  assert(advertised.get('positive')?.includes('read'));
  assert(!advertised.get('positive')?.some(name => ['write', 'edit', 'exec', 'bash'].includes(name)));
  assert.match(received.get('positive:0') ?? '', /G162_POSITIVE_BYTES/);
  assert.equal((await run('asyncactive')).event, 'finished', stderr);
  assert.equal(asyncReceipts.get('asyncactive'), 1);
  const idleAsync = await run('asyncidle');
  assert.equal(idleAsync.event, 'finished', stderr);
  await waitFrame(frame => frame.event === 'finished' && frame.id > idleAsync.id);
  assert.equal(asyncReceipts.get('asyncidle'), 1);
  const custom = await run('asynccustom');
  assert.equal(custom.event, 'finished', stderr);
  assert.equal(asyncReceipts.get('asynccustom'), undefined, 'origin finished before detached custom tool');
  await waitFrame(frame => frame.event === 'finished' && frame.id > custom.id);
  assert.equal(asyncReceipts.get('asynccustom'), 1);
  for (const mode of ['asyncdotted', 'asyncunicode']) {
    const customRun = await run(mode);
    assert.equal(customRun.event, 'finished', stderr);
    assert.match(received.get(`${mode}:0`), /^\{"status":"queued",/, mode);
    await waitFrame(frame => frame.event === 'finished' && frame.id > customRun.id);
    assert.equal(asyncReceipts.get(mode), 1);
  }
  const asyncTrace = () => {
    const reader = new DatabaseSync(file, {readOnly: true});
    try {
      return reader.prepare('SELECT event FROM runtime_trace ORDER BY seq').all()
        .map(row => JSON.parse(row.event));
    } finally { reader.close(); }
  };
  const assertAsyncTrace = (name, outcomes) => {
    const events = asyncTrace();
    const tool = events.filter(event => event.tool_name === name);
    const starts = tool.filter(event => event.kind === 'tool_started');
    assert.equal(starts.length, outcomes.length);
    for (const [index, start] of starts.entries()) {
      const terminal = tool.filter(event => event.step_id === start.step_id && event.kind !== 'tool_started');
      assert.equal(terminal.length, 1);
      assert.equal(terminal[0].run_id, start.run_id);
      assert.equal(terminal[0].kind, outcomes[index] ? 'tool_failed' : 'tool_finished');
      assert.equal(terminal[0].code, outcomes[index]);
      assert(events.indexOf(terminal[0]) > events.indexOf(start));
    }
  };
  const customTrace = asyncTrace();
  const customResult = customTrace.find(event => event.tool_name === 'custom_delay' && event.kind === 'tool_finished');
  assert(customResult);
  assert(customTrace.findIndex(event => event.run_id === customResult.run_id && event.kind === 'run_finished')
    < customTrace.indexOf(customResult));
  const customError = await run('asynccustomerror');
  assert.equal(customError.event, 'finished', stderr);
  await waitFrame(frame => frame.event === 'finished' && frame.id > customError.id);
  assert.equal(asyncReceipts.get('asynccustomerror'), 1);
  assertAsyncTrace('custom_delay', [undefined, 'tool_error']);
  assertAsyncTrace('custom.delay', [undefined, undefined, undefined]);
  const cancelled = await run('asynccancel');
  assert.equal(cancelled.event, 'finished', stderr);
  child.stdin.write(`${JSON.stringify({op: 'stop', request_id: 'stop-async'})}\n`);
  assert.equal((await waitFrame(frame => frame.event === 'control_result' && frame.request_id === 'stop-async')).ok, true);
  assert.equal((await run('asyncresume')).event, 'finished', stderr);
  assert.equal(asyncReceipts.get('asyncresume'), 1);
  assertAsyncTrace('custom_delay', [undefined, 'tool_error', 'control_stop']);
  if (process.platform === 'darwin') {
    writeConfig(['read', 'bash']);
    const bash = await run('asyncbash');
    assert.equal(bash.event, 'finished', stderr);
    await waitFrame(frame => frame.event === 'finished' && frame.id > bash.id);
    assert.equal(asyncReceipts.get('asyncbash'), 1);
    const deadline = await run('asyncbashtimeout');
    assert.equal(deadline.event, 'finished', stderr);
    await waitFrame(frame => frame.event === 'finished' && frame.id > deadline.id);
    assert.equal(asyncReceipts.get('asyncbashtimeout'), 1);
    assertAsyncTrace('bash', ['exec_failed', 'tool_timeout']);
    const bashTrace = asyncTrace();
    const timeout = bashTrace.find(event => event.tool_name === 'bash' && event.code === 'tool_timeout');
    const finished = bashTrace.find(event => event.run_id === timeout.run_id && event.kind === 'run_finished');
    assert(finished && bashTrace.indexOf(finished) < bashTrace.indexOf(timeout));
    const nonzero = await run('bashnonzero');
    assert.equal(nonzero.event, 'finished', stderr);
    assert.match(received.get('bashnonzero:0'), /exec_failed[\s\S]*"exit":7[\s\S]*"stdout":"DIAGNOSTIC"/);
    assertAsyncTrace('bash', ['exec_failed', 'tool_timeout', 'exec_failed']);
    assert.equal((await run('bashsleep')).event, 'finished', stderr);
    assert.match(received.get('bashsleep:0'), /sleep_disabled.*整条命令未执行/);
    assert.equal(readFileSync(join(workspace, 'fixture.txt'), 'utf8'), 'G162_POSITIVE_BYTES');
  }

  writeConfig(['read', 'edit']);
  assert.equal((await run('editmismatch')).event, 'finished', stderr);
  assert.match(received.get('editmismatch:0'), /^edit_mismatch: .*重新读取文件/);
  assertAsyncTrace('edit', ['edit_mismatch']);
  assert.equal(readFileSync(join(workspace, 'fixture.txt'), 'utf8'), 'G162_POSITIVE_BYTES');
  writeConfig(['read']);

  const permission = new DatabaseSync(file);
  try {
    permission.exec('PRAGMA busy_timeout=3000');
    permission.prepare("INSERT INTO records(key,value) VALUES('conversation-permission','\"read-only\"') " +
      'ON CONFLICT(key) DO UPDATE SET value=excluded.value').run();
  } finally { permission.close(); }
  assert.equal((await run('readonly')).event, 'finished', stderr);
  assert.match(received.get('readonly:0') ?? '', /G162_POSITIVE_BYTES/);

  renameSync(workspace, moved);
  mkdirSync(workspace);
  writeFileSync(join(workspace, 'fixture.txt'), 'G162_DECOY_REPLACEMENT');
  assert.equal((await run('pinned')).event, 'finished', stderr);
  assert.match(received.get('pinned:0') ?? '', /G162_POSITIVE_BYTES/);
  assert.doesNotMatch(received.get('pinned:0') ?? '', /G162_DECOY_REPLACEMENT/);

  const escape = await run('escape');
  assert(['finished', 'needs_check'].includes(escape.event), stderr);
  assert.match(received.get('escape:0') ?? '', /path/);
  assert.doesNotMatch(received.get('escape:0') ?? '', /G162_OUTSIDE_SECRET/);

  const symlink = await run('symlink');
  assert(['finished', 'needs_check'].includes(symlink.event), stderr);
  assert.match(received.get('symlink:0') ?? '', /tool_permission/);
  assert.doesNotMatch(received.get('symlink:0') ?? '', /G162_OUTSIDE_SECRET/);

  const fifo = await run('fifo');
  assert(['finished', 'needs_check'].includes(fifo.event), stderr);
  assert.match(received.get('fifo:0') ?? '', /tool_permission/);

  const large = await run('large');
  assert(['finished', 'needs_check'].includes(large.event), stderr);
  assert.match(received.get('large:0') ?? '', /output_limit/);

  writeConfig([]);
  const tightened = await run('tighten');
  assert.notEqual(tightened.event, undefined, stderr);
  assert(!advertised.get('tighten')?.includes('read'));
  assert.doesNotMatch(received.get('tighten:0') ?? '', /G162_POSITIVE_BYTES/);

  writeConfig(['read']);
  const revoked = await run('revoked');
  assert.notEqual(revoked.event, undefined, stderr);
  assert.doesNotMatch(received.get('revoked:0') ?? '', /G162_POSITIVE_BYTES/);
  if (received.has('revoked:0')) assert.match(received.get('revoked:0'), /tool_permission/);

  assert.equal(readFileSync(join(moved, 'fixture.txt'), 'utf8'), 'G162_POSITIVE_BYTES');
  assert.equal(readFileSync(join(workspace, 'fixture.txt'), 'utf8'), 'G162_DECOY_REPLACEMENT');
  assert.equal(readFileSync(join(work, 'outside.txt'), 'utf8'), 'G162_OUTSIDE_SECRET');
  assert.deepEqual(failures, [], stderr);
});
