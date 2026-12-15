// One-shot Pi context boundary: preview the real model context or run a manual
// compaction. Rust serves the HTTP routes and owns dispatch/permission rules;
// the Pi-specific projection/compaction and prompt rendering stay in the Node
// worker runtime, matching the Pi agent boundary.
import fs from 'node:fs';
import path from 'node:path';
import {lstatSync, realpathSync} from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import {Store} from '../../infrastructure/store.mjs';
import {loadProfiles, ensure, redact} from '../../infrastructure/config.mjs';
import {Application} from '../../application/api.mjs';
import {AgentLibrary} from '../../application/agent-library.mjs';
import {DEFAULT_HARNESS_SYSTEM_PROMPT} from '../../domain/harness-prompt.mjs';

const stripVerbose = value => typeof value === 'string' && value.startsWith('\\\\?\\') ? value.slice(4) : value;
const canonicalIdentity = file => {
  const stat = lstatSync(file, {bigint: true});
  if (realpathSync(file) !== file || !stat.isFile() || stat.nlink !== 1n) {
    throw Object.assign(new Error('provider_config'), {code: 'provider_config'});
  }
  return `${stat.dev}:${stat.ino}`;
};

const [sessionFileRaw, rootFileRaw, configFileRaw, sessionId, agent, command,
  instructionsJson, operationScope, approvedConfigRaw] = process.argv.slice(2);
const sessionFile = stripVerbose(sessionFileRaw);
const rootFile = stripVerbose(rootFileRaw);
const configFile = stripVerbose(configFileRaw);
const approvedConfig = stripVerbose(approvedConfigRaw);

function fail(code, message) {
  process.stdout.write(`${JSON.stringify({ok: false, error: {code, message: redact(String(message))}})}\n`);
  process.exitCode = 1;
}

let store;
try {
  if (!sessionFile || !rootFile || !configFile || !sessionId || !agent || !command) {
    throw Object.assign(new Error('缺少上下文 worker 参数'), {code: 'config'});
  }
  const operation = JSON.parse(operationScope);
  const expectedSession = sessionId === 'default' ? rootFile
    : path.join(`${rootFile}.conversations`, `${sessionId}.sqlite`);
  if (!operation || operation.session !== sessionId || stripVerbose(operation.root) !== rootFile ||
    canonicalIdentity(sessionFile) !== operation.identity ||
    canonicalIdentity(rootFile) !== operation.rootIdentity ||
    sessionFile !== expectedSession || approvedConfig !== configFile) {
    throw Object.assign(new Error('上下文作用域校验失败'), {code: 'provider_config'});
  }
  const {profiles, active} = loadProfiles(configFile);
  ensure(Object.hasOwn(profiles, active), 'config', 'active 须引用已有 profile');
  const rootDb = new DatabaseSync(rootFile, {readOnly: true});
  const rootStore = {
    list(prefix) {
      return rootDb.prepare('SELECT value FROM records WHERE substr(key,1,?)=? ORDER BY key')
        .all(prefix.length, prefix).map(row => JSON.parse(row.value));
    },
  };
  const library = new AgentLibrary(rootStore, profiles);
  store = new Store(sessionFile);
  const savedConcurrency = store.get('conversation-concurrency');
  const maxConcurrency = Number.isInteger(savedConcurrency) && savedConcurrency >= 1 && savedConcurrency <= 8
    ? savedConcurrency : 3;
  const settingsForAgent = member => {
    const version = library.latest(member);
    if (!version) return undefined;
    ensure(Object.hasOwn(profiles, version.profile), 'agent_library',
      `Agent ${member} 引用的 profile 不存在: ${version.profile}`);
    return profiles[version.profile];
  };
  const application = new Application(store, profiles[active], {
    profiles, defaultProfile: active, maxConcurrency, settingsForAgent,
  });
  application.teamService.conversationConfig = true;
  application.teamService.agentLibrary = library;
  const document = JSON.parse(fs.readFileSync(configFile, 'utf8'));
  const harness = document?.harness_system_prompt;
  const configured = typeof harness === 'string' ? harness : harness?.prompt;
  application.teamService.harnessPrompt = configured && String(configured).trim()
    ? String(configured) : DEFAULT_HARNESS_SYSTEM_PROMPT;
  let result;
  if (command === 'context') {
    result = await application.teamService.previewContext(agent);
  } else if (command === 'compact') {
    const instructions = JSON.parse(instructionsJson);
    if (instructions !== null && instructions !== undefined && typeof instructions !== 'string') {
      throw Object.assign(new Error('压缩侧重点须为不超过4000字符的字符串'), {code: 'config'});
    }
    result = await application.teamService.compactAgent(agent, {
      ...(instructions === null || instructions === undefined ? {} : {instructions}),
    });
  } else if (command === 'usage') {
    result = await application.teamService.contextUsage();
  } else {
    throw Object.assign(new Error('未知上下文命令'), {code: 'config'});
  }
  rootDb.close();
  process.stdout.write(`${JSON.stringify({ok: true, result})}\n`);
} catch (error) {
  try { store?.close(); } catch { /* already closed */ }
  fail(typeof error?.code === 'string' && /^[a-z][a-z0-9_]{0,63}$/.test(error.code) ? error.code : 'config',
    error?.message ?? String(error));
} finally {
  try { store?.close(); } catch { /* already closed */ }
}
