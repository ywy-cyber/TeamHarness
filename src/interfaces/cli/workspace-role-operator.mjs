import {randomBytes} from 'node:crypto';
import {closeSync, fstatSync} from 'node:fs';
import {isAbsolute} from 'node:path';
import {createWorkspaceRoleBroker} from '../../application/workspace-role-broker.mjs';

const denied = () => Object.assign(new Error('本地角色文件确认失败'), {code: 'operator_denied'});

function confirmation(view, signal) {
  const challenge = randomBytes(16).toString('hex');
  return new Promise((resolve, reject) => {
    const input = process.stdin;
    let bytes = Buffer.alloc(0);
    const abort = () => finish(denied());
    const timer = setTimeout(abort, 15_000);
    function finish(error) {
      clearTimeout(timer);
      signal.removeEventListener('abort', abort);
      input.off('data', receive).off('end', abort).off('error', abort).pause();
      if (error) reject(error); else resolve();
    }
    function receive(chunk) {
      if (bytes.length + chunk.length > 34) return abort();
      bytes = Buffer.concat([bytes, chunk]);
      if (!bytes.includes(10)) return;
      if (!bytes.equals(Buffer.from(`${challenge}\n`)) && !bytes.equals(Buffer.from(`${challenge}\r\n`))) return abort();
      finish();
    }
    if (signal.aborted || input.readableEnded) return abort();
    signal.addEventListener('abort', abort, {once: true});
    input.on('data', receive).once('end', abort).once('error', abort);
    process.stderr.write(`${JSON.stringify({workspace_role_offer: {scope: view.scope, device: view.device,
      inode: view.inode, confirm: challenge}})}\n`);
    input.resume();
  });
}

export async function previewWorkspaceRole(args) {
  if (args.length !== 5 || args[0] !== '--enable' || args[1] !== '--helper' || args[3] !== '--scope' ||
    !isAbsolute(args[2]) || Buffer.byteLength(args[4]) > 4096) throw denied();
  const scope = JSON.parse(args[4]);
  let anchorStat;
  try { anchorStat = fstatSync(3, {bigint: true}); } catch { throw denied(); }
  if (!anchorStat.isDirectory()) throw denied();
  const shutdown = new AbortController();
  const stop = () => shutdown.abort();
  const broker = createWorkspaceRoleBroker({binary: args[2], shutdown: shutdown.signal});
  let fd = 3;
  const anchor = {
    get fd() { return fd; },
    stat: options => fstatSync(fd, options),
    close() {
      if (fd < 0) return;
      const owned = fd;
      fd = -1;
      closeSync(owned);
    },
  };
  process.once('SIGINT', stop).once('SIGTERM', stop);
  try {
    await broker.operator.setBinding(scope);
    const offer = await broker.operator.prepare(anchor);
    await confirmation(offer, shutdown.signal);
    await broker.operator.confirm(offer);
    const {receipt} = await broker.reader.read(offer.scope, {signal: shutdown.signal});
    broker.reader.assertCurrent(receipt, offer.scope);
    return {status: 'verified', provider_sent: false};
  } finally {
    process.off('SIGINT', stop).off('SIGTERM', stop);
    await broker.operator.close();
  }
}
