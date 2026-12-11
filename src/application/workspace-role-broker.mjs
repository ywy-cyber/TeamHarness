import {createWorkspaceRolePolicy} from './workspace-role-policy.mjs';
import {startRoleReadTransport} from '../prototypes/root-markdown-transport/index.mjs';

const fields = ['conversationId', 'memberId', 'filename', 'profileId', 'providerId', 'model', 'endpoint', 'purpose'];
const equal = (left, right) => left && right && fields.every(field => left[field] === right[field]);
const denied = () => Object.assign(new Error('工作区角色文件授权不可用'), {code: 'workspace_role_denied'});

/** Keep operator private to the trusted local owner. Only transfer a verified, exclusively owned open directory handle. */
export function createWorkspaceRoleBroker({binary, offerMs = 15_000, idleMs = 60_000, timeoutMs = 1000, shutdown} = {}) {
  const policy = createWorkspaceRolePolicy({offerMs, idleMs});
  let binding;
  let slot;
  let stopped = false;

  function retire(entry = slot) {
    if (!entry) return Promise.resolve();
    if (entry.cleanup) return entry.cleanup;
    policy.revoke();
    clearTimeout(entry.timer);
    entry.cleanup = Promise.resolve().then(async () => {
      try {
        await entry.channel?.exited;
      } finally {
        await entry.anchor.close();
        if (slot === entry) slot = undefined;
      }
    });
    entry.channel?.close();
    return entry.cleanup;
  }

  function retireInBackground(entry) {
    void retire(entry).catch(() => {});
  }

  function arm(entry, state, duration) {
    clearTimeout(entry.timer);
    entry.timer = setTimeout(function sweep() {
      try {
        if (policy.sweep() !== state) retireInBackground(entry);
        else entry.timer = setTimeout(sweep, 1);
      } catch {
        retireInBackground(entry);
      }
    }, duration);
  }

  function close() {
    stopped = true;
    binding = undefined;
    shutdown?.removeEventListener('abort', onShutdown);
    return retire();
  }

  function onShutdown() { void close().catch(() => {}); }
  if (shutdown?.aborted) onShutdown();
  else shutdown?.addEventListener('abort', onShutdown, {once: true});

  function requireLive(entry) {
    if (stopped || !entry || entry !== slot || entry.cleanup || entry.channel?.closed.aborted) throw denied();
  }

  function assertCurrent(receipt, scope) {
    const entry = slot;
    requireLive(entry);
    if (!equal(entry.scope, scope) || !entry.receipts.has(receipt)) throw denied();
    try {
      policy.assertCurrent(entry.epoch, {scope, held: entry.held});
    } catch (error) {
      retireInBackground(entry);
      throw error;
    }
  }

  return Object.freeze({
    operator: Object.freeze({
      setBinding(scope) {
        if (stopped) throw denied();
        const next = scope == null ? undefined : Object.freeze(Object.fromEntries(fields.map(field => [field, scope[field]])));
        if (equal(binding, next)) return slot?.cleanup ?? Promise.resolve();
        binding = next;
        return retire();
      },
      async prepare(anchor) {
        if (stopped || slot || !binding || typeof anchor?.stat !== 'function' || typeof anchor.close !== 'function') throw denied();
        const entry = slot = {anchor, scope: binding, receipts: new WeakSet()};
        try {
          const stat = await anchor.stat({bigint: true});
          requireLive(entry);
          if (!stat.isDirectory()) throw denied();
          entry.channel = startRoleReadTransport({binary, directoryFd: anchor.fd, timeoutMs});
          entry.channel.closed.addEventListener('abort', () => retireInBackground(entry), {once: true});
          entry.held = await entry.channel.prepare({relativeRoot: '.', filename: entry.scope.filename});
          requireLive(entry);
          if (String(stat.dev) !== entry.held.device || String(stat.ino) !== entry.held.inode) throw denied();
          entry.offer = policy.offer({held: entry.held, scope: entry.scope});
          entry.view = Object.freeze({scope: entry.offer.scope, expiresAt: entry.offer.expiresAt,
            device: entry.held.device, inode: entry.held.inode});
          arm(entry, 'pending', offerMs);
          return entry.view;
        } catch (error) {
          await retire(entry);
          throw error;
        }
      },
      async confirm(view) {
        const entry = slot;
        requireLive(entry);
        if (!entry.view || entry.view !== view) throw denied();
        entry.view = undefined;
        try {
          policy.confirm(entry.offer, {held: entry.held, scope: entry.scope});
          arm(entry, 'active', idleMs);
          await entry.channel.confirm(entry.held);
          requireLive(entry);
          if (policy.sweep() !== 'active') throw denied();
          entry.ready = true;
        } catch (error) {
          await retire(entry);
          throw error;
        }
      },
      revoke: () => retire(),
      close,
    }),
    reader: Object.freeze({
      async read(scope, {signal} = {}) {
        const entry = slot;
        requireLive(entry);
        if (!entry.ready || entry.reading || !equal(entry.scope, scope)) throw denied();
        entry.reading = true;
        try {
          entry.epoch = policy.checkout({held: entry.held, scope: entry.scope});
          arm(entry, 'active', idleMs);
          const content = await entry.channel.read({signal});
          const receipt = Object.freeze({});
          entry.receipts.add(receipt);
          assertCurrent(receipt, scope);
          return Object.freeze({content, receipt});
        } catch (error) {
          await retire(entry);
          throw error;
        } finally {
          entry.reading = false;
        }
      },
      assertCurrent,
    }),
  });
}
