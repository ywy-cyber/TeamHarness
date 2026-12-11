import assert from 'node:assert/strict';
import {spawn, spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {once} from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {createInterface} from 'node:readline';
import {fileURLToPath, pathToFileURL} from 'node:url';

const script = fileURLToPath(import.meta.url);
const projectName = 'TeamHarnessCandidate';
const launchFile = 'candidate-launcher.mjs';
const runtimePath = 'candidate.r5-runtime';
const databasePath = `${runtimePath}/root.manual-dispatch-fixture.sqlite`;
const webPath = `${runtimePath}/web/out`;
const snapshotPath = 'snapshot';
const piScope = 'node_modules/@earendil-works';
const guardFile = 'snapshot-import-guard.mjs';
const nodeShim = 'snapshot-node';
const crates = ['r5-sealed-api', 'team-runtime-host', 'sqlite-manual-dispatch'];
const binary = crate => `build/debug/teamharness-${crate}`;
const digest = file => createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const readJson = file => JSON.parse(fs.readFileSync(file, 'utf8'));
const writeJson = (file, body) => fs.writeFileSync(file, `${JSON.stringify(body, null, 2)}\n`);

function validPort(port) {
  assert(Number.isSafeInteger(port) && port >= 49152 && port <= 65535, 'Use an explicit port from 49152 to 65535');
  return port;
}

function tree(root, relative, skip = () => false) {
  const file = path.join(root, relative);
  const info = fs.lstatSync(file);
  if (info.isFile()) return [[relative, digest(file)]];
  assert(info.isDirectory(), `Expected regular artifact: ${file}`);
  return fs.readdirSync(file).sort().filter(name => !skip(name))
    .flatMap(name => tree(root, path.join(relative, name), skip));
}

function artifacts(project) {
  return Object.fromEntries([launchFile, nodeShim, ...crates.map(binary), webPath, snapshotPath]
    .flatMap(relative => {
      const file = path.join(project, relative);
      assert.equal(fs.realpathSync(file), file, `Expected an artifact owned by this bundle: ${relative}`);
      return tree(project, relative);
    }));
}

function copyTree(source, target, skip = () => false) {
  const info = fs.lstatSync(source);
  if (info.isFile()) { fs.copyFileSync(source, target, fs.constants.COPYFILE_EXCL); return; }
  assert(info.isDirectory(), `Snapshot does not accept links or special files: ${source}`);
  fs.mkdirSync(target);
  for (const name of fs.readdirSync(source).sort()) {
    if (!skip(name)) copyTree(path.join(source, name), path.join(target, name), skip);
  }
}

const importGuard = `import {registerHooks} from 'node:module';
import {realpathSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
const snapshot = fileURLToPath(new URL('.', import.meta.url));
registerHooks({load(url, context, next) {
  if (url.startsWith('node:')) return next(url, context);
  if (!url.startsWith('file:')) throw new Error('candidate import outside snapshot');
  const file = fileURLToPath(url);
  if (!file.startsWith(snapshot) || realpathSync(file) !== file || context.format === 'addon') {
    throw new Error('candidate import outside snapshot');
  }
  return next(url, context);
}});
`;

const quoteShell = value => `'${value.replaceAll("'", "'\\''")}'`;

function nodeLauncher(project, node) {
  const inside = file => quoteShell(path.join(project, snapshotPath, file));
  return `#!/bin/sh
unset NODE_OPTIONS NODE_PATH
export PI_MODULES_ROOT=${inside(piScope)}
exec ${quoteShell(node)} --import ${inside(guardFile)} "$@"
`;
}

function checkOrigins(project) {
  for (const crate of crates.slice(0, 2)) {
    const bytes = fs.readFileSync(path.join(project, binary(crate)));
    const cratePath = path.join(project, snapshotPath, 'src/prototypes', crate);
    assert(bytes.includes(`${cratePath}/`), `Binary ${crate} does not embed this snapshot's source path`);
  }
}

function checkPi(project) {
  const snapshot = path.join(project, snapshotPath);
  const result = spawnSync(path.join(project, nodeShim), ['--input-type=module', '--eval', `
    import {pathToFileURL} from 'node:url';
    const outside = await import(pathToFileURL(process.argv[1])).catch(error => error.message);
    if (outside !== 'candidate import outside snapshot') process.exit(4);
    const {pi} = await import('./src/infrastructure/pi.mjs');
    const {Agent, Stream} = await pi();
    if (typeof Agent !== 'function' || typeof Stream !== 'function') process.exit(3);
    await import('./src/prototypes/team-runtime-host/chat-tools.mjs');
    await import('./src/prototypes/team-runtime-host/provider-settings.mjs');
  `, '--', path.join(project, launchFile)],
  {cwd: snapshot, env: {PATH: '/usr/bin:/bin'}, encoding: 'utf8', timeout: 10_000});
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
}

function fixtureIdentity(project) {
  const database = path.join(project, databasePath);
  const stat = fs.lstatSync(database, {bigint: true});
  assert(stat.isFile() && stat.nlink === 1n && database === fs.realpathSync(database), 'Expected a private fixture database');
  return `${stat.dev}:${stat.ino}`;
}

async function checkpointFixture(project, identity) {
  assert.equal(fixtureIdentity(project), identity);
  const {DatabaseSync} = await import('node:sqlite');
  const database = path.join(project, databasePath);
  const connection = new DatabaseSync(database);
  try {
    const checkpoint = connection.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get();
    assert.equal(checkpoint.busy, 0, 'Fixture checkpoint is busy');
  } finally { connection.close(); }
  for (const suffix of ['-wal', '-shm']) {
    assert(!fs.existsSync(database + suffix), `Fixture checkpoint left ${suffix}`);
  }
}

function launcherManifest(port) {
  return {projects: {[projectName]: {entries: [launchFile], port, page: '/__candidate_health', timeout: 20,
    command: [fs.realpathSync(process.execPath), launchFile, 'serve']}}};
}

function preflight(workspace) {
  assert.equal(workspace, fs.realpathSync(workspace));
  assert.equal(path.basename(path.dirname(workspace)), 'tmp');
  assert.match(path.basename(workspace), /^rust-candidate-[A-Za-z0-9]+$/);
  const project = path.join(workspace, projectName);
  assert.equal(project, fs.realpathSync(project));
  const bundle = readJson(path.join(project, 'bundle.json'));
  assert.equal(bundle.schema, 2, 'Repack legacy bundles without a complete dependency snapshot');
  const node = fs.realpathSync(process.execPath);
  assert.deepEqual(bundle.node, {path: node, sha256: digest(node)});
  const manifest = launcherManifest(validPort(bundle.port));
  assert.deepEqual(readJson(path.join(workspace, 'doc_project_startup/projects.json')), manifest);
  assert.equal(bundle.fixtureIdentity, fixtureIdentity(project));
  assert.deepEqual(bundle.artifacts, artifacts(project));
  assert.equal(fs.readFileSync(path.join(project, nodeShim), 'utf8'), nodeLauncher(project, node));
  checkOrigins(project);
  checkPi(project);
  return {workspace, project, port: bundle.port, manifest, identity: bundle.fixtureIdentity,
    database: path.join(project, databasePath), build: path.join(project, 'build/debug'),
    piNode: path.join(project, nodeShim)};
}

async function pack(port) {
  validPort(port);
  const root = fs.realpathSync(path.join(path.dirname(script), '..'));
  const web = path.join(root, 'src/interfaces/web/out');
  const originalWeb = tree(web, '.');
  assert(originalWeb.some(([file]) => file === 'index.html'), 'Build the Web export before packing');
  const workspace = fs.mkdtempSync(path.join(root, 'tmp/rust-candidate-'));
  const project = path.join(workspace, projectName);
  fs.mkdirSync(path.join(project, runtimePath, 'web'), {recursive: true});
  fs.mkdirSync(path.join(workspace, 'doc_project_startup'));
  fs.cpSync(web, path.join(project, webPath), {recursive: true});
  assert.deepEqual(tree(path.join(project, webPath), '.'), originalWeb);
  fs.copyFileSync(script, path.join(project, launchFile));
  const snapshot = path.join(project, snapshotPath);
  fs.mkdirSync(path.join(snapshot, 'src'), {recursive: true});
  const skip = name => /^(?:\.git|\.env(?:\..*)?|target|node_modules|credentials|tmp)$/.test(name);
  const inputs = ['application', 'domain', 'infrastructure', 'prototypes', 'interfaces'].map(name =>
    [root, `src/${name}`, item => skip(item) || (name === 'interfaces' && item === 'web')]);
  inputs.push([root, 'tests/accept.mjs', skip]);
  fs.mkdirSync(path.join(snapshot, 'tests'));
  for (const [directory, relative, exclude] of inputs) {
    copyTree(path.join(directory, relative), path.join(snapshot, relative), exclude);
  }
  for (const [directory, relative, exclude] of inputs) {
    assert.deepEqual(tree(directory, relative, exclude), tree(snapshot, relative),
      `Source changed while copying ${relative}; retry with a frozen source`);
  }
  const installedPi = fs.realpathSync(process.env.PI_MODULES_ROOT || path.join(os.homedir(),
    '.npm-global/lib/node_modules/@earendil-works/pi-coding-agent/node_modules/@earendil-works'));
  assert.equal(path.basename(installedPi), '@earendil-works');
  copyTree(path.dirname(installedPi), path.join(snapshot, 'node_modules'), name => name === '.bin');
  fs.writeFileSync(path.join(snapshot, guardFile), importGuard);
  const node = fs.realpathSync(process.execPath);
  fs.writeFileSync(path.join(project, nodeShim), nodeLauncher(project, node), {mode: 0o700});
  const snapshotBefore = tree(project, snapshotPath);
  const cargo = process.env.CARGO || path.join(os.homedir(), '.cargo/bin/cargo');
  for (const crate of crates) {
    const result = spawnSync(cargo, ['build', '--offline', '--locked', '--manifest-path',
      `src/prototypes/${crate}/Cargo.toml`, '--target-dir', path.join(project, 'build')],
    {cwd: snapshot, stdio: ['ignore', 'inherit', 'inherit'], timeout: 120_000});
    assert.ifError(result.error);
    assert.equal(result.status, 0, `Cargo failed for ${crate}`);
  }
  assert.deepEqual(tree(project, snapshotPath), snapshotBefore, 'Snapshot changed during build');
  const source = relative => import(pathToFileURL(path.join(snapshot, 'src/infrastructure', relative)));
  const [{Store}, {Ledger}, {Trace}, {SqliteDispatch}] = await Promise.all([
    source('store.mjs'), source('ledger.mjs'), source('trace.mjs'), source('sqlite-dispatch.mjs'),
  ]);
  const store = new Store(path.join(project, databasePath));
  try {
    store.put('fixture:r5-runtime-writer', true);
    store.put('fixture:rust-r4-recovery-team', 'fixture');
    new Ledger(store, {teamId: 'fixture', participants: ['A']});
    new Trace(store).initialize();
    new SqliteDispatch(store);
  } finally { store.close(); }
  writeJson(path.join(project, 'bundle.json'), {schema: 2, port, node: {path: node, sha256: digest(node)},
    fixtureIdentity: fixtureIdentity(project), artifacts: artifacts(project)});
  writeJson(path.join(workspace, 'doc_project_startup/projects.json'), launcherManifest(port));
  return preflight(workspace);
}

async function serve() {
  const {project, port, database, identity} = preflight(path.dirname(path.dirname(script)));
  assert.equal(path.join(project, launchFile), script);
  const child = spawn(path.join(project, binary(crates[0])), ['serve-runtime', database,
    ...crates.slice(1).map(crate => path.join(project, binary(crate))), '--pi-node', path.join(project, nodeShim)], {
    cwd: project, detached: true, stdio: ['pipe', 'pipe', 'inherit'],
    env: {PATH: '/usr/bin:/bin', TEAMHARNESS_FIXTURE_EXIT_ON_STDIN_EOF: '1'},
  });
  child.stdin.on('error', () => {});
  const closed = once(child, 'close');
  const lines = createInterface({input: child.stdout});
  let server;
  let shutdown;
  function killGroup(signal) {
    if (!child.pid) return false;
    try { return process.kill(-child.pid, signal); }
    catch (error) { if (error.code !== 'ESRCH') throw error; return false; }
  }
  function stop() {
    if (shutdown) return;
    server?.close();
    server?.closeAllConnections();
    child.stdin.end();
    shutdown = setTimeout(() => killGroup('SIGKILL'), 4000);
  }
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
  const startup = setTimeout(stop, 6000);
  try {
    const ready = await Promise.race([once(lines, 'line'), closed.then(() => [])]);
    assert(ready.length, 'Rust exited before reporting readiness');
    const {address} = JSON.parse(ready[0]);
    assert.match(address, /^127\.0\.0\.1:[1-9]\d*$/);
    assert.notEqual(address, '127.0.0.1:8765');
    clearTimeout(startup);
    if (!shutdown) {
      const ownHost = `127.0.0.1:${port}`;
      server = http.createServer(async (request, response) => {
        if (request.headers.host !== ownHost || (request.headers.origin && request.headers.origin !== `http://${ownHost}`) ||
          !request.url?.startsWith('/') || request.url.startsWith('//')) {
          response.writeHead(400).end();
          return;
        }
        if (request.method !== 'GET') {
          response.writeHead(405, {allow: 'GET'}).end();
          return;
        }
        const upstream = `http://${address}`;
        const get = endpoint => fetch(upstream + endpoint, {redirect: 'manual', signal: AbortSignal.timeout(2500)});
        try {
          if (request.url === '/__candidate_health') {
            const [page, state] = await Promise.all([get('/'), get('/api/v2/conversations/default/state')]);
            assert.equal(page.status, 200);
            assert.equal(digestBuffer(Buffer.from(await page.arrayBuffer())), digest(path.join(project, webPath, 'index.html')));
            assert.equal(state.status, 200);
            const data = await state.json();
            assert.deepEqual(data.participants, ['A']);
            assert.deepEqual(data.running, []);
            assert.deepEqual(data.queued, []);
            response.writeHead(200, {'content-type': 'application/json', 'cache-control': 'no-store'})
              .end(JSON.stringify({status: 'ready', pid: process.pid, candidatePid: child.pid, candidateAddress: address}));
            return;
          }
          const reply = await get(request.url);
          const headers = Object.fromEntries(reply.headers);
          delete headers.connection;
          delete headers['transfer-encoding'];
          response.writeHead(reply.status, headers).end(Buffer.from(await reply.arrayBuffer()));
        } catch {
          response.writeHead(502).end();
        }
      });
      server.listen(port, '127.0.0.1');
      await once(server, 'listening');
    }
    const status = await closed;
    assert(shutdown, 'Rust candidate exited unexpectedly');
    assert.deepEqual(status, [0, null]);
    assert(!killGroup(0), 'Cannot checkpoint with live descendants');
    await checkpointFixture(project, identity);
  } finally {
    clearTimeout(startup);
    stop();
    try {
      await closed;
      if (killGroup(0)) {
        killGroup('SIGKILL');
        throw new Error('Rust candidate exited with live descendants');
      }
    } finally { clearTimeout(shutdown); lines.close(); }
  }
}

const digestBuffer = bytes => createHash('sha256').update(bytes).digest('hex');
const [mode, argument, ...extra] = process.argv.slice(2);
assert.equal(extra.length, 0);
if (mode === 'pack' && argument) console.log(JSON.stringify(await pack(Number(argument)), null, 2));
else if (mode === 'preflight' && argument && path.isAbsolute(argument)) console.log(JSON.stringify(preflight(argument), null, 2));
else if (mode === 'serve' && argument === undefined) await serve();
else throw new Error('Use pack PORT or preflight ABSOLUTE_WORKSPACE');
