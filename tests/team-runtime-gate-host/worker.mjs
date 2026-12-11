import {createInterface} from 'node:readline';
import {piAgentKernel} from '../../src/application/agent.mjs';
import {openContextReader} from '../../src/prototypes/team-runtime-host/context.mjs';
import {createToolGate} from '../../src/prototypes/team-runtime-tool-gate/index.mjs';
import {callReply, settingsFor} from '../accept.mjs';

const [, , , rawId, rawGeneration, fixture] = process.argv;
const id = Number(rawId);
const generation = Number(rawGeneration);
const controller = new AbortController();
const reader = openContextReader(fixture, {id, generation, owner: process.ppid});
const lines = createInterface({input: process.stdin});
const hanging = Promise.withResolvers();
const emit = (event, fields = {}) => console.log(JSON.stringify({id, generation, event, ...fields}));
lines.on('line', line => { if (line === 'cancel') controller.abort(); });
lines.once('close', () => controller.abort());
try {
  const {prompt, cursors} = reader.readRunContext();
  const gate = createToolGate({id, generation, allowed: ['fixture_probe', 'fixture_stop'],
    signal: controller.signal, isCurrent() {
      try { reader.readRunContext(); return true; } catch { return false; }
    }, execute(name) {
      if (name === 'fixture_probe') {
        emit('gate_in_flight');
        return hanging.promise;
      }
      return 'fixture-ok';
    }});
  let sends = 0;
  const result = await piAgentKernel.execute(settingsFor(process.cwd()), prompt, {
    signal: controller.signal, tools: gate.tools, terminalTools: ['fixture_stop'],
    transport() {
      sends++;
      return callReply(prompt === 'cancel tool' ? 'fixture_probe' : 'fixture_stop', {}, 'fixture-call');
    },
  });
  const cancelled = controller.signal.aborted && gate.observedCancellation;
  let lateDenied = false;
  if (cancelled) {
    try { await gate.request({id, generation, name: 'fixture_stop', callId: 'late', args: {}}); }
    catch (error) { if (error.code !== 'tool_permission') throw error; lateDenied = true; }
    hanging.resolve('too late');
  }
  emit('gate_outcome', {sends, cancelled, lateDenied, status: result.status});
  if (result.status === 'ended') emit('pi_cursors', {cursors: [cursors.chatCursor, cursors.inboxCursor,
    cursors.broadcastCursor]});
  process.exitCode = cancelled ? 42 : result.status === 'ended' ? 0 : 1;
} finally {
  reader.close();
  lines.close();
  process.stdin.pause();
}
