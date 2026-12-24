import assert from 'node:assert/strict';
import {spawn, spawnSync} from 'node:child_process';
import {once} from 'node:events';
import {lstatSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {createInterface} from 'node:readline';
import {fileURLToPath} from 'node:url';
import test from 'node:test';
import {Store} from '../src/infrastructure/store.mjs';
import {Ledger} from '../src/infrastructure/ledger.mjs';
import {SqliteDispatch} from '../src/infrastructure/sqlite-dispatch.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
test('dispatch failures stay distinct and a nonzero Bash exit is traced without losing output', {skip: process.platform === 'win32', timeout: 90000}, async () => {
  const host = 'team-runtime-host';
  const worker = 'sqlite-manual-dispatch';
  const binDir = process.env.HARNESS_ACCEPTANCE_BIN_DIR;
  for (const crate of binDir ? [] : [host, worker]) {
    const built = spawnSync(process.env.CARGO || join(process.env.HOME, '.cargo/bin/cargo'),
      ['build', '--offline', '--locked', '--manifest-path', `src/prototypes/${crate}/Cargo.toml`], {cwd: root, encoding: 'utf8', timeout: 35000});
    assert.ifError(built.error);
    assert.equal(built.status, 0, built.stderr);
  }
  const binary = name => join(binDir ?? join(root, `src/prototypes/${name}/target/debug`), `teamharness-${name}`);
  const directory = mkdtempSync(join(root, 'tmp/dispatch-diagnostic-'));
  const file = join(directory, 'diagnostic.manual-dispatch-fixture.sqlite');
  const shim = join(directory, 'node-shim');
  const checkBash = process.platform === 'darwin';
  let child, exited;
  try {
    writeFileSync(shim, `#!/bin/sh
if [ "$1" = "--import" ]; then shift 2; fi
case "$2" in
  1) printf '{"event":"pi_outcome","id":%s,"generation":%s,"status":"error","reason":"http_503"}\\n' "$2" "$3" ;;
  3)
    printf '{"event":"tool_request","id":%s,"generation":%s,"name":"bash","call_id":"shell","observed_broadcast_seq":0,"args":{"command":"printf partial; exit 7"}}\\n' "$2" "$3"
    IFS= read -r reply || exit 1
    case "$reply" in
      *'"exit":7'*'"stdout":"partial"'*) ;;
      *) exit 1 ;;
    esac
    printf '{"event":"tool_request","id":%s,"generation":%s,"name":"bash","call_id":"deadline","observed_broadcast_seq":0,"args":{"command":"mkfifo deadline && cat deadline","timeout":1}}\\n' "$2" "$3"
    IFS= read -r reply || exit 1
    case "$reply" in
      *'"error":"tool_timeout"'*) ;;
      *) exit 1 ;;
    esac
    printf '{"event":"pi_cursors","id":%s,"generation":%s,"cursors":[0,0,0]}\\n' "$2" "$3"
    exit 0 ;;
esac
exit 1
`, {mode: 0o700});
    const store = new Store(file);
    try {
      store.put('fixture:rust-r4-recovery-team', 'fixture');
      store.put('control:run-generation', 7);
      const participants = checkBash ? ['A', 'B', 'C'] : ['A', 'B'];
      new Ledger(store, {teamId: 'fixture', participants});
      for (const id of participants) store.put(`agent-library:${id}:1`, {id, version: 1, profile: 'fixture', prompt: 'fixture'});
      const dispatch = new SqliteDispatch(store);
      dispatch.enqueue(7, 'A', {prompt: 'explicit error'});
      dispatch.enqueue(7, 'B', {prompt: 'no receipt'});
      if (checkBash) {
        store.put('conversation-permission', 'workspace-write');
        store.put('fixture:rust-r4-tool-policy:C', {tools: ['bash']});
        dispatch.enqueue(7, 'C', {prompt: 'nonzero shell exit'});
      }
    } finally { store.close(); }
    const stat = lstatSync(directory, {bigint: true});
    child = spawn(binary(host), [file, binary(worker), '--pi-node', shim, '--workspace-root', directory,
      '--workspace-root-identity', `${stat.dev}:${stat.ino}`], {cwd: root});
    exited = once(child, 'close');
    let stderr = '';
    child.stderr.on('data', chunk => { stderr += chunk; });
    const observed = new Set();
    let bashFinished = !checkBash;
    const timer = setTimeout(() => child.kill(), 10000);
    timer.unref();
    for await (const line of createInterface({input: child.stdout})) {
      const frame = JSON.parse(line);
      stderr += `\n${line}`;
      if (frame.event === 'needs_check') observed.add(frame.id);
      if (frame.event === 'finished' && frame.id === 3) bashFinished = true;
      if (observed.size === 2 && bashFinished) { child.stdin.end('quit\n'); break; }
    }
    assert.deepEqual(await exited, [0, null], stderr);
    assert.deepEqual([...observed].sort(), [1, 2], stderr);
    const verified = new Store(file);
    try {
      assert.deepEqual(verified.database.prepare("SELECT status, json_extract(context,'$.needsCheckReason') AS reason FROM team_dispatch WHERE id <= 2 ORDER BY id").all()
        .map(({status, reason}) => [status, reason]), [['needs_check', 'http_503'], ['needs_check', 'missing_or_invalid_receipt']]);
      const outcomes = verified.database.prepare('SELECT event FROM runtime_trace ORDER BY seq').all()
        .map(({event}) => JSON.parse(event)).filter(event => ['A', 'B'].includes(event.agent_id) && event.code);
      assert.deepEqual(outcomes.map(({agent_id, kind, code}) => [agent_id, kind, code]).sort(), [
        ['A', 'run_failed', 'provider_error'], ['B', 'run_cancelled', 'unknown_outcome'],
      ]);
      if (checkBash) {
        const trace = verified.database.prepare('SELECT event FROM runtime_trace ORDER BY seq').all()
          .map(({event}) => JSON.parse(event)).filter(event => event.agent_id === 'C' && event.tool_name === 'bash');
        assert.deepEqual(trace.map(({kind, code}) => [kind, code]), [
          ['tool_started', undefined], ['tool_failed', 'exec_failed'],
          ['tool_started', undefined], ['tool_failed', 'tool_timeout'],
        ]);
        assert.equal(trace[0].step_id, trace[1].step_id);
        assert.equal(trace[2].step_id, trace[3].step_id);
        assert.notEqual(trace[0].step_id, trace[2].step_id);
      }
    } finally { verified.close(); }
  } finally {
    if (child && child.exitCode === null && child.signalCode === null) child.kill();
    if (exited) await exited.catch(() => {});
    rmSync(directory, {recursive: true, force: true});
  }
});
