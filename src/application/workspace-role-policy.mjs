import {performance} from 'node:perf_hooks';

const fields = ['conversationId', 'memberId', 'filename', 'profileId', 'providerId', 'model', 'endpoint'];

function denied() {
  return Object.assign(new Error('工作区角色文件未获授权'), {code: 'workspace_role_denied'});
}

function scopeOf(input) {
  const scope = Object.fromEntries(fields.map(field => [field, input?.[field]]));
  if (!fields.every(field => typeof scope[field] === 'string' && scope[field].length > 0 &&
    scope[field].length <= 2048) || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,122}\.md$/.test(scope.filename)) throw denied();
  return Object.freeze({...scope, purpose: 'workspace-role-prompt'});
}

function sameScope(expected, actual) {
  return fields.every(field => expected[field] === actual?.[field]) && expected.purpose === actual?.purpose;
}

/** One grant slot. Trusted host supplies a unique live object per prepared helper offer and owns its disposal. */
export function createWorkspaceRolePolicy({now = () => performance.now(), offerMs = 15_000, idleMs = 60_000} = {}) {
  if (!Number.isSafeInteger(offerMs) || offerMs < 1 || offerMs > 60_000 ||
    !Number.isSafeInteger(idleMs) || idleMs < 1 || idleMs > 600_000) throw denied();

  let slot;
  let lastTime = -Infinity;

  function sweep() {
    let time;
    try {
      time = now();
    } catch {
      slot = undefined;
      throw denied();
    }
    if (!Number.isFinite(time) || time < lastTime) {
      slot = undefined;
      throw denied();
    }
    lastTime = time;
    if (slot && time >= slot.expiresAt) slot = undefined;
    return {time, state: slot?.state ?? 'empty'};
  }

  function activeFor(scope, held) {
    const {time} = sweep();
    if (slot?.state !== 'active' || held !== slot.held || !sameScope(slot.scope, scope)) throw denied();
    return time;
  }

  return Object.freeze({
    offer({held, scope}) {
      const {time} = sweep();
      if (slot || !held || typeof held !== 'object' || scope?.purpose !== 'workspace-role-prompt') throw denied();
      const approvedScope = scopeOf(scope);
      const offer = Object.freeze({scope: approvedScope, expiresAt: time + offerMs});
      slot = {state: 'pending', offer, scope: approvedScope, held, expiresAt: offer.expiresAt};
      return offer;
    },
    confirm(offer, {held, scope}) {
      const {time} = sweep();
      if (slot?.state !== 'pending' || slot.offer !== offer) throw denied();
      const pending = slot;
      slot = undefined;
      if (pending.held !== held || !sameScope(pending.scope, scope)) throw denied();
      slot = {state: 'active', epoch: Object.freeze({}), held, scope: pending.scope, expiresAt: time + idleMs};
    },
    checkout({held, scope}) {
      const time = activeFor(scope, held);
      slot.expiresAt = time + idleMs;
      return slot.epoch;
    },
    assertCurrent(epoch, {held, scope}) {
      activeFor(scope, held);
      if (slot.epoch !== epoch) throw denied();
    },
    revoke() {
      slot = undefined;
    },
    sweep() {
      return sweep().state;
    },
  });
}
