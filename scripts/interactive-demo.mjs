#!/usr/bin/env node
import {spawn, spawnSync} from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {ConversationApplication} from '../src/application/conversations.mjs';
import {Store} from '../src/infrastructure/store.mjs';

const project = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const usage = 'usage: node scripts/interactive-demo.mjs prepare PORT | node scripts/interactive-demo.mjs serve';
const shim = `import ${JSON.stringify(pathToFileURL(fileURLToPath(import.meta.url)).href)};\n`;

function log(message) {
  process.stderr.write(`[interactive-demo] ${message}\n`);
}

const facilityName = 'TeamHarnessInteractive';

function cargoBuild(targetDir) {
  const cargo = process.env.CARGO || path.join(process.env.HOME, '.cargo/bin/cargo');
  for (const crate of ['r5-sealed-api', 'team-runtime-host', 'sqlite-manual-dispatch']) {
    const result = spawnSync(cargo, ['build', '--offline', '--locked', '--manifest-path',
      path.join(project, `src/prototypes/${crate}/Cargo.toml`), '--target-dir', targetDir],
    {stdio: ['ignore', 'inherit', 'inherit'], timeout: 300_000});
    if (result.error) throw result.error;
    if (result.status !== 0) throw new Error(`cargo build failed for ${crate}`);
  }
}

async function seed(root) {
  const workspace = path.join(root, 'workspace');
  fs.mkdirSync(workspace, {recursive: true});
  fs.writeFileSync(path.join(workspace, 'README.md'),
    '# 演示工作区\n\n这是 Rust 后端演示会话的工作区根目录。\n\n## 事实\n\n- 后端进程：teamharness-r5-sealed-api serve-operations\n- 模型：deepseek-flash（百智云网关）\n- 数据：本目录下的隔离 SQLite，与正式 8765 无关\n');
  fs.writeFileSync(path.join(workspace, 'notes.md'),
    '# 备忘\n\n- 第 1 条：演示会话只用于验证 Rust serving 路径。\n- 第 2 条：正式服务仍由 Node 提供。\n');
  fs.writeFileSync(path.join(workspace, 'SCOPE.md'),
    '# 本会话范围\n\n- 只验证 Rust serving 路径与会话级提示词注入。\n- 不写正式库、不碰 8765。\n');

  const base = JSON.parse(fs.readFileSync(path.join(project, 'configs/teamharness.json'), 'utf8'));
  const source = base.profiles['baizhi-deepseek-flash'];
  const profile = {...source, workspace, tools: [...new Set([...source.tools, 'read', 'write', 'edit', 'exec', 'update_workspace_prompt', 'self_review'])]};
  const config = {
    active: 'baizhi',
    agent_presets: {A: 'baizhi', B: 'baizhi'},
    harness_system_prompt: {
      prompt: '你是本机 TeamHarness 的工程协作 Agent。约定：任务由用户原语授权；对等协作、不抢功不推责；只用授予的工具；说不准就说不准。',
      version: 1,
      source: 'interactive-demo',
    },
    profiles: {baizhi: profile},
  };
  const configFile = path.join(root, 'config.json');
  fs.writeFileSync(configFile, `${JSON.stringify(config, null, 2)}\n`);

  const database = path.join(root, 'harness.sqlite');
  const store = new Store(database);
  const app = new ConversationApplication(store, profile, {
    databasePath: database,
    presets: config.agent_presets,
    profiles: config.profiles,
    defaultProfile: 'baizhi',
    participants: ['A', 'B'],
  });
  let created;
  try {
    created = await app.dispatch('POST', '/api/v2/conversations', {title: 'Rust 演示', agents: ['A', 'B']});
  } finally {
    app.closeConversations();
    store.close();
  }
  const {DatabaseSync} = await import('node:sqlite');
  const connection = new DatabaseSync(database);
  try {
    connection.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get();
  } finally {
    connection.close();
  }
  for (const suffix of ['-wal', '-shm']) fs.rmSync(database + suffix, {force: true});
  return {workspace, configFile, database, created};
}

async function prepare(port) {
  const root = process.cwd();
  if (!/^tmp\/interactive-demo\/[A-Za-z0-9]+$/.test(path.relative(project, root))) {
    throw new Error(`Run prepare from tmp/interactive-demo/<name>, not ${root}`);
  }
  for (const name of fs.readdirSync(root)) {
    if (name !== 'build') fs.rmSync(path.join(root, name), {recursive: true, force: true});
  }
  fs.writeFileSync(path.join(root, 'run.mjs'), shim);
  log('building rust binaries');
  cargoBuild(path.join(root, 'build'));
  log('seeding isolated database and config');
  const seeded = await seed(root);
  const binary = name => path.join(root, 'build/debug', `teamharness-${name}`);
  const manifest = {projects: {[facilityName]: {
    entries: ['build/debug/teamharness-r5-sealed-api'],
    port,
    page: '/',
    timeout: 25,
    prepare: [process.execPath, 'run.mjs', 'clean'],
    command: [binary('r5-sealed-api'), 'serve-operations', '--approve-write-root',
      path.join(root, 'harness.sqlite'), path.join(root, 'config.json'),
      path.join(project, 'src/interfaces/web/out'), String(port),
      binary('team-runtime-host'), binary('sqlite-manual-dispatch'), '--pi-node', process.execPath],
  }}};
  const startup = path.join(path.dirname(root), 'doc_project_startup');
  fs.mkdirSync(startup, {recursive: true});
  fs.writeFileSync(path.join(startup, 'projects.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  log(`database ${seeded.database}`);
  log(`conversation ${seeded.created?.id ?? 'default'}`);
  log(`workspace ${seeded.workspace}`);
  process.stdout.write(`${JSON.stringify({port, ...seeded, project: root, workspace: path.dirname(root)}, null, 2)}\n`);
}

function clean() {
  const root = process.cwd();
  const database = path.join(root, 'harness.sqlite');
  spawnSync(process.execPath, ['--input-type=module', '--eval', `
    import {DatabaseSync} from 'node:sqlite';
    import fs from 'node:fs';
    import path from 'node:path';
    const walk = directory => fs.readdirSync(directory, {withFileTypes: true}).flatMap(entry => {
      const file = path.join(directory, entry.name);
      return entry.isDirectory() ? walk(file) : file.endsWith('.sqlite') ? [file] : [];
    });
    for (const file of walk(process.argv[1])) {
      const connection = new DatabaseSync(file);
      try { connection.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get(); } finally { connection.close(); }
      for (const suffix of ['-wal', '-shm']) fs.rmSync(file + suffix, {force: true});
    }
  `, '--', root], {stdio: ['ignore', 'ignore', 'inherit']});
  log(`checkpointed ${database}`);
}

const [mode, argument, ...extra] = process.argv.slice(2);
if (mode === 'prepare' && argument && extra.length === 0) await prepare(Number(argument));
else if (mode === 'clean' && argument === undefined) clean();
else {
  process.stderr.write(`${usage}\n`);
  process.exit(2);
}
