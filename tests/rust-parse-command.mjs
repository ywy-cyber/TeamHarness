import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {parseCommand} from '../src/application/commands.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const fixture = path.join(root, 'src/prototypes/parse-command/Cargo.toml');
const cases = new Set([
  '/new_task 标题 | 目标 | 验收 @A, @B', '/new_task 第一行目标\n第二行细节 @C',
  '/event 事项 | 说明 @B --task T-0001', '/new_task 说明 @分配 的语义 @A, @B',
  '普通消息', '/unknown x', '/satisfy_task T-1 x', '/list_agent', '/list_agent @A', '/stop', '/stop @A',
  '', '/', ' /x2 ', '/K', '⁄help', '/help anything', '/HELP permission', '/permission @A', '/permissions',
  '/LiST_Agent\t', '/STOP\v\r\n', '/add_agent', '/remove_agent no-mention',
  '/ADD_AGENT ignored @B，@A；@B @a', '/remove_agent @A@B;;;', '/add_agent @all',
  '/satisfy_task T-0001 evidence\r\n证据 @Z', '/satisfy_task T-0000001\t证据',
  '/satisfy_task t-0001 evidence', '/satisfy_task T-０００１ evidence', '/satisfy_task T-0001\u00a0',
  '/new_task', '/new_task @A', '/new_task @A,；', '/new_task title | goal',
  '/new_task | only | ', '/new_task | |', '/new_task title || goal || ok | proof @A',
  '/event item', '/event ||', '/event @A --task=T-0001', '/event item | one || two @B --task=T-0001',
  '/event --task=T-0001 item @A', '/event item --task T-0001 --task T-0002 @A',
  '/event item --TASK T-0001', '/event item --task T-001', '/event item --task=T-0001,',
  '/event item --task=T-0001 @B\u00a0@A', '/event item @B\n--task T-0001',
  '/event item\0 | \ud800\udfff @中', '/new_task \udfff lone high \ud800',
  `/new_task ${'a'.repeat(47)}😀 text @A`, `/new_task ${'😀'.repeat(24)}`,
  `/new_task ${'😀'.repeat(25)}`, `/new_task ${'字'.repeat(49)}`,
  `/new_task ${'A'.repeat(49)} | goal`, '/new_task first\rsecond\nthird',
  '/new_task first\u2028second', '/new_task person@example.com', '/new_task person@example @A',
  '/new_task text @A\n@B', '/new_task text @A @B', '/new_task text @A\t@B',
  '/new_task text @A.@B', '/new_task text @A，@B；@A @a @-_09',
  '/add_agent @一 @龥', '/add_agent @龦', '/add_agent @𠀀',
  `/add_agent @${'A'.repeat(32)}`, `/add_agent @${'A'.repeat(33)}`,
  ...['task', 'item', 'new_item', 'list_agents', 'agents', 'add', 'remove', 'cancel',
    'new-task', 'list-agent', 'team_task', 'team_event', 'read', 'search', 'edit'].map(name => `/${name} @A`),
]);

const whitespace = ['\t', '\n', '\v', '\f', '\r', ' ', '\u00a0', '\u1680',
  ...Array.from({length: 11}, (_, offset) => String.fromCharCode(0x2000 + offset)),
  '\u2028', '\u2029', '\u202f', '\u205f', '\u3000', '\ufeff', '\u0085', '\u180e', '\u200b', '\u001c'];
for (const gap of whitespace) {
  cases.add(`${gap}/HELP${gap}`);
  cases.add(`/new_task${gap}title @A${gap}@B${gap}`);
  cases.add(`/event title${gap}--task${gap}T-0001${gap}@B`);
  cases.add(`/satisfy_task T-0001${gap}evidence`);
}

for (const command of ['new_task', 'event', 'add_agent', 'remove_agent']) {
  for (const prefix of ['', 'prefix ', 'a | | b ', 'x @中 content ']) {
    for (const tail of ['@A', '@B,@A;@B', '@A，@中；', '@A\r\n@B', '@A @B', '@A!', '@A@B', '@A --task T-0000', '@A @A @a']) {
      cases.add(`/${command} ${prefix}${tail}`);
    }
  }
}

let seed = 0x35de029a;
function pick(values) {
  seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
  return values[(seed >>> 12) % values.length];
}
const fragments = ['', '|', ' a ', '@A', '，', '\u2029', '@中', '\n', ' T-0001', ' --task=',
  ' --task\tT-99999 ', '\u00a0', '𠀀', '\0', '\ud800', '@C-0', ' 文 | 猫 ', ';'];
for (let index = 0; index < 1000; index += 1) {
  const command = pick(['new_task', 'event', 'satisfy_task', 'add_agent', 'remove_agent', 'stop', 'help']);
  const count = pick([2, 3, 4, 5, 6, 7, 8]);
  cases.add(`/${command} ${Array.from({length: count}, () => pick(fragments)).join('')}`);
}

const inputs = [...cases];
function units(text) {
  return Array.from({length: text.length}, (_, offset) => text.charCodeAt(offset));
}

function oracle(input) {
  let parsed;
  try {
    parsed = parseCommand(input);
  } catch (error) {
    assert.equal(error.code, 'command', `unexpected oracle exception: ${JSON.stringify(input)}`);
    return {ok: false, error: {code: error.code, message: error.message}};
  }
  const value = {...parsed};
  for (const key of ['raw', 'title', 'goal', 'acceptance', 'spec', 'evidence']) {
    if (Object.hasOwn(value, key)) value[key] = units(value[key]);
  }
  return {ok: true, value};
}

const result = spawnSync(process.env.CARGO || 'cargo', [
  'run', '--quiet', '--offline', '--locked', '--manifest-path', fixture,
  '--target-dir', path.join(root, 'tmp/rust-parse-command-target'), '--example', 'oracle_candidate',
], {cwd: root, input: inputs.map(input => JSON.stringify(units(input))).join('\n') + '\n',
  encoding: 'utf8', timeout: 120_000, maxBuffer: 12 * 1024 * 1024});
if (result.error) throw result.error;
assert.equal(result.status, 0, result.stderr);
const actual = result.stdout.trimEnd().split('\n').map(line => JSON.parse(line));
assert.equal(actual.length, inputs.length);
let accepted = 0;
for (const [index, input] of inputs.entries()) {
  const expected = oracle(input);
  assert.deepEqual(actual[index], expected, `case ${index + 1}: ${JSON.stringify(input)}`);
  accepted += Number(expected.ok);
}
console.log(`Node/Rust parseCommand: ${inputs.length}/${inputs.length} (${accepted} accepted, ${inputs.length - accepted} rejected)`);
