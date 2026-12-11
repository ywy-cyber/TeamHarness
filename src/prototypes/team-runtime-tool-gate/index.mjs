const fixtureNames = new Set(['fixture_probe', 'fixture_stop']);
const denied = () => Object.assign(new Error('Isolated tool request denied'), {code: 'tool_permission'});

export function createToolGate({id, generation, allowed, isCurrent, signal, execute}) {
  if (!Number.isSafeInteger(id) || id < 1 || !Number.isSafeInteger(generation) || generation < 0 ||
    !Array.isArray(allowed) || allowed.some(name => !fixtureNames.has(name)) ||
    typeof isCurrent !== 'function' || typeof execute !== 'function') throw denied();

  const names = new Set(allowed);
  const calls = new Set();
  const controller = new AbortController();
  const lifetime = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
  let observedCancellation = false;
  const requireCurrent = () => {
    if (lifetime.aborted || isCurrent({id, generation}) !== true) throw denied();
  };

  async function request(envelope, callSignal) {
    requireCurrent();
    const {id: dispatchId, generation: epoch, name, callId, args} = envelope ?? {};
    if (id !== dispatchId || generation !== epoch || !names.has(name) ||
      typeof callId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(callId) ||
      !args || Object.getPrototypeOf(args) !== Object.prototype || Reflect.ownKeys(args).length !== 0 ||
      calls.has(callId) || calls.size >= 32) throw denied();
    const active = callSignal ? AbortSignal.any([callSignal, lifetime]) : lifetime;
    if (active.aborted) throw denied();
    calls.add(callId);

    let abort;
    try {
      const cancelled = new Promise((_, reject) => {
        abort = () => {
          if (lifetime.aborted) observedCancellation = true;
          reject(denied());
        };
        active.addEventListener('abort', abort, {once: true});
      });
      const result = await Promise.race([cancelled, execute(name, active)]);
      requireCurrent();
      if (active.aborted) throw denied();
      if (typeof result !== 'string' || Buffer.byteLength(result) > 1024) throw denied();
      return {content: [{type: 'text', text: result}], details: {ok: true}};
    } finally {
      active.removeEventListener('abort', abort);
    }
  }

  const tools = [...names].map(name => ({
    name, label: name, description: 'Isolated fixture tool',
    parameters: {type: 'object', properties: {}, additionalProperties: false},
    execute: (callId, args, callSignal) => request({id, generation, name, callId, args}, callSignal),
  }));
  return {tools, request, revoke: () => controller.abort(),
    get observedCancellation() { return observedCancellation; }};
}
