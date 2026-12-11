import {spawn} from 'node:child_process';
import {isAbsolute} from 'node:path';

const maxFrame = 192_000;
const decoder = new TextDecoder('utf-8', {fatal: true, ignoreBOM: true});
const shape = (value, keys) => value !== null && typeof value === 'object' && !Array.isArray(value) &&
  Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
const rejected = code => Object.assign(new Error(`Role file transport: ${code}`), {code});

export function startRoleReadTransport({binary, directoryFd, timeoutMs = 1000}) {
  if (typeof binary !== 'string' || !isAbsolute(binary) || binary.includes('\0') ||
      !Number.isInteger(directoryFd) || directoryFd < 3 || !Number.isSafeInteger(timeoutMs) ||
      timeoutMs < 1 || timeoutMs > 2_147_483_647) throw rejected('invalid_channel');
  const child = spawn(binary, [], {shell: false, env: {}, stdio: ['pipe', 'pipe', 'ignore', directoryFd]});
  const closure = new AbortController();
  const exited = Promise.withResolvers();
  const buffer = Buffer.alloc(maxFrame);
  let pending, token, offer;
  let phase = 'empty';

  function seal(code) {
    if (closure.signal.aborted) return;
    phase = 'closed';
    token = offer = undefined;
    pending?.settle(rejected(code));
    child.stdin.destroy();
    child.stdout.destroy();
    child.kill('SIGKILL');
    closure.abort();
  }

  child.once('close', () => { seal('channel_lost'); exited.resolve(); });
  child.once('exit', () => seal('channel_lost'));
  child.once('error', () => seal('channel_lost'));
  child.stdin.on('error', () => seal('channel_lost'));
  child.stdout.on('error', () => seal('channel_lost'));
  child.stdout.once('end', () => seal('channel_lost'));
  child.stdout.on('data', chunk => {
    const request = pending;
    if (!request || request.complete || request.size + chunk.length > maxFrame) return seal('invalid_frame');
    const newline = chunk.indexOf(10);
    if (newline !== -1 && newline !== chunk.length - 1) return seal('invalid_frame');
    chunk.copy(buffer, request.size);
    request.size += chunk.length;
    if (newline === -1) {
      if (request.size === maxFrame) seal('invalid_frame');
      return;
    }
    request.complete = true;
    try {
      const response = JSON.parse(decoder.decode(buffer.subarray(0, request.size - 1)));
      if (shape(response, ['ok', 'error']) && response.ok === false &&
          typeof response.error === 'string' && /^[a-z_]+$/.test(response.error)) {
        setImmediate(() => request.deliver(rejected('helper_denied')));
      } else if (shape(response, ['ok', 'data']) && response.ok === true && request.validate(response.data)) {
        setImmediate(() => request.deliver(null, response.data));
      } else seal('invalid_reply');
    } catch { seal('invalid_reply'); }
  });

  function send(payload, validate, signal) {
    if (closure.signal.aborted) throw rejected('channel_lost');
    if (pending) throw rejected('request_in_progress');
    const frame = JSON.stringify(payload) + '\n';
    if (Buffer.byteLength(frame) > 4096) throw rejected('request_too_large');
    if (signal?.aborted) { seal('cancelled'); throw rejected('cancelled'); }
    return new Promise((resolve, reject) => {
      const cancel = () => seal('cancelled');
      const deadline = performance.now() + timeoutMs;
      const timer = setTimeout(() => seal('request_timeout'), timeoutMs);
      const request = pending = {size: 0, complete: false, validate, deliver(error, value) {
        if (pending !== request) return;
        if (performance.now() >= deadline) return seal('request_timeout');
        request.settle(error, value);
      }, settle(error, value) {
        if (pending !== request) return;
        pending = undefined;
        clearTimeout(timer);
        signal?.removeEventListener('abort', cancel);
        if (error) reject(error); else resolve(value);
      }};
      signal?.addEventListener('abort', cancel, {once: true});
      child.stdin.write(frame, error => { if (error) seal('channel_lost'); });
    });
  }

  function requirePhase(expected) {
    if (phase !== expected) throw rejected('invalid_state');
  }

  return Object.freeze({
    closed: closure.signal,
    exited: exited.promise,
    close: () => seal('closed'),
    async prepare({relativeRoot, filename}) {
      requirePhase('empty');
      if (typeof relativeRoot !== 'string' || typeof filename !== 'string') throw rejected('invalid_request');
      const result = await send({op: 'prepare_grant', relative_root: relativeRoot, filename}, data =>
        shape(data, ['token', 'device', 'inode', 'filename']) && data.filename === filename &&
        typeof data.token === 'string' && /^[a-f0-9]{64}$/.test(data.token) &&
        [data.device, data.inode].every(value => typeof value === 'string' && /^\d+$/.test(value)));
      requirePhase('empty');
      token = result.token;
      phase = 'prepared';
      return offer = Object.freeze({device: result.device, inode: result.inode, filename});
    },
    async confirm(approvedOffer) {
      requirePhase('prepared');
      if (approvedOffer !== offer) throw rejected('offer_mismatch');
      await send({op: 'confirm_grant', token}, data => shape(data, []));
      requirePhase('prepared');
      phase = 'active';
    },
    async read({signal} = {}) {
      requirePhase('active');
      const result = await send({op: 'read', token}, data => shape(data, ['content']) &&
        typeof data.content === 'string' && Buffer.byteLength(data.content) <= 30_000, signal);
      requirePhase('active');
      return result.content;
    },
  });
}
