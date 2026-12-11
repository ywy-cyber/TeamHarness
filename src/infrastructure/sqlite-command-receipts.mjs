import {createHash} from 'node:crypto';
import {redact} from './config.mjs';

export function sqliteCommandReceipts(store) {
  const key = requestId => `command-receipt-v2:${createHash('sha256').update(requestId).digest('hex')}`;
  return {
    read: requestId => store.get(key(requestId)) ??
      (redact(requestId) === requestId ? store.get(`command-receipt:${requestId}`) : undefined),
    write: (requestId, receipt) => store.put(key(requestId), receipt),
  };
}
