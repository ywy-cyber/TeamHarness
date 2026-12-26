import {randomUUID} from 'node:crypto';

const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
const identifier = /^[a-zA-Z0-9_.-]{1,64}$/;

export function modelFailure(code, duringProvider, toolName) {
  switch (code) {
    case 'malformed_tool_arguments':
      return {code, tool_name: toolName};
    case 'truncated_tool_call':
    case 'output_limit':
      return {code: 'output_limit', tool_name: toolName};
    case 'missing_key':
      return {code: 'missing_credential'};
    case 'turn_limit':
    case 'context_limit':
    case 'control_stop':
    case 'memory_wait_timeout':
    case 'network_denied':
    case 'provider_timeout':
    case 'provider_transport_error':
    case 'provider_in_band_error':
      return {code};
    case 'response':
      return {code: duringProvider ? 'provider_protocol_error' : 'runtime_error'};
    default:
      return {code: duringProvider ? 'provider_error' : 'runtime_error'};
  }
}

export function toolFailure(event) {
  const details = event.result?.details;
  const code = details?.code ?? details?.error?.code;
  if (details?.unknown) return 'unknown_outcome';
  if (code === 'arguments' || event.invalidArguments) return 'invalid_tool_arguments';
  return ['tool_timeout', 'memory_limit', 'bash_memory_limit', 'disk_pressure', 'exec_failed', 'edit_mismatch'].includes(code) ? code : 'tool_error';
}

function terminal(status, pending, failure) {
  if (status === 'ended') return {kind: 'run_finished'};
  if (['unknown', 'interrupted', 'paused', 'cancelled'].includes(status)) {
    return {kind: 'run_cancelled', code: status === 'unknown' || pending ? 'unknown_outcome' :
      status === 'paused' ? 'paused' : 'user_cancelled'};
  }
  if (status === 'error') return {kind: 'run_failed', ...(failure || {code: 'runtime_error'})};
}

function legacyFailure(session) {
  const error = session.error || '';
  const prefix = error.match(/^([A-Za-z0-9_]+):/)?.[1];
  if (prefix === 'tool_error' || prefix === 'not_found') return {code: 'tool_error'};
  if (prefix === 'response' && error.startsWith('response: 工具参数不是JSON')) {
    return {code: 'malformed_tool_arguments'};
  }
  const toolName = ['malformed_tool_arguments', 'truncated_tool_call'].includes(prefix) ?
    error.match(/^[^:]+: ([a-zA-Z0-9_.-]+) /)?.[1] : undefined;
  return modelFailure(prefix,
    /^http_\d+$/.test(prefix) || ['Error', 'response', 'unknown_tool', 'TypeError', 'TimeoutError'].includes(prefix),
    (session.settings?.tools || []).includes(toolName) ? toolName : undefined);
}

function runEvent(runId, actor, kind, at = Date.now()) {
  return {run_id: runId, step_id: runId, parent_step_id: null,
    agent_id: identifier.test(actor ?? '') ? actor : null, kind, at};
}

function terminalEvent(run, session, failure, at = Date.now()) {
  const end = terminal(session.status, session.pendingTools?.length, failure);
  if (end) return {...run, ...end, at};
}

function historicalEvents(session) {
  if (!uuid.test(session.id)) return [];
  const history = (session.events || []).filter(event => Number.isSafeInteger(event.at) && event.at >= 0);
  const started = history[0]?.at ?? session.created_at;
  if (!Number.isSafeInteger(started) || started < 0 || (!history.length && session.status === 'idle')) return [];
  const run = runEvent(session.id, session.actor, 'run_started', started);
  const steps = new Map();
  const events = [run];
  for (const event of history) {
    if (!['tool_execution_start', 'tool_execution_end'].includes(event.type)) continue;
    const toolName = (session.settings?.tools || []).includes(event.tool) ? event.tool : undefined;
    if (event.type === 'tool_execution_start') {
      const step = toolEvent(run, randomUUID(), 'tool_started', toolName, event.at);
      steps.set(event.call, step);
      events.push(step);
    } else {
      const step = steps.get(event.call);
      if (step) {
        steps.delete(event.call);
        events.push({...step, kind: 'tool_finished', at: event.at});
      }
    }
  }
  const end = terminalEvent(run, session, legacyFailure(session), history.at(-1)?.at ?? started);
  if (end) events.push(end);
  return events;
}

function toolEvent(run, stepId, kind, name, at = Date.now(), code) {
  return {...run, step_id: stepId, parent_step_id: run.step_id, kind, at,
    ...(identifier.test(name ?? '') ? {tool_name: name} : {}), ...(code ? {code} : {})};
}

export class Trace {
  constructor(store) {
    this.store = store;
  }
  initialize() {
    if (this.ready) return;
    const database = this.store.database;
    this.store.transaction(() => {
      database.exec('CREATE TABLE IF NOT EXISTS runtime_trace (seq INTEGER PRIMARY KEY AUTOINCREMENT, event TEXT NOT NULL)');
      if (this.store.get('runtime-trace:version')) return;
      const sessions = this.store.list('session:');
      const events = sessions.flatMap(historicalEvents).sort((left, right) => left.at - right.at);
      for (const event of events) this.append(event);
      this.store.put('runtime-trace:version', 1);
    });
    this.ready = true;
  }
  append(event) {
    const {agent_id, run_id, step_id, parent_step_id, kind, at, code, tool_name} = event;
    this.store.database.prepare('INSERT INTO runtime_trace(event) VALUES (?)')
      .run(JSON.stringify({agent_id, run_id, step_id, parent_step_id, kind, at, code,
        tool_name: identifier.test(tool_name ?? '') ? tool_name : undefined}));
  }
}
