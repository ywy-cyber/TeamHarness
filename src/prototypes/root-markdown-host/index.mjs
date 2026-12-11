function denied(code) {
  return Object.freeze(Object.assign(new Error(`Role file read denied: ${code}`), {code}));
}

function snapshot(scope) {
  const {sessionId, memberId, bindingId, generation} = scope ?? {};
  if (![sessionId, memberId, bindingId].every(value => typeof value === 'string' && value.length > 0) ||
      !Number.isSafeInteger(generation) || generation < 0) throw denied('invalid_scope');
  return Object.freeze({sessionId, memberId, bindingId, generation});
}

export function createRoleReadHost({scope, transport, timeoutMs = 1000}) {
  const bound = snapshot(scope);
  if (typeof transport?.read !== 'function' || typeof transport.close !== 'function' ||
      !(transport.closed instanceof AbortSignal) || !Number.isSafeInteger(timeoutMs) ||
      timeoutMs < 1 || timeoutMs > 2_147_483_647) throw denied('invalid_channel');
  const {closed} = transport;
  let failure;
  let pending;

  function disconnect(code) {
    if (failure) return;
    failure = denied(code);
    closed.removeEventListener('abort', onClose);
    pending?.abort(failure);
    try { transport.close(); } catch { }
  }

  function onClose() { disconnect('channel_lost'); }
  closed.addEventListener('abort', onClose, {once: true});
  if (closed.aborted) onClose();

  return Object.freeze({
    revoke: () => disconnect('revoked'),
    async read(scope) {
      if (failure) throw failure;
      const request = snapshot(scope);
      if (Object.keys(bound).some(key => request[key] !== bound[key])) throw denied('scope_mismatch');
      if (failure) throw failure;
      if (pending) throw denied('read_in_progress');

      const call = new AbortController();
      pending = call;
      const interrupted = new Promise((_resolve, reject) => {
        call.signal.addEventListener('abort', () => reject(call.signal.reason), {once: true});
      });
      const timer = setTimeout(() => disconnect('read_timeout'), timeoutMs);
      const deadline = performance.now() + timeoutMs;
      try {
        const body = await Promise.race([interrupted, Promise.resolve().then(() => {
          if (failure) throw failure;
          return transport.read({signal: call.signal});
        })]);
        if (!failure && performance.now() >= deadline) disconnect('read_timeout');
        if (failure) throw failure;
        if (typeof body !== 'string') disconnect('invalid_reply');
        if (failure) throw failure;
        return body;
      } catch {
        disconnect('channel_lost');
        throw failure;
      } finally {
        clearTimeout(timer);
        pending = undefined;
      }
    },
  });
}
