import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {ensure} from './config.mjs';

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
  loaded = {Agent: core.Agent, Stream: ai.AssistantMessageEventStream};
  return loaded;
}
