import test from 'node:test';
import assert from 'node:assert/strict';
import {skillPrefix, skillTool} from '../src/prototypes/team-runtime-host/skill-tool.mjs';

test('skill metadata only; no implicit grants or model-supplied paths', async () => {
  let reads = 0;
  const load = async name => { reads++; assert.equal(name, 'sample'); return {text: 'private body', mode: 'read-only'}; };
  assert.equal(skillTool([], load), null);
  const tool = skillTool([{name: 'sample', description: 'summary'}], load);
  assert.deepEqual(tool.parameters.properties.name.enum, ['sample']);
  assert.equal(skillPrefix([]), null);
  assert.match(skillPrefix([{name: 'sample', description: 'summary'}]), /sample：summary/);
  assert.doesNotMatch(tool.description, /private body/);
  await assert.rejects(tool.execute('1', {name: '../sample'}), /tool_permission/);
  await assert.rejects(tool.execute('2', {name: 'sample', path: 'other'}), /tool_permission/);
  assert.equal(reads, 0);
  assert.match((await tool.execute('3', {name: 'sample'})).content[0].text, /read-only.*不能执行.*\n\nprivate body/);
  assert.equal(reads, 1);
});
