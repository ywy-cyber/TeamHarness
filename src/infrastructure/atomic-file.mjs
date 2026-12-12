import fs from 'node:fs';
import {randomUUID} from 'node:crypto';

/** 同目录准备完整文件；调用方可先校验临时文件，再原子替换正式文件。 */
export function stageFileSync(filename, content) {
  const temporary = `${filename}.${randomUUID()}.tmp`;
  let descriptor;
  try {
    descriptor = fs.openSync(temporary, 'wx', 0o600);
    fs.writeFileSync(descriptor, content, 'utf8');
    fs.fsyncSync(descriptor);
    fs.closeSync(descriptor);
    descriptor = undefined;
  } catch (error) {
    if (descriptor !== undefined) fs.closeSync(descriptor);
    fs.rmSync(temporary, {force: true});
    throw error;
  }
  return {
    path: temporary,
    commit() { fs.renameSync(temporary, filename); },
    discard() { fs.rmSync(temporary, {force: true}); },
  };
}

export function atomicWriteFileSync(filename, content) {
  const staged = stageFileSync(filename, content);
  try { staged.commit(); }
  finally { staged.discard(); }
}
