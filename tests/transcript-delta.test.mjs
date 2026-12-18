import assert from 'node:assert/strict';
import test from 'node:test';
import {applyTranscriptDelta} from '../src/interfaces/web/lib/transcript-delta.ts';

test('transcript patch uses UTF-16 offsets and preserves escaped and Unicode text', () => {
  const prefix = '{"text":"前😀';
  const suffix = '\\n结尾"}';
  const previous = `${prefix}🙂${suffix}`;
  const patch = {base: previous.length, prefix: prefix.length, suffix: suffix.length, text: '🙃字'};
  assert.deepEqual(JSON.parse(applyTranscriptDelta(previous, JSON.stringify(patch))),
    {text: '前😀🙃字\n结尾'});
});

test('transcript patch rejects missing and inconsistent baselines', () => {
  const apply = (previous, patch) => applyTranscriptDelta(previous, JSON.stringify(patch));
  const change = {base: 4, prefix: 1, suffix: 2, text: 'X'};
  assert.throws(() => apply(null, change), /聊天流差量无效/);
  assert.throws(() => apply('old', change), /聊天流差量无效/);
  assert.throws(() => apply('abcd', {...change, suffix: 4}), /聊天流差量无效/);
  assert.throws(() => apply('abcd', {...change, prefix: -1}), /聊天流差量无效/);
  assert.throws(() => apply('abcd', {...change, text: null}), /聊天流差量无效/);
  assert.equal(apply('abcd', change), 'aXcd');
});
