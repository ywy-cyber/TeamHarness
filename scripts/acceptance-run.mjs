import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {spawn} from 'node:child_process';
import {createInterface} from 'node:readline';
import {setTimeout as delay} from 'node:timers/promises';
import {acceptance} from '../src/interfaces/cli/acceptance.mjs';
import {initializeDatabase} from '../src/interfaces/cli/init-db.mjs';
import {DEFAULT_PROVIDER_API, isProviderApi} from '../src/infrastructure/config.mjs';
import {acceptanceSampler} from './acceptance-observation.mjs';
import {freezeAcceptanceWeb, loadAcceptanceRelease} from './cutover-runtime.mjs';

const projectRoot = fs.realpathSync(fileURLToPath(new URL('..', import.meta.url)));
const [campaign, testCase, round, ...extra] = process.argv.slice(2);
const port = 8765;
const timeoutOverride = process.env.HARNESS_ACCEPTANCE_TIMEOUT_MS;
const timeoutMs = timeoutOverride === undefined ? undefined : Number(timeoutOverride);
if (extra.length || (process.env.HARNESS_ACCEPTANCE_PORT !== undefined &&
    process.env.HARNESS_ACCEPTANCE_PORT !== String(port))) {
  throw new Error('用法：node scripts/acceptance-run.mjs CAMPAIGN CASE ROUND（实战入口固定为 8765）');
}
if (timeoutMs !== undefined && (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 300_000)) {
  throw new Error('HARNESS_ACCEPTANCE_TIMEOUT_MS 必须是 1–300000 的整数');
}
const origin = `http://127.0.0.1:${port}`;
const responding = await fetch(origin, {method: 'HEAD', redirect: 'manual', signal: AbortSignal.timeout(1500)})
  .catch(error => {
    if (error.cause?.code === 'ECONNREFUSED') return null;
    throw new Error(`无法确认 ${port} 空闲；未创建实战轮次`);
  });
if (responding) throw new Error(`${port} 已被占用；未创建实战轮次`);
const release = loadAcceptanceRelease(process.env.HARNESS_ACCEPTANCE_PACKAGE ??
  (process.env.HARNESS_ACCEPTANCE_BIN_DIR ? path.dirname(path.resolve(process.env.HARNESS_ACCEPTANCE_BIN_DIR)) :
    path.join(projectRoot, 'tmp/cutover-package')));
const node = fs.realpathSync(process.execPath);
const webExport = fs.realpathSync(process.env.HARNESS_ACCEPTANCE_WEB_DIR ?? path.join(projectRoot, 'src/interfaces/web/out'));
fs.accessSync(path.join(webExport, 'index.html'), fs.constants.R_OK);
const config = JSON.parse(fs.readFileSync(path.join(projectRoot, 'configs/teamharness.json'), 'utf8'));
const providers = config.providers ?? {};
const validProvider = provider => provider && typeof provider === 'object' && !Array.isArray(provider);
if (!validProvider(providers) || !Object.values(providers).every(validProvider)) {
  throw new Error('实战供应商配置无效；未创建实战轮次');
}
const providerOverride = process.env.HARNESS_ACCEPTANCE_PROVIDER_API;
if (providerOverride !== undefined) {
  const [provider, api, ...rest] = providerOverride.split('=');
  if (!provider || rest.length || !isProviderApi(api) || !Object.hasOwn(providers, provider)) {
    throw new Error('HARNESS_ACCEPTANCE_PROVIDER_API 须为已有的供应商键=合法协议；未创建实战轮次');
  }
  providers[provider].api = api;
}
const startupProviderProtocols = Object.keys(providers).sort().map(provider => {
  const api = providers[provider].api === undefined ? DEFAULT_PROVIDER_API : providers[provider].api;
  if (!isProviderApi(api)) throw new Error('实战供应商协议无效；未创建实战轮次');
  return {provider, api};
});

const prepared = await acceptance(['prepare', campaign, testCase, round], {projectRoot});
const {workspace} = prepared;
const lane = path.dirname(workspace);
const runtime = path.join(lane, 'runtime');
fs.mkdirSync(runtime, {mode: 0o700});
const web = path.join(runtime, 'web');
const webSha256 = freezeAcceptanceWeb(webExport, web);
const deployment = {release_manifest_sha256: release.manifestSha256, worker_runtime_sha256: release.runtimeSha256,
  web_sha256: webSha256, startup_provider_protocols: startupProviderProtocols};
for (const profile of Object.values(config.profiles)) {
  profile.workspace = workspace;
  if (timeoutMs !== undefined) profile.timeout_ms = timeoutMs;
}
for (const provider of Object.values(providers)) {
  if (typeof provider.workspace === 'string') provider.workspace = workspace;
}
const database = path.join(runtime, 'harness.sqlite');
const settings = path.join(runtime, 'teamharness.json');
fs.writeFileSync(settings, JSON.stringify(config, null, 2), {flag: 'wx', mode: 0o600});
initializeDatabase(database);
fs.writeFileSync(path.join(runtime, 'deployment.json'), `${JSON.stringify(deployment)}\n`, {flag: 'wx', mode: 0o600});

const observations = path.join(runtime, 'observations.ndjson');
const record = (event, fields = {}) => fs.appendFileSync(observations,
  `${JSON.stringify({ts: new Date().toISOString(), event, ...fields})}\n`, {mode: 0o600});
const sample = acceptanceSampler(record);
const serviceLog = fs.openSync(path.join(runtime, 'service.log'), 'wx', 0o600);
const child = spawn(release.bin['r5-sealed-api'], ['serve-operations', '--approve-write-root', database, settings,
  web, String(port), release.bin['team-runtime-host'], release.bin['sqlite-manual-dispatch'], '--pi-node', node], {
  cwd: workspace, stdio: ['ignore', 'pipe', serviceLog],
  env: {...process.env, TEAMHARNESS_ACCEPTANCE: '1', TEAMHARNESS_FROZEN_RUNTIME: release.runtime, NODE_OPTIONS: '', NODE_PATH: ''},
});
let ready = false;
let stopRequested = false;
let stopTask;
const abort = new AbortController();
const ended = new Promise(resolve => {
  child.once('error', error => resolve({error: error.code ?? 'spawn_failed'}));
  child.once('close', (code, signal) => resolve({code, signal}));
});
fs.closeSync(serviceLog);
const output = createInterface({input: child.stdout});
output.on('line', line => {
  if (ready) return;
  try { ready = JSON.parse(line)?.address === `127.0.0.1:${port}`; } catch { return; }
  if (!ready) return;
  record('ready', {origin, workspace, ...deployment});
  process.stdout.write(`${JSON.stringify({...prepared, origin, observations, supervisor_pid: process.pid})}\n`);
});
const startupTimeout = setTimeout(() => {
  if (!ready && !stopRequested) {
    record('startup_timeout');
    child.kill('SIGTERM');
  }
}, 15_000);

async function get(endpoint, signal = abort.signal) {
  const response = await fetch(origin + endpoint, {redirect: 'error',
    signal: AbortSignal.any([signal, AbortSignal.timeout(4000)])});
  if (!response.ok) throw Object.assign(new Error('HTTP 服务采样失败'), {code: `http_${response.status}`});
  return response.json();
}

const binding = path.join(lane, 'session.json');
const observe = get => acceptance(['status', campaign, testCase, round], {projectRoot, get, observation: true});
const watch = async () => {
  while (!abort.signal.aborted) {
    if (ready) {
      try {
        const bound = fs.existsSync(binding);
        if (bound) {
          await sample(await observe(get), get);
        } else {
          record('awaiting_bind');
          while (!fs.existsSync(binding)) {
            await delay(500, undefined, {signal: abort.signal});
          }
          continue;
        }
      } catch (error) {
        if (!abort.signal.aborted) record('monitor_error', {code: error.code ?? error.name});
      }
    }
    await delay(ready ? 120_000 : 250, undefined, {signal: abort.signal});
  }
};
const monitoring = watch().catch(error => {
  if (!abort.signal.aborted) {
    record('monitor_stopped', {code: error.code ?? error.name});
    child.kill('SIGTERM');
  }
});
const stop = () => {
  if (stopRequested) return;
  stopRequested = true;
  abort.abort();
  stopTask = monitoring.then(async () => {
    if (!ready || !fs.existsSync(binding)) return;
    const signal = AbortSignal.timeout(5000);
    const finalGet = endpoint => get(endpoint, signal);
    const observation = await observe(finalGet);
    let captured;
    do {
      captured = await sample(observation, finalGet, {final: true});
    } while (captured.trace_pending && !signal.aborted);
    const agentError = captured.agents.find(agent => agent.error)?.error;
    if (captured.trace_error || captured.trace_pending || captured.state_error || agentError) {
      record('final_sample_incomplete', {trace_cursor: captured.trace_cursor,
        code: captured.trace_error ?? captured.state_error ?? agentError ?? 'trace_pending'});
    }
  }).catch(error => {
    record('final_sample_incomplete', {code: error.code ?? error.name});
  }).finally(() => child.kill('SIGTERM'));
};
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
const exit = await ended;
clearTimeout(startupTimeout);
abort.abort();
await monitoring;
await stopTask;
record('stopped', {...exit, requested: stopRequested});
if (!stopRequested) process.exitCode = 1;
