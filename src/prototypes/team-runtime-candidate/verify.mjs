import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdtempSync} from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {Store} from '../../infrastructure/store.mjs';
import {Ledger} from '../../infrastructure/ledger.mjs';
import {SqliteDispatch} from '../../infrastructure/sqlite-dispatch.mjs';

assert.equal(process.argv.length, 2, 'No external database inputs');
const root = fileURLToPath(new URL('../../../', import.meta.url));
const directory = mkdtempSync(path.join(root, 'tmp/r4-candidate-'));
const cargo = process.env.CARGO || path.join(process.env.HOME, '.cargo/bin/cargo');
const target = path.join(directory, 'build');
function run(program, args) {
  const child = spawnSync(program, args, {cwd: root, encoding: 'utf8', timeout: 60_000});
  if (child.error) throw child.error;
  assert.equal(child.status, 0, child.stderr);
  return child.stdout;
}
const buildArgs = crate => ['--offline', '--locked', '--target-dir', target, '--manifest-path',
  `src/prototypes/${crate}/Cargo.toml`];
run(cargo, ['build', ...buildArgs('sqlite-manual-dispatch')]);
run(cargo, ['build', ...buildArgs('team-runtime-candidate')]);
const fixture = path.join(directory, 'flow.manual-dispatch-fixture.sqlite');
const seed = new Store(fixture);
new Ledger(seed, {teamId: 'fixture', participants: ['A']});
new SqliteDispatch(seed);
seed.put('fixture:rust-r4-candidate', true);
seed.put('fixture:rust-manual-dispatch', true);
seed.put('control:run-generation', 7);
seed.close();
const binary = name => path.join(target, 'debug', `teamharness-${name}`);
const receipt = JSON.parse(run(binary('team-runtime-candidate'), [fixture, binary('sqlite-manual-dispatch')]));
assert.deepEqual(receipt, {oldId: 1, newId: 2, oldGeneration: 7, generation: 8, late: 'control_stop'});
const reopened = new Store(fixture);
try {
  assert.equal(reopened.get('control:run-generation'), 8);
  const rows = reopened.database.prepare('SELECT * FROM team_dispatch ORDER BY id').all();
  assert(rows.every(row => Number.isSafeInteger(row.claimant_pid) && row.claimant_pid > 0));
  assert.deepEqual(rows.map(({id, agent, generation, status, context, session_id}) =>
    ({id, agent, generation, status, prompt: JSON.parse(context).prompt, session_id})), [
    {id: 1, agent: 'A', generation: 7, status: 'discarded', prompt: 'original', session_id: null},
    {id: 2, agent: 'A', generation: 8, status: 'finished', prompt: 'replacement', session_id: null},
  ]);
  assert.equal(reopened.database.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
} finally { reopened.close(); }
console.log('PASS Rust G50 decision → G49 claim → Rust stop → late rejected → reopen → fresh claim → finish; Node read-back');
console.log(run(cargo, ['test', ...buildArgs('team-runtime-candidate'), '--', '--nocapture']));
console.log(`Evidence SQLite: ${fixture}`);
