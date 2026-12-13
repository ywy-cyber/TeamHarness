import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {ensure} from './config.mjs';

let compactionLoaded;
export async function piCompaction() {
  if (compactionLoaded) return compactionLoaded;
  // 与 agent-core 共用固定安装根，不下载或悄然切换版本。
  await pi();
  const root = process.env.PI_MODULES_ROOT || path.join(os.homedir(),
    '.npm-global/lib/node_modules/@earendil-works/pi-coding-agent/node_modules/@earendil-works');
  const directory = path.join(root, 'pi-coding-agent');
  const manifest = JSON.parse(fs.readFileSync(path.join(directory, 'package.json'), 'utf8'));
  ensure(manifest.version === '1.7.0', 'engine_version',
    `pi-coding-agent 需已验证的1.7.0，实际${manifest.version}；停止，不安装`);
  const [compaction, sessions, messages] = await Promise.all([
    import(pathToFileURL(path.join(directory, 'dist/core/compaction/compaction.js')).href),
    import(pathToFileURL(path.join(directory, 'dist/core/session-manager.js')).href),
    import(pathToFileURL(path.join(directory, 'dist/core/messages.js')).href),
  ]);
  compactionLoaded = {...compaction, buildSessionProjection: sessions.buildSessionProjection, convertToLlm: messages.convertToLlm};
  return compactionLoaded;
}

let loaded;
export async function pi() {
  if (loaded) return loaded;
  const root = process.env.PI_MODULES_ROOT || path.join(os.homedir(),
    '.npm-global/lib/node_modules/@earendil-works/pi-coding-agent/node_modules/@earendil-works');
  for (const name of ['pi-agent-core', 'pi-ai']) {
    const manifest = JSON.parse(fs.readFileSync(path.join(root, name, 'package.json'), 'utf8'));
    ensure(manifest.version === '1.7.0', 'engine_version', `${name} 需已验证的1.7.0，实际${manifest.version}；停止，不安装`);
  }
  const [core, ai] = await Promise.all(['pi-agent-core', 'pi-ai'].map(name =>
    import(pathToFileURL(path.join(root, name, 'dist/index.js')).href)));
  loaded = {Agent: core.Agent, Stream: ai.AssistantMessageEventStream,
    isContextOverflow: ai.isContextOverflow, isRecoverableLength: ai.isRecoverableLength};
  return loaded;
}
