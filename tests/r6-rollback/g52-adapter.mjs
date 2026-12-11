import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {readFileSync, realpathSync} from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {parseCommand} from '../../src/application/commands.mjs';
import {newTaskFingerprint} from '../../src/application/new-task-command.mjs';
import {redact} from '../../src/infrastructure/config.mjs';

const root = realpathSync(fileURLToPath(new URL('../../', import.meta.url)));
const input = JSON.parse(readFileSync(0, 'utf8'));
const {version, workspace, sessions} = input;
assert.equal(version, 1);
assert.equal(workspace, realpathSync(workspace));
assert(path.dirname(workspace) === path.join(root, 'tmp') && path.basename(workspace).startsWith('r6-rollback-'));
const target = path.join(workspace, 'build');

function invoke(executable, args, payload) {
  const child = spawnSync(executable, args, {cwd: root, encoding: 'utf8', timeout: 60_000, input: payload});
  assert.ifError(child.error);
  assert.equal(child.status, 0, child.stderr);
  return child.stdout;
}

invoke(process.env.CARGO || path.join(process.env.HOME, '.cargo/bin/cargo'), ['build', '--offline', '--locked',
  '--manifest-path', 'src/prototypes/sqlite-new-task/Cargo.toml', '--target-dir', target]);

const results = sessions.map(({id, database, request, at, dispatchAgents}) => {
  const file = realpathSync(database);
  assert(file.startsWith(`${workspace}${path.sep}`) && file.endsWith('.new-task-fixture.sqlite'));
  const {text, run, request_id: requestId} = request;
  const parsed = parseCommand(redact(text));
  assert.equal(parsed.name, 'new_task');
  const digest = createHash('sha256').update(requestId).digest('hex');
  const result = invoke(path.join(target, 'debug/teamharness-sqlite-new-task'), [file], JSON.stringify({
    team: 'default', at, title: parsed.title, goal: parsed.goal, acceptance: parsed.acceptance, body: parsed.raw,
    agents: parsed.agents, run, status: 'ready', dispatchAgents,
    key: `command-receipt-v2:${digest}`, legacyKey: `command-receipt:${requestId}`,
    fingerprint: newTaskFingerprint(text, run),
  }));
  return {id, result: JSON.parse(result)};
});
console.log(JSON.stringify({version, results}));
