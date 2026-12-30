// One-shot Pi context boundary: preview the real model context or run a manual
// compaction. Rust serves the HTTP routes and owns dispatch/permission rules;
// the Pi-specific projection/compaction and prompt rendering stay in the Node
// worker runtime, matching the Pi agent boundary.
import path from 'node:path';
import {lstatSync, realpathSync} from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import {Store} from '../../infrastructure/store.mjs';
import {loadProfiles, ensure, redact} from '../../infrastructure/config.mjs';
import {Ledger} from '../../infrastructure/ledger.mjs';
import {TeamContext} from '../../application/team-context.mjs';
import {workspaceTimeline} from './prompt-prefixes.mjs';
import {loadHarnessSystemPrompt, runtimePromptMessages} from './harness-system-prompt.mjs';
import {renameAgent} from './rename-agent.mjs';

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
  const versions = rootDb.prepare("SELECT value FROM records WHERE substr(key,1,14)='agent-library:' ORDER BY key");
  const library = {
    latest(id) {
      return versions.all().map(row => JSON.parse(row.value)).filter(record => record.id === id)
        .sort((left, right) => right.version - left.version)[0] ?? null;
    },
  };
  store = new Store(sessionFile);
  const settingsForAgent = member => {
    const version = library.latest(member);
    if (!version) return undefined;
    ensure(Object.hasOwn(profiles, version.profile), 'agent_library',
      `Agent ${member} 引用的 profile 不存在: ${version.profile}`);
    return profiles[version.profile];
  };
  const team = new TeamContext({store, ledger: new Ledger(store), settingsForAgent, library,
    harnessSnapshot: () => loadHarnessSystemPrompt(configFile)});
  let result;
  if (command === 'rename') {
    ensure(sessionId === 'default', 'permission', '仅可从 Agent 库修改 ID');
    const {id, sessions} = JSON.parse(instructionsJson);
    const files = Object.entries(sessions).map(([session, identity]) => {
      ensure(/^[0-9a-f-]{36}$/.test(session), 'config', '会话 ID 非法');
      const file = path.join(`${rootFile}.conversations`, `${session}.sqlite`);
      ensure(canonicalIdentity(file) === identity, 'conflict', '会话文件已变化');
      return file;
    });
    result = renameAgent(store.database, agent, id, files);
  } else if (command === 'context') {
    const workspace = JSON.parse(instructionsJson);
    result = await team.previewContext(agent, (changes, prefixes, profilePrompt) =>
      workspaceTimeline(changes).project(workspace, [...prefixes, ...runtimePromptMessages(profilePrompt)]));
  } else if (command === 'compact') {
    const instructions = JSON.parse(instructionsJson);
    if (instructions !== null && instructions !== undefined && typeof instructions !== 'string') {
      throw Object.assign(new Error('压缩侧重点须为不超过4000字符的字符串'), {code: 'config'});
    }
    result = await team.compactAgent(agent, {
      ...(instructions === null || instructions === undefined ? {} : {instructions}),
    });
  } else if (command === 'usage') {
    result = await team.contextUsage();
  } else {
    throw Object.assign(new Error('未知上下文命令'), {code: 'config'});
  }
  rootDb.close();
  process.stdout.write(`${JSON.stringify({ok: true, result})}\n`);
} catch (error) {
  try { store?.close(); } catch { /* already closed */ }
  fail(typeof error?.code === 'string' && /^[a-z][a-z0-9_]{0,63}$/.test(error.code) ? error.code : 'config',
    error?.providerDetail || error?.message || String(error));
} finally {
  try { store?.close(); } catch { /* already closed */ }
}
