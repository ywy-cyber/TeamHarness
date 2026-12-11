import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {ConversationApplication} from '../src/application/conversations.mjs';
import {Store} from '../src/infrastructure/store.mjs';

const [http, host, worker, targetPort = '59186', hold] = process.argv.slice(2);
assert([http, host, worker].every(binary => binary && path.isAbsolute(binary)));
assert.match(targetPort, /^\d+$/);
const root = fs.realpathSync(fileURLToPath(new URL('../', import.meta.url)));
const workspace = fs.mkdtempSync(path.join(root, 'tmp/rust-operations-'));
const project = path.join(workspace, 'TeamHarnessOperations');
const config = path.join(project, 'config.json');
const web = path.join(root, 'src/interfaces/web/out');
const database = path.join(project, 'backend/data/harness.sqlite');
const settings = JSON.parse(fs.readFileSync(path.join(root, 'configs/teamharness.example.json')));
const launcher = path.join(os.homedir(), '.codex/skills/project-launcher/launcher.py');
const args = ['serve-operations', '--approve-write-root', database, config, web, targetPort, host, worker];
const launch = (...args) => {
  const result = spawnSync('python3', [launcher, '--workspace', workspace, ...args, 'TeamHarnessOperations',
    ...(args[0] === 'start' ? ['--no-open'] : [])], {encoding: 'utf8', timeout: 30_000});
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  return result.stdout;
};
const request = async (endpoint, method = 'GET', body) => {
  const response = await fetch(`http://127.0.0.1:${targetPort}${endpoint}`, {
    method, signal: AbortSignal.timeout(3000),
    ...(body ? {headers: {'content-type': 'application/json'}, body: JSON.stringify(body)} : {}),
  });
  assert.equal(response.status, 200, await response.clone().text());
  return response;
};
function rejected(command, reason) {
  const result = spawnSync(http, command, {encoding: 'utf8', timeout: 5000});
  assert.equal(result.error, undefined, String(result.error));
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stderr, reason);
  return result.stderr;
}
fs.mkdirSync(path.dirname(database), {recursive: true});
fs.mkdirSync(path.join(workspace, 'doc_project_startup'));
fs.writeFileSync(config, JSON.stringify(settings), {mode: 0o600});
const makeApp = () => {
  const profile = {...settings.profiles[settings.active], workspace: project};
  const store = new Store(database);
  const app = new ConversationApplication(store, profile, {
    databasePath: database, presets: settings.agent_presets, profiles: settings.profiles, defaultProfile: settings.active,
  });
  return {store, app, close() { app.closeConversations(); store.close(); }};
};
const initial = makeApp();
let saved;
try {
  saved = await initial.app.dispatch('POST', '/api/v2/conversations', {title: '隔离保存会话', agents: ['B']});
  await initial.app.dispatch('POST', '/api/v2/chat', {text: '隔离默认历史', run: false});
  await initial.app.dispatch('POST', `/api/v2/conversations/${saved.id}/chat`, {text: '隔离保存历史', run: false});
} finally { initial.close(); }
const childFile = path.join(`${database}.conversations`, `${saved.id}.sqlite`);
const edit = (file, callback) => {
  const store = new Store(file);
  try { return callback(store); } finally { store.close(); }
};
const identity = file => {
  const metadata = fs.statSync(file, {bigint: true});
  return `${metadata.dev}:${metadata.ino}`;
};
const identities = [database, childFile].map(identity);
const alias = path.join(project, 'root-alias.sqlite');
fs.symlinkSync(database, alias);
rejected(args.map(value => value === database ? alias : value), /canonical/);
rejected(args.filter(value => value !== '--approve-write-root'), /usage/);
const lockPath = path.join(path.dirname(database), `.r5-writer-${identities[0].replace(':', '-')}.lock`);
fs.symlinkSync(database, lockPath);
rejected(args, /canonical|lock/);
fs.unlinkSync(lockPath);
const relocated = path.join(project, 'saved-backup.sqlite');
fs.renameSync(childFile, relocated);
try {
  fs.symlinkSync(relocated, childFile);
  rejected(args, /writer|canonical/);
} finally {
  fs.unlinkSync(childFile);
  fs.renameSync(relocated, childFile);
}
edit(database, store => store.put('fixture:r5-sealed', true));
rejected(args, /sealed/);
edit(database, store => store.database.exec("DELETE FROM records WHERE key='fixture:r5-sealed'"));
for (const status of ['pending', 'claimed', 'needs_check']) {
  edit(childFile, store => store.database.prepare(
    "INSERT INTO team_dispatch(id,generation,agent,context,status) VALUES (777,0,'B','{}',?)").run(status));
  rejected(args, /nonterminal|reconcile/);
  edit(childFile, store => {
    assert.equal(store.database.prepare('SELECT status FROM team_dispatch WHERE id=777').get().status, status);
    store.database.exec("UPDATE team_dispatch SET status='discarded' WHERE id=777");
    if (status !== 'needs_check') store.database.exec("DELETE FROM team_dispatch WHERE id=777");
  });
}
edit(childFile, store => store.put('session:synthetic', {status: 'ended', pendingTools: [{name: 'unknown'}]}));
rejected(args, /reconcile active execution/);
edit(childFile, store => store.database.exec("DELETE FROM records WHERE key='session:synthetic'"));
const orphan = path.join(`${database}.conversations`, 'orphan.sqlite');
fs.copyFileSync(childFile, orphan);
rejected(args, /orphan/);
fs.unlinkSync(orphan);
fs.writeFileSync(path.join(workspace, 'doc_project_startup/projects.json'), JSON.stringify({projects: {
  TeamHarnessOperations: {entries: [http], port: Number(targetPort), command: [http, ...args], timeout: 15},
}}));
let started = false;
try {
  console.log(launch('start').trim());
  started = true;
  const savedRoute = `/api/v2/conversations/${saved.id}`;
  const index = await (await request(`/?session=${saved.id}`)).text();
  assert.equal(index, fs.readFileSync(path.join(web, 'index.html'), 'utf8'));
  const assets = new Set(Array.from(index.matchAll(/<(?:script|link)\b[^>]*\b(?:src|href)="(\/[^"/][^"]*)"/g),
    match => match[1]));
  assert(assets.size > 2);
  for (const asset of assets) {
    const response = await request(asset);
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), fs.readFileSync(path.join(web, asset.split('?')[0])));
  }
  assert.equal((await (await request('/api/v2/state')).json()).messages[0].body, '隔离默认历史');
  assert.equal((await (await request(`${savedRoute}/state`)).json()).messages[0].body, '隔离保存历史');
  const permission = await (await request(`${savedRoute}/permission`, 'PATCH', {mode: 'read-only'})).json();
  assert.equal(permission.mode, 'read-only');
  const catalog = await (await request('/api/v2/conversations')).json();
  assert.deepEqual(catalog.presets.map(preset => preset.id), ['A', 'B', 'C']);
  const created = await (await request('/api/v2/conversations', 'POST', {title: '隔离启动态新会话', agents: ['C']})).json();
  assert.deepEqual((await (await request(`/api/v2/conversations/${created.id}/state`)).json()).participants, ['C']);
  rejected(args.map(value => value === targetPort ? String(Number(targetPort) + 1) : value), /lock|already/);
  console.log(`Operations UI http://127.0.0.1:${targetPort}/?session=${saved.id}`);
  if (hold === '--browser') {
    console.log('Press Enter to stop the isolated launcher.');
    await new Promise(resolve => process.stdin.once('data', resolve));
    process.stdin.pause();
  }
} finally {
  if (started) console.log(launch('stop').trim());
}
assert.deepEqual([database, childFile].map(identity), identities);
const reopened = makeApp();
try {
  assert.equal((await reopened.app.dispatch('GET', `/api/v2/conversations/${saved.id}/permission`)).mode, 'read-only');
  assert((await reopened.app.dispatch('GET', '/api/v2/conversations')).sessions.some(row => row.title === '隔离启动态新会话'));
} finally { reopened.close(); }
console.log('PASS explicit operations approval, fixed port, physical lock, queue refusal, assets and Node reopen');
