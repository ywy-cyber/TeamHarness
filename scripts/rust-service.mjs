// TeamHarness formal Rust serving launcher (compatibility wrapper; Node is
// already required for the controlled Pi worker). It loads the local model
// credential without printing it, starts the Rust server detached, and records
// a PID/log under var/run.
import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import {fileURLToPath} from 'node:url';
import {spawn, spawnSync} from 'node:child_process';

const root = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const port = 8765;
const runDir = path.join(root, 'var/run');
const pidFile = path.join(runDir, 'teamharness-rust.pid');
const outLog = path.join(runDir, 'teamharness-rust.out.log');
const errLog = path.join(runDir, 'teamharness-rust.err.log');
const exe = name => process.platform === 'win32' ? `${name}.exe` : name;
const target = process.env.TEAMHARNESS_RUST_TARGET || 'release';
const server = path.join(root, 'src/prototypes/r5-sealed-api/target', target, exe('teamharness-r5-sealed-api'));
const host = path.join(root, 'src/prototypes/team-runtime-host/target', target, exe('teamharness-team-runtime-host'));
const worker = path.join(root, 'src/prototypes/sqlite-manual-dispatch/target', target, exe('teamharness-sqlite-manual-dispatch'));
const config = path.join(root, 'configs/teamharness.json');
const rootDb = path.join(root, 'var/data/harness.sqlite');
const web = path.join(root, 'src/interfaces/web/out');

function readPid() {
  try { return Number(fs.readFileSync(pidFile, 'utf8').trim()); } catch { return 0; }
}
function alive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch { return false; }
}
function portInUse() {
  return new Promise(resolve => {
    const socket = net.connect(port, '127.0.0.1');
    socket.once('connect', () => { socket.destroy(); resolve(true); });
    socket.once('error', () => resolve(false));
  });
}
function credentialsInto(env) {
  if (env.DEEPSEEK_API_KEY) return;
  const tokens = env.TEAMHARNESS_TOKENS_FILE ||
    path.resolve(root, '..', 'agent', 'Nyami', 'tokens.json');
  try {
    const document = JSON.parse(fs.readFileSync(tokens, 'utf8'));
    if (typeof document.deepseek_key === 'string' && document.deepseek_key.trim()) {
      env.DEEPSEEK_API_KEY = document.deepseek_key;
    }
  } catch { /* the Rust config validator may still read teamharness.credentials.json */ }
}
const action = process.argv[2] || 'start';
if (action === 'status') {
  const pid = readPid();
  console.log(JSON.stringify({pid, alive: alive(pid), portInUse: await portInUse()}));
  process.exit(0);
}
if (action === 'stop') {
  const pid = readPid();
  if (alive(pid)) {
    if (process.platform === 'win32') spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], {stdio: 'ignore'});
    else process.kill(pid, 'SIGTERM');
  }
  fs.rmSync(pidFile, {force: true});
  console.log(JSON.stringify({stopped: pid, pid}));
  process.exit(0);
}
if (action !== 'start') {
  console.error('usage: node scripts/rust-service.mjs [start|stop|status]');
  process.exit(2);
}
const current = readPid();
if (alive(current)) {
  console.error(JSON.stringify({error: 'already_running', pid: current}));
  process.exit(1);
}
if (await portInUse()) {
  console.error(JSON.stringify({error: 'port_in_use', port}));
  process.exit(1);
}
for (const file of [server, host, worker, config, rootDb, path.join(web, 'index.html')]) {
  if (!fs.existsSync(file)) {
    console.error(JSON.stringify({error: 'missing_path', file}));
    process.exit(1);
  }
}
fs.mkdirSync(runDir, {recursive: true});
// Harness 管理里保存的 Pi 模块根优先，其次环境变量，最后用仓库内 var/pi 默认布局。
const configuredPiRoot = (() => {
  try {
    const document = JSON.parse(fs.readFileSync(config, 'utf8'));
    return typeof document.pi_root === 'string' ? document.pi_root.trim() : '';
  } catch { return ''; }
})();
const env = {...process.env,
  PI_MODULES_ROOT: process.env.PI_MODULES_ROOT || configuredPiRoot ||
    path.join(root, 'var/pi/node_modules/@earendil-works')};
credentialsInto(env);
const args = [
  'serve-operations', '--approve-write-root', rootDb, config, web, String(port),
  host, worker, '--pi-node', process.execPath, '--enable-full-access',
];
const outFd = fs.openSync(outLog, 'a');
const errFd = fs.openSync(errLog, 'a');
const child = spawn(server, args, {cwd: root, env, detached: true, windowsHide: true,
  stdio: ['ignore', outFd, errFd]});
child.once('error', error => {
  console.error(JSON.stringify({error: 'spawn_failed', message: error.message}));
  process.exit(1);
});
fs.writeFileSync(pidFile, `${child.pid}\n`);
child.unref();
fs.closeSync(outFd);
fs.closeSync(errFd);
console.log(JSON.stringify({started: child.pid, port, target, url: `http://127.0.0.1:${port}/`,
  outLog, errLog}));
