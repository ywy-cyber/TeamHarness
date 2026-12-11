#!/usr/bin/env node
// R6 观察期采样器：每分钟记录一次 8765 的健康指标，写 NDJSON。
// 用法：node scripts/r6-observe.mjs --out tmp/r6-release/observation.ndjson --minutes 90 [--interval 60]
import fs from 'node:fs';
import path from 'node:path';
import {execFileSync} from 'node:child_process';

const args = process.argv.slice(2);
const opt = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
};

const out = opt('out', 'tmp/r6-release/observation.ndjson');
const minutes = Number(opt('minutes', '90'));
const intervalMs = Number(opt('interval', '60')) * 1000;
const port = Number(opt('port', '8765'));
const root = path.dirname(path.dirname(new URL(import.meta.url).pathname));
const log = path.join(root, 'doc_project_startup/runtime/TeamHarness/service.log');

function sh(command, argv) {
  try {
    return execFileSync(command, argv, {encoding: 'utf8', timeout: 8000, stdio: ['ignore', 'pipe', 'pipe']});
  } catch (error) {
    return `__error__ ${error.status ?? 'spawn'} ${String(error.stdout ?? '')}`;
  }
}

async function httpJson(url) {
  const started = Date.now();
  try {
    const response = await fetch(url, {signal: AbortSignal.timeout(5000)});
    const text = await response.text();
    let body = null;
    try { body = JSON.parse(text); } catch {}
    return {status: response.status, ms: Date.now() - started, body};
  } catch (error) {
    return {status: 0, ms: Date.now() - started, error: error.message};
  }
}

function listener() {
  const text = sh('/usr/sbin/lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN']);
  const rows = text.trim().split('\n').slice(1).map((line) => line.split(/\s+/));
  return rows.filter((row) => row.length > 1).map((row) => ({command: row[0], pid: row[1]}));
}

function logErrors() {
  try {
    const text = fs.readFileSync(log, 'utf8');
    return text.split('\n').filter((line) => /sealed_store|sidecar path mismatch|operator-approved|panic|runtime_busy/.test(line)).length;
  } catch {
    return -1;
  }
}

const deadline = Date.now() + minutes * 60 * 1000;
const stream = fs.createWriteStream(out, {flags: 'a'});
let samples = 0;
let failures = 0;

while (Date.now() < deadline) {
  const startedAt = new Date().toISOString();
  const listeners = listener();
  const home = await httpJson(`http://127.0.0.1:${port}/`);
  const state = await httpJson(`http://127.0.0.1:${port}/api/v2/state`);
  const conversation = await httpJson(`http://127.0.0.1:${port}/api/v2/conversations`);
  const record = {
    ts: startedAt,
    listener: listeners,
    root: {status: home.status, ms: home.ms},
    state: state.body ? {
      can_run: state.body.can_run,
      running: (state.body.running ?? []).length,
      queued: (state.body.queued ?? []).length,
      needs_check: (state.body.dispatch_needs_check ?? []).length,
      agents: (state.body.agents ?? []).map((agent) => [agent.agent, agent.state]),
    } : {error: state.error ?? `http ${state.status}`},
    sessions: (conversation.body?.sessions ?? []).length,
    log_errors: logErrors(),
  };
  const healthy = record.listener.length === 1
    && record.root.status === 200
    && record.state.running === 0
    && record.state.queued === 0
    && record.state.needs_check === 0
    && record.log_errors === 0;
  record.healthy = healthy;
  if (!healthy) failures += 1;
  samples += 1;
  stream.write(`${JSON.stringify(record)}\n`);
  const wait = Math.max(0, Math.min(intervalMs, deadline - Date.now()));
  if (wait) await new Promise((resolve) => setTimeout(resolve, wait));
}

stream.end();
process.stdout.write(JSON.stringify({samples, failures, out}, null, 2) + '\n');
