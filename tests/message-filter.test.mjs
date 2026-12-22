import assert from 'node:assert/strict';
import test from 'node:test';
import {agentMessageCategory, messageCategory, processCategory} from '../src/interfaces/web/components/harness/message-filter.ts';

test('Agent 视角区分消息方向、过程和异步工具状态', () => {
  assert.equal(agentMessageCategory({kind:'direct', from:'B'}, 'A'), '收到点对点');
  assert.equal(agentMessageCategory({kind:'reply', from:'A'}, 'A'), '发出点对点');
  assert.equal(agentMessageCategory({kind:'speech', external_id:'stop:2:call'}, 'A'), '暂停消息');
  assert.equal(processCategory({kind:'thinking'}), '模型思考');
  assert.equal(processCategory({kind:'text'}), 'AI 回复原文');
  assert.equal(processCategory({kind:'provider_error'}), '供应商错误');
  assert.equal(processCategory({kind:'tool'}), '工具调用');
  const result = (status, job_id) => processCategory({kind:'tool_result', status, job_id});
  assert.equal(result('ok'), '同步结果');
  assert.equal(result('queued','1'), '异步排队');
  assert.equal(result('ok','1'), '异步结果');
  assert.equal(result('error','1'), '工具失败');
  assert.equal(result('skipped'), '工具跳过');
});

test('主对话按消息来源和暂停标记分类，不把正文当指令', () => {
  const classify = (kind, type, external_id) => messageCategory({kind, payload: {message: {
    body: JSON.stringify({type, subject: 'Luna暂停当前工作', text: '内容'}), external_id,
  }}});
  assert.equal(classify('user', 'update'), '用户消息');
  assert.equal(classify('direct_exchange', 'chat'), '点对点消息');
  assert.equal(classify('speech', 'update', 'stop:1:call'), '暂停消息');
  assert.equal(classify('speech', 'update', 'r4:1:call'), '其他进展消息');
  assert.equal(classify('team_broadcast', 'update'), '其他进展消息');
  assert.equal(classify('private_user', 'chat'), '私信消息');
  assert.equal(classify('speech', 'private'), '私信消息');
  assert.equal(classify('speech', 'chat'), '聊天消息');
  assert.equal(messageCategory({kind: 'chat', summary: '你好'}), '聊天消息');
  assert.equal(classify('system', 'update'), null);
});
