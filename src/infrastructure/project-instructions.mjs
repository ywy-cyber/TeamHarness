import {constants} from 'node:fs';
import {open} from 'node:fs/promises';
import path from 'node:path';
import {config, ensure, HarnessError} from './config.mjs';

const candidates = ['AGENTS.override.md', 'AGENTS.md', 'AGENTS.MD', 'CLAUDE.md', 'CLAUDE.MD'];
const maxChars = 10000;

function validateAgentsMarkdown(value) {
  ensure(typeof value === 'string' && value.length <= maxChars, 'instructions',
    'agents_md 须为不超过 10000 字符的字符串');
  return value;
}

async function readInstructions(workspace, filename) {
  let handle;
  try {
    handle = await open(path.join(workspace, filename),
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if (error.code === 'ENOENT') return undefined;
    if (error.code === 'ELOOP') throw new HarnessError('instructions', '说明不能是符号链接');
    throw error;
  }
  try {
    ensure((await handle.stat()).isFile(), 'instructions', '说明必须是普通文件');
    const buffer = Buffer.alloc(maxChars * 3 + 4);
    let offset = 0;
    while (offset < buffer.length) {
      const {bytesRead} = await handle.read(buffer, offset, buffer.length - offset, offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    const value = buffer.subarray(0, offset).toString('utf8').replace(/^\uFEFF/, '');
    ensure(offset < buffer.length && value.length <= maxChars, 'context_limit', '说明过长');
    return value;
  } finally {
    await handle.close();
  }
}

async function findInstructions(workspace, filenames) {
  for (const filename of filenames) {
    const value = await readInstructions(workspace, filename);
    if (value !== undefined) return {filename, value};
  }
}

export async function loadProjectInstructions(settings, agentsMarkdown) {
  const found = agentsMarkdown !== undefined ?
    {filename: 'AGENTS.md', value: validateAgentsMarkdown(agentsMarkdown)} :
    await findInstructions(settings.workspace, candidates);
  if (!found) return settings;
  const {filename, value} = found;
  const text = `\n\n工作区指令（${filename}，项目级约定，以宿主指令和运行权限为准）：\n${value}`;
  return config({...settings, system_prompt: `${settings.system_prompt}${text}`});
}
