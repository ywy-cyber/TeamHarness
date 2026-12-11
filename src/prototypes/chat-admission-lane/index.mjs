export function createChatAdmissionLane({maxPerSession = 32} = {}) {
  if (!Number.isSafeInteger(maxPerSession) || maxPerSession < 1) throw new RangeError('invalid lane capacity');
  const sessions = new Map();
  return async function admit(session, apply) {
    const lane = sessions.get(session) ?? {tail: null, depth: 0};
    if (lane.depth >= maxPerSession) throw Object.assign(new Error('会话聊天入口队列已满'), {code: 'chat_capacity'});
    const previous = lane.tail;
    let release;
    lane.tail = new Promise(resolve => { release = resolve; });
    lane.depth += 1;
    sessions.set(session, lane);
    try {
      if (previous) await previous;
      return await apply();
    } finally {
      lane.depth -= 1;
      if (!lane.depth) sessions.delete(session);
      release();
    }
  };
}
