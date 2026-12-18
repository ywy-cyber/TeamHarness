const expectedStops = new Set(['user_cancelled', 'control_stop', 'paused']);
const runEvents = new Set(['run_started', 'run_finished', 'run_failed', 'run_cancelled']);
const safeToolName = name => typeof name === 'string' && /^[a-zA-Z0-9_.-]{1,64}$/.test(name);
const slowToolMs = 60_000;

async function readTrace(get, route, after) {
  const events = [];
  let cursor = after;
  for (let page = 0; page < 4; page++) {
    try {
      const {events: batch, next_cursor: next} = await get(`${route}/trace?after=${cursor}&limit=200`);
      let previous = cursor;
      if (!Array.isArray(batch) || !batch.every(({seq}) => {
        if (!Number.isSafeInteger(seq) || seq <= previous) return false;
        previous = seq;
        return true;
      }) || next !== previous) return {events, cursor, error: 'invalid_trace_cursor'};
      events.push(...batch);
      cursor = next;
      if (batch.length < 200) return {events, cursor};
    } catch (error) {
      return {events, cursor, error: error.code ?? error.name};
    }
  }
  return {events, cursor, pending: true};
}

export async function inspectAcceptance({session, state, chat, participants = state?.participants ?? [],
  state_error, get, after = 0, openToolSteps = []}) {
  const route = `/api/v2/conversations/${session}`;
  const [trace, ...transcripts] = await Promise.all([readTrace(get, route, after), ...participants.map(async key => {
    try {
      const value = await get(`${route}/agents/${encodeURIComponent(key)}/transcript?view=monitor`);
      const valid = value?.agent === key && Number.isSafeInteger(value.conversation_count) &&
        Array.isArray(value.entries) && value.entries.length <= 24;
      return valid ? {key, value} : {key, error: 'invalid_observation'};
    }
    catch (error) { return {key, error: error.code ?? error.name}; }
  })]);
  const goals = (chat?.goals ?? []).map(({id, status, round, member_status, non_blocking}) =>
    ({id, status, round, ...(typeof non_blocking === 'boolean' ? {non_blocking} : {}), ...(member_status ? {member_status} : {})}));
  const failures = trace.events.filter(({kind}) => kind === 'tool_failed' || kind === 'run_failed')
    .map(({seq, kind, code, agent_id, run_id, step_id, tool_name}) => ({seq, kind, code, agent_id, run_id, step_id,
      ...(safeToolName(tool_name) ? {tool_name} : {})}));
  const toolSteps = new Map(openToolSteps.map(step => [step.step_id, step]));
  const slowTools = [];
  for (const {kind, seq, at, agent_id, run_id, step_id, tool_name} of trace.events) {
    if (typeof step_id !== 'string' || !step_id) continue;
    if (kind === 'tool_finished' || kind === 'tool_failed') {
      const start = toolSteps.get(step_id);
      if (Number.isSafeInteger(start?.at) && Number.isSafeInteger(at) && at - start.at >= slowToolMs) {
        slowTools.push({...start, end_seq: seq, ended_at: at, duration_ms: at - start.at, outcome: kind});
      }
      toolSteps.delete(step_id);
    }
    if (kind === 'tool_started' && safeToolName(tool_name)) {
      toolSteps.set(step_id, {seq, at, agent_id, run_id, step_id, tool_name});
    }
  }
  const lifecycle = trace.events
    .filter(({kind}) => runEvents.has(kind))
    .map(({seq, at, kind, agent_id, run_id, code}) => ({seq, at, kind, agent_id, run_id,
      ...(code === undefined ? {} : {code})}));
  const anomalies = [
    ...(state?.needs_check ?? []).map(({id, agent, reason}) => ({kind: 'needs_check', id, agent, reason})),
    ...(state?.recent_failures ?? []).filter(({code}) => !expectedStops.has(code)).map(failure => ({kind: 'chat_failure', ...failure})),
    ...failures.filter(({kind, code}) => kind === 'run_failed' && !expectedStops.has(code)),
    ...lifecycle.filter(({kind, code}) => kind === 'run_cancelled' && !expectedStops.has(code)),
    ...goals.filter(({status}) => status === 'blocked' || status === 'limit').map(goal => ({kind: 'goal_not_progressing', ...goal})),
    ...goals.filter(goal => goal.status === 'running' && goal.non_blocking !== true)
      .map(goal => ({kind: 'goal_requires_confirmation', ...goal})),
  ];
  const sample = {session, state, ...(state_error ? {state_error} : {}), goals,
    chat: (chat?.stream ?? []).slice(-24).map(({seq, kind, source}) => ({seq, kind, source})),
    agents: transcripts.map(({key, value, error}) => {
      if (!value) return {agent: key, error};
      const {agent, conversation_count, last_message, run, entries} = value;
      return {agent, conversation_count, last_message, run,
        entries: entries.map(({sequence, kind, name, status, code, text_bytes}) => ({sequence, kind, name, status, code,
          ...(['thinking', 'text'].includes(kind) && Number.isSafeInteger(text_bytes) && text_bytes >= 0
            ? {text_bytes} : {})}))};
    }),
    trace_cursor: trace.cursor, open_tool_steps: [...toolSteps.values()], ...(trace.error ? {trace_error: trace.error} : {}),
    ...(trace.pending ? {trace_pending: true} : {}),
  };
  return {sample, failures, lifecycle, anomalies, slowTools};
}

export function acceptanceSampler(record) {
  let observedStateAnomalies = new Set();
  let traceCursor = 0;
  let openToolSteps = [];
  let reportedSlowOpenSteps = new Set();
  return async (observation, get, {final = false, sampledAt = Date.now()} = {}) => {
    const {session} = observation;
    const {sample, failures, lifecycle, anomalies, slowTools} = await inspectAcceptance({
      ...observation, get, after: traceCursor, openToolSteps});
    record('session', final ? {...sample, final: true} : sample);
    if (lifecycle.length) record('run_lifecycle', {session, events: lifecycle});
    if (failures.length) record('trace_failures', {session, failures});
    if (slowTools.length) record('slow_tool_steps', {session, steps: slowTools});
    if (!sample.trace_error && !sample.trace_pending) {
      const currentReports = new Set();
      const steps = [];
      for (const step of sample.open_tool_steps) {
        const elapsedMs = sampledAt - step.at;
        if (!Number.isSafeInteger(step.at) || elapsedMs < slowToolMs) continue;
        currentReports.add(step.seq);
        if (!reportedSlowOpenSteps.has(step.seq)) steps.push({...step, elapsed_ms: elapsedMs});
      }
      if (steps.length) record('slow_tool_steps_open', {session, steps});
      reportedSlowOpenSteps = currentReports;
    }
    traceCursor = sample.trace_cursor;
    openToolSteps = sample.open_tool_steps;
    const currentStateAnomalies = new Set();
    const newAnomalies = anomalies.filter(anomaly => {
      if (runEvents.has(anomaly.kind)) return true;
      const key = JSON.stringify(anomaly);
      if (currentStateAnomalies.has(key)) return false;
      currentStateAnomalies.add(key);
      return !observedStateAnomalies.has(key);
    });
    if (sample.state) observedStateAnomalies = currentStateAnomalies;
    if (newAnomalies.length) {
      record('anomaly_detected', {session, anomalies: newAnomalies});
    }
    return sample;
  };
}
