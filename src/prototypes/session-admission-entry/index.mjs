import {createChatAdmissionLane} from '../chat-admission-lane/index.mjs';

const conversationId = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;

export function chatAdmissionKey(method, pathname) {
  if (method !== 'POST') return undefined;
  const parts = pathname.split('?', 1)[0].split('/').filter(Boolean);
  if (parts[0] !== 'api' || parts[1] !== 'v2') return undefined;
  if (parts[2] === 'chat') return 'default';
  if (parts[2] !== 'conversations' || parts[4] !== 'chat' || parts.length > 8) return undefined;
  const id = parts[3];
  return id === 'default' || conversationId.test(id) ? id : undefined;
}

export function withSessionAdmission(application, options) {
  const admit = createChatAdmissionLane(options);
  return {
    dispatch(method, pathname, body) {
      const key = chatAdmissionKey(method, pathname);
      const dispatch = () => application.dispatch(method, pathname, body);
      return key === undefined ? dispatch() : admit(key, dispatch);
    },
  };
}
