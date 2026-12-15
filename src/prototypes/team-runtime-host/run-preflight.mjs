import {lstatSync, realpathSync} from 'node:fs';
import {basename, dirname, join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {ledgerTools} from '../../application/ledger-tools.mjs';
import {Runtime} from '../../application/runtime.mjs';
import {config, loadProfiles, redactValue, runStatus} from '../../infrastructure/config.mjs';
import {providerConfigEnv} from './provider-settings.mjs';

const fixtureSettings = workspace => config({provider_id: 'fixture', base_url: 'https://example.invalid/v1',
  api: 'openai-chat-completions', model: 'fixture-model', credential_ref: 'env:HARNESS_TEST_MISSING_KEY',
  system_prompt: 'fixture system', workspace, network: false, tools: [], timeout_ms: 100, max_output: 100});

const stripVerbose = value => typeof value === 'string' && value.startsWith('\\\\?\\') ? value.slice(4) : value;
const [fileRaw, agent, clock, task, operationScope, approvedConfigRaw] = process.argv.slice(2);
const file = stripVerbose(fileRaw);
const approvedConfig = stripVerbose(approvedConfigRaw);
const filename = operationScope === undefined ? process.env[providerConfigEnv] : approvedConfig;
const open = name => new DatabaseSync(name, {readOnly: true});
const read = db => key => {
  const row = db.prepare('SELECT value FROM records WHERE key=?').get(key);
  return row && JSON.parse(row.value);
};

function identity(file) {
  const stat = lstatSync(file, {bigint: true});
  if (!stat.isFile() || stat.nlink !== 1n || realpathSync(file) !== file) throw new Error('provider_config');
  return `${stat.dev}:${stat.ino}`;
}

// `roleModelSettings` 的候选实现：新格式记录自带 model，旧记录仍从 profiles[profile] 解析。
function roleModelSettings(base, role, profiles) {
  if (!base || !role) return base;
  const settings = role.model && typeof role.model === 'object' && !Array.isArray(role.model)
    ? role.model : profiles[role.profile];
  if (!settings) throw new Error('provider_config');
  const {name, model, api, provider_id, base_url, credential_ref, network} = settings;
  return {...base, model: name ?? model ?? base.model, api, provider_id, base_url, credential_ref,
    network: base.network && network};
}

function withSettings(callback) {
  if (operationScope !== undefined && !filename) throw new Error('provider_config');
  if (!filename) return callback(() => fixtureSettings(process.cwd()));
  const directory = dirname(file);
  const operation = operationScope === undefined ? undefined : JSON.parse(operationScope);
  const saved = operation ? operation.session !== 'default' : basename(directory).endsWith('.conversations');
  const catalogFile = operation ? stripVerbose(operation.root)
    : saved ? directory.slice(0, -'.conversations'.length) : file;
  if (operation) {
    const expected = saved ? join(`${catalogFile}.conversations`, `${operation.session}.sqlite`) : catalogFile;
    if (file !== expected || identity(file) !== operation.identity || identity(catalogFile) !== operation.rootIdentity ||
        realpathSync(filename) !== filename) throw new Error('provider_config');
  }
  const {profiles, active, presets} = loadProfiles(filename);
  const local = open(file);
  let catalog;
  try {
    catalog = saved ? open(catalogFile) : local;
    const get = read(local);
    const getCatalog = read(catalog);
    if (operation && (get('fixture:r5-sealed') !== undefined || getCatalog('fixture:r5-sealed') !== undefined ||
        (saved && !getCatalog(`conversation:${operation.session}`)))) throw new Error('provider_config');
    // Agent 库：catalog 里每个 id 的最新版本；库内 Agent 未绑定时作为运行时解析来源。
    const library = new Map();
    for (const row of catalog.prepare("SELECT value FROM records WHERE substr(key,1,14)='agent-library:'").all()) {
      let record;
      try { record = JSON.parse(row.value); } catch { continue; }
      if (typeof record.id !== 'string' || !Number.isSafeInteger(record.version)) continue;
      const prior = library.get(record.id);
      if (!prior || record.version > prior.version) library.set(record.id, record);
    }
    const legacy = Object.keys(presets).length === 0;
    const fallback = get('active-profile') || active;
    return callback(member => {
      // 会话层不再读取 `agent-role`：成员配置取 Agent 库里该 id 的最新版本（版本属于 harness 层）。
      const role = library.get(member);
      const inPreset = Object.hasOwn(presets, member) || (legacy && ['A', 'B', 'C'].includes(member));
      if (!inPreset && !library.has(member) && !role) throw Object.assign(new Error('unknown_member'), {code: 'unknown_member'});
      const preset = Object.hasOwn(presets, member) ? presets[member] : undefined;
      const roleProfile = role?.profile && Object.hasOwn(profiles, role.profile) ? role.profile : undefined;
      const profile = preset ?? roleProfile ?? fallback;
      const base = Object.hasOwn(profiles, profile) ? profiles[profile] : undefined;
      return roleModelSettings(base, role, profiles);
    });
  } finally {
    if (catalog && catalog !== local) catalog.close();
    local.close();
  }
}

function preflight() {
  return withSettings(settingsOf => {
    if (agent === '--statuses') return JSON.parse(clock).map(member => runStatus(settingsOf(member), false));
    const settings = settingsOf(agent);
    if (filename) {
      const status = runStatus(settings, false);
      if (status === 'missing_credential') return {error: 'missing_key', message: `Agent ${agent} 缺少服务端模型凭据`};
      if (status !== 'ready') return {error: 'network', message: `Agent ${agent} 的预设不可在线运行`};
    }
    const record = Runtime.prototype.session.call({store: {put() {}}}, settings);
    Object.assign(record, {actor: agent, teamRun: true, teamTaskId: JSON.parse(task), created_at: Number(clock)});
    return {session: redactValue(record), tools: ledgerTools(null, {actor: agent}).length};
  });
}

try {
  process.stdout.write(JSON.stringify(preflight()));
} catch (error) {
  const known = ['agent_library', 'not_found', 'unknown_member'].includes(error.code);
  process.stdout.write(JSON.stringify(known ? {error: error.code, message: error.message}
    : {error: 'network', message: `Agent ${agent} 的预设不可在线运行`}));
}
