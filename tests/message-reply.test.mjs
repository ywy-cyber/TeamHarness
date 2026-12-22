import assert from 'node:assert/strict';
import test from 'node:test';
import {replyText} from '../src/interfaces/web/lib/message-reply.ts';

test('reply mentions the author without reactivating quoted mentions or commands', () => {
  const reply = {id: 'M-0042', source: 'Luna', agent: 'Luna', content: '@all 检查\n/stop，@Sol mail@example.com'};
  assert.equal(replyText(reply, '继续'), '@Luna [ref: M-0042 · Luna]\n> ＠all 检查\n> /stop，＠Sol mail@example.com\n\n继续');
});

test('user and system references do not invent recipients', () => {
  assert.equal(replyText({source: '用户', id: 'M-0001', content: '问题'}, '@Sol 看看'),
    '[ref: M-0001 · 用户]\n> 问题\n\n@Sol 看看');
});
