#!/usr/bin/env node
/**
 * R6 切流前置门一键自查（P0–P7，只读）。
 *
 * 用法：
 *   node scripts/cutover-preflight.mjs \
 *     --db backend/data/harness.sqlite \
 *     --package tmp/cutover-package \
 *     --config configs/teamharness.cutover.json \
 *     --port 8765 [--json]
 *
 * 可选：
 *   --root <工程根>     默认是本脚本所在目录的上一级；副本/沙盒测试用
 *   --project <工程名>  默认按 --port 在 doc_project_startup/projects.json 中匹配
 *   --json              只向 stdout 输出结构化 JSON（便于归档）；人读信息不输出
 *
 * 退出码：0 = go:true；1 = go:false（存在 FAIL）；2 = 用法/内部错误。
 *
 * 只读保证：
 *   - 数据库一律用 `file:...?mode=ro&immutable=1` 打开，并设 PRAGMA query_only；
 *     不 checkpoint、不建表、不写任何库、不生成 -shm（immutable 打开不碰 WAL 文件）。
 *   - 不删除/移动/改权限任何文件；不写 projects.json、不读凭据内容（auth_tokens 只 stat）。
 *   - 不起停任何服务；只跑 lsof/ps/lsof-cwd、cargo --version、rustc --version。
 *   - 不联网，不调用 git。
 *
 * 口径提醒：
 *   - immutable=1 会忽略 -wal；库旁存在侧文件时，P1/P2 的结论只覆盖主文件，
 *     必须停机 checkpoint 后复跑才能定论（P3 会把这些库判 FAIL）。
 *   - P6 在进程内复核 manifest 与包内文件哈希；快照解包逐文件比对仍由
 *     scripts/verify-cutover-package.mjs 负责，切流前应另跑一次。
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import {fileURLToPath, pathToFileURL} from 'node:url';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_ROOT = path.resolve(SCRIPT_DIR, '..');
const PACKAGE_SCHEMA = 'teamharness.cutover-package/1';
const SIDECARS = ['-wal', '-shm', '-journal'];
const KNOWN_DISPATCH = ['pending', 'claimed', 'needs_check', 'finished', 'discarded'];
const BLOCKING_RUNS = ['running', 'pause_requested', 'cancel_requested'];
const QUIESCENT_RUNS = ['idle', 'ended', 'error', 'paused', 'cancelled', 'interrupted'];
const REQUIRED_TABLES = ['records', 'team_dispatch', 'ledger_agent_wait'];
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const RANK = {SKIP: 0, PASS: 1, WARN: 2, FAIL: 3};
const GATE_TITLES = {
  P0: '工程与配置',
  P1: '正式库与保存库',
  P2: '队列闸门',
  P3: 'WAL/SHM 侧文件',
  P4: '端口与进程归属',
  P5: '回退映射 entries',
  P6: '切流包',
  P7: '权限闸门文件',
};

const checks = [];
const notes = [];

function record(gate, label, status, detail, hint = '', data = undefined) {
  checks.push({gate, label, status, detail, hint, ...(data === undefined ? {} : {data})});
  return status;
}

function pass(gate, label, detail, data) {
  return record(gate, label, 'PASS', detail, '', data);
}

function fail(gate, label, detail, hint, data) {
  return record(gate, label, 'FAIL', detail, hint, data);
}

function warn(gate, label, detail, hint = '', data) {
  return record(gate, label, 'WARN', detail, hint, data);
}

function skip(gate, label, detail, data) {
  return record(gate, label, 'SKIP', detail, '', data);
}

function exists(file) {
  return fs.lstatSync(file, {throwIfNoEntry: false}) !== undefined;
}

function isFile(file) {
  return fs.lstatSync(file, {throwIfNoEntry: false})?.isFile() === true;
}

function shortDbId(id) {
  if (id === 'default') return 'default';
  const unregistered = id.startsWith('UNREGISTERED:');
  const raw = unregistered ? id.slice('UNREGISTERED:'.length) : id;
  return `${unregistered ? '未登记·' : ''}${raw.slice(0, 8)}`;
}

function rel(root, file) {
  const relative = path.relative(root, file);
  return relative && !relative.startsWith('..') && !path.isAbsolute(relative) ? relative : file;
}

function homeShort(file) {
  return file.startsWith(os.homedir()) ? `~${file.slice(os.homedir().length)}` : file;
}

function sha256File(file) {
  return createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function oneLine(text, limit = 220) {
  const compact = String(text).replace(/\s+/g, ' ').trim();
  return compact.length > limit ? `${compact.slice(0, limit - 1)}…` : compact;
}

function redactCommand(text) {
  return String(text).replace(
    /\b([A-Z0-9_]*(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL)[A-Z0-9_]*)=([^\s]+)/g,
    '$1=[REDACTED]',
  );
}

function sqliteUri(file) {
  return `${pathToFileURL(file).href}?mode=ro&immutable=1`;
}

// ---------------------------------------------------------------------------
// 参数

function usage(stream = process.stdout) {
  stream.write(`用法：node scripts/cutover-preflight.mjs \\
  --db backend/data/harness.sqlite \\
  --package tmp/cutover-package \\
  --config configs/teamharness.cutover.json \\
  --port 8765 [--json] [--root <工程根>] [--project <工程名>]

  --db       主库路径（相对 --root 解析；默认 backend/data/harness.sqlite）
  --package  切流包目录（相对 --root；默认 tmp/cutover-package）
  --config   待切配置（相对 --root；默认 configs/teamharness.json）
  --port     目标端口（省略时按工程配置或 8765）
  --project  launcher 工程名（省略时按端口匹配 doc_project_startup/projects.json）
  --json     仅输出结构化 JSON（stdout），退出码 0=go / 1=no-go / 2=用法错误
`);
}

function parseArgs(argv) {
  const opts = {root: DEFAULT_ROOT, db: null, package: null, config: null, port: null, project: null, json: false};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const take = () => {
      const value = argv[++i];
      if (value === undefined || value.startsWith('--')) throw new Error(`${arg} 需要一个参数`);
      return value;
    };
    if (arg === '--help' || arg === '-h') {
      usage();
      process.exit(0);
    } else if (arg === '--json') {
      opts.json = true;
    } else if (arg === '--root') {
      opts.root = take();
    } else if (arg.startsWith('--root=')) {
      opts.root = arg.slice('--root='.length);
    } else if (arg === '--db') {
      opts.db = take();
    } else if (arg.startsWith('--db=')) {
      opts.db = arg.slice('--db='.length);
    } else if (arg === '--package') {
      opts.package = take();
    } else if (arg.startsWith('--package=')) {
      opts.package = arg.slice('--package='.length);
    } else if (arg === '--config') {
      opts.config = take();
    } else if (arg.startsWith('--config=')) {
      opts.config = arg.slice('--config='.length);
    } else if (arg === '--port') {
      opts.port = Number(take());
    } else if (arg.startsWith('--port=')) {
      opts.port = Number(arg.slice('--port='.length));
    } else if (arg === '--project') {
      opts.project = take();
    } else if (arg.startsWith('--project=')) {
      opts.project = arg.slice('--project='.length);
    } else {
      throw new Error(`未知参数 ${arg}`);
    }
  }
  opts.root = path.resolve(opts.root);
  if (!fs.existsSync(opts.root) || !fs.statSync(opts.root).isDirectory()) {
    throw new Error(`工程根不是目录：${opts.root}`);
  }
  opts.root = fs.realpathSync(opts.root);
  const resolve = (value, fallback) => path.resolve(opts.root, value ?? fallback);
  opts.dbAbs = resolve(opts.db, 'backend/data/harness.sqlite');
  opts.packageAbs = resolve(opts.package, 'tmp/cutover-package');
  opts.configAbs = resolve(opts.config, 'configs/teamharness.json');
  if (opts.port !== null && (!Number.isInteger(opts.port) || opts.port < 1 || opts.port > 65535)) {
    throw new Error(`非法端口：${opts.port}`);
  }
  return opts;
}

// ---------------------------------------------------------------------------
// 通用只读工具

async function loadSqlite() {
  return import('node:sqlite');
}

function withDb(Sqlite, file, work) {
  let db = null;
  try {
    db = new Sqlite.DatabaseSync(sqliteUri(file), {readOnly: true});
    db.exec('PRAGMA query_only=ON');
    return work(db);
  } finally {
    try {
      db?.close();
    } catch {
      /* 关闭失败不影响只读结论 */
    }
  }
}

function tableNames(db) {
  return new Set(db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((row) => row.name));
}

function integrity(db) {
  const rows = db.prepare('PRAGMA integrity_check').all();
  const values = rows.map((row) => Object.values(row)[0]);
  return values.length === 1 && values[0] === 'ok' ? 'ok' : values.join('; ');
}

function sh(command, args, timeout = 15000) {
  return spawnSync(command, args, {encoding: 'utf8', timeout});
}

function listeners(port) {
  const candidates = ['/usr/sbin/lsof', 'lsof'];
  let lastError = '';
  for (const candidate of candidates) {
    const result = sh(candidate, ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-Fp']);
    if (result.error) {
      lastError = result.error.message;
      continue;
    }
    if (result.status === 0) {
      return [...new Set(result.stdout.split('\n').filter((line) => line.startsWith('p'))
        .map((line) => Number(line.slice(1))).filter(Number.isInteger))];
    }
    if (result.status === 1 && !result.stdout.trim()) return [];
    lastError = (result.stderr || `lsof 退出码 ${result.status}`).trim();
  }
  throw new Error(lastError || '无法执行 lsof');
}

function processInfo(pid) {
  const result = sh('/bin/ps', ['-p', String(pid), '-o', 'lstart=', '-o', 'command=']);
  const text = result.stdout.trim();
  if (result.status !== 0 || !text) return null;
  const parts = text.split(/\s+/);
  if (parts.length < 6) return null;
  const birth = parts.slice(0, 5).join(' ');
  const command = parts.slice(5).join(' ');
  const cwdResult = sh('/usr/sbin/lsof', ['-a', '-p', String(pid), '-d', 'cwd', '-Fn']);
  const cwd = cwdResult.stdout.split('\n').find((line) => line.startsWith('n'))?.slice(1) || '';
  const pgidResult = sh('/bin/ps', ['-p', String(pid), '-o', 'pgid=']);
  const pgid = Number(pgidResult.stdout.trim()) || null;
  return {pid, birth, command, cwd, pgid};
}

function normalizeCommand(text) {
  return String(text || '').replace(/\s+/g, ' ').trim();
}

function shellTokens(command) {
  return (String(command).match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g) || [])
    .map((token) => token.replace(/^["']|["']$/g, ''));
}

function processAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

function readProjects(root) {
  const file = path.join(root, 'doc_project_startup', 'projects.json');
  try {
    const document = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!document || typeof document.projects !== 'object' || Array.isArray(document.projects)) {
      throw new Error('projects 字段不是对象');
    }
    return {ok: true, file, document};
  } catch (error) {
    return {ok: false, file, error: error.message};
  }
}

function projectRoot(root, project) {
  const declared = project.path;
  return declared ? path.resolve(root, declared) : path.resolve(root, project.name);
}

// 复刻 launcher.py 的 owned()：cwd 在工程根内 + 命令 token 命中 entries。
function launcherOwned(info, root, project) {
  if (!info?.cwd) return {owned: false, matched: null};
  const cwd = path.resolve(info.cwd);
  const projectDir = projectRoot(root, project);
  try {
    if (path.relative(projectDir, cwd).startsWith('..')) return {owned: false, matched: null};
  } catch {
    return {owned: false, matched: null};
  }
  const tokens = shellTokens(info.command);
  for (const entry of project.entries ?? []) {
    const target = path.resolve(projectDir, entry);
    for (const token of tokens) {
      if (path.resolve(cwd, token) === target) return {owned: true, matched: entry};
    }
    const joined = tokens.join(' ');
    if (joined.includes(entry) && cwd === path.resolve(projectDir, project.cwd ?? '.')) {
      return {owned: true, matched: entry};
    }
  }
  return {owned: false, matched: null};
}

function stateFiles(root) {
  const directory = path.join(root, 'doc_project_startup', 'runtime');
  if (!exists(directory) || !fs.statSync(directory).isDirectory()) return [];
  return fs.readdirSync(directory)
    .map((name) => ({project: name, file: path.join(directory, name, 'state.json')}))
    .filter((item) => isFile(item.file));
}

function classifyProcess(info) {
  const tokens = shellTokens(info?.command || '');
  const basenames = tokens.map((token) => path.basename(token));
  if (basenames.some((name) => name === 'teamharness-r5-sealed-api') ||
      tokens.includes('serve-operations') ||
      basenames.some((name) => /^teamharness-[a-z0-9-]+$/.test(name) && name !== 'teamharness')) {
    return 'rust';
  }
  if (tokens.some((token) => /(?:^|\/)src\/interfaces\/cli\/main\.mjs$/.test(token)) ||
      tokens.some((token) => /\.(?:mjs|cjs|js)$/.test(token)) ||
      basenames.includes('node')) {
    return 'node';
  }
  return 'unknown';
}

// ---------------------------------------------------------------------------
// P0 工程与配置

async function checkP0(opts, configModule) {
  let document = null;
  let parseError = null;
  try {
    document = JSON.parse(fs.readFileSync(opts.configAbs, 'utf8'));
  } catch (error) {
    parseError = error.message;
  }
  if (!document) {
    fail('P0', '配置', `无法解析 ${rel(opts.root, opts.configAbs)}：${oneLine(parseError)}`,
      '先修正 JSON；配置不合法不得进入切流。', {path: opts.configAbs, error: parseError});
    skip('P0', 'active profile', '配置不可解析，跳过 profile 校验');
    return null;
  }
  if (!document.active || typeof document.profiles !== 'object' || !document.profiles?.[document.active]) {
    fail('P0', '配置', `active=${JSON.stringify(document.active)} 未指向 profiles 中的条目`,
      '把 active 指向一个已定义的 profile；保存会话按 profile 名解析。',
      {path: opts.configAbs, active: document.active});
    skip('P0', 'active profile', 'active 无效，跳过 profile 校验');
    return null;
  }
  pass('P0', '配置', `${rel(opts.root, opts.configAbs)} 可解析；active=${document.active}；profiles=${Object.keys(document.profiles).length} 个`,
    {path: opts.configAbs, active: document.active, profiles: Object.keys(document.profiles)});

  const activeName = document.active;
  const profile = document.profiles[activeName];
  const credential = typeof profile.credential_ref === 'string' ? profile.credential_ref : '';
  const reference = credential.startsWith('env:')
    ? {form: 'env', name: credential.slice(4)}
    : credential.startsWith('auth_tokens:')
      ? {form: 'auth_tokens', name: credential.slice('auth_tokens:'.length)}
      : {form: 'unknown', name: credential};
  const network = profile.network;
  const networkText = network === true ? 'true（允许出网）' : network === false ? 'false（离线）' : `非布尔(${JSON.stringify(network)})`;
  const refText = reference.form === 'unknown'
    ? '不是 env:/auth_tokens: 引用形式（值已隐去）'
    : `${reference.form} 引用名“${reference.name}”（未读取值）`;

  let validated = null;
  let validationError = null;
  if (configModule) {
    try {
      validated = configModule.loadConfig(opts.configAbs);
    } catch (error) {
      validationError = error;
    }
  }
  if (validationError) {
    fail('P0', 'active profile', `应用侧配置校验失败 [${validationError.code ?? 'error'}]：${oneLine(validationError.message)}`,
      '按错误码修正配置；本项不是 dry-start，但字段级校验失败时服务必拒启。',
      {profile: activeName, code: validationError.code ?? null, error: validationError.message, network, credentialForm: reference.form});
  } else if (validated) {
    pass('P0', 'active profile', `${activeName} 通过应用侧 config() 校验；network=${networkText}；凭据=${refText}；workspace=${homeShort(validated.workspace)}`,
      {profile: activeName, network, credentialForm: reference.form, credentialName: reference.name, workspace: validated.workspace});
  } else {
    const reasons = [];
    if (typeof profile.base_url !== 'string' || !/^https:\/\//.test(profile.base_url)) reasons.push('base_url 非 HTTPS');
    if (profile.api !== 'openai-chat-completions') reasons.push('api 不是 openai-chat-completions');
    if (typeof profile.model !== 'string' || !profile.model) reasons.push('model 缺失');
    if (reference.form === 'unknown') reasons.push('credential_ref 不是 env:NAME / auth_tokens:NAME');
    if (typeof network !== 'boolean') reasons.push('network 非布尔');
    if (reasons.length) {
      fail('P0', 'active profile', `${activeName} 静态字段不合格：${reasons.join('；')}`,
        '修正 profile 字段；无法调用 src/infrastructure/config.mjs，仅做了静态检查。',
        {profile: activeName, reasons, network, credentialForm: reference.form});
    } else {
      warn('P0', 'active profile', `${activeName} 静态字段合格（network=${networkText}；凭据=${refText}）；未加载应用侧校验模块`,
        '确认 src/infrastructure/config.mjs 存在，以便下次做字段级校验。',
        {profile: activeName, network, credentialForm: reference.form});
    }
  }
  if (network === false) {
    warn('P0', 'network', `active profile network=false，离线；若按 S6 起 Rust 且带 --pi-node，须 active 为 ready profile`,
      '切流前由老板裁定 active/配置方案（runbook P8）；不要用离线 profile 直接切。', {profile: activeName, network});
  }

  return {document, activeName, profile, network, reference};
}

function checkToolchain() {
  const tools = [];
  for (const [candidate, args, label] of [
    [process.env.CARGO, ['--version'], 'cargo'],
    ['cargo', ['--version'], 'cargo'],
    [path.join(os.homedir(), '.cargo', 'bin', 'cargo'), ['--version'], 'cargo'],
  ]) {
    if (!candidate) continue;
    const result = sh(candidate, args);
    if (result.status === 0 && result.stdout.trim()) {
      tools.push({name: label, path: candidate, version: result.stdout.trim()});
      break;
    }
  }
  for (const [candidate, args, label] of [
    [process.env.RUSTC, ['--version'], 'rustc'],
    ['rustc', ['--version'], 'rustc'],
    [path.join(os.homedir(), '.cargo', 'bin', 'rustc'), ['--version'], 'rustc'],
  ]) {
    if (!candidate) continue;
    const result = sh(candidate, args);
    if (result.status === 0 && result.stdout.trim()) {
      tools.push({name: label, path: candidate, version: result.stdout.trim()});
      break;
    }
  }
  const cargo = tools.find((tool) => tool.name === 'cargo');
  const rustc = tools.find((tool) => tool.name === 'rustc');
  if (!cargo || !rustc) {
    fail('P0', 'cargo/rustc', `工具链不可查：cargo=${cargo ? '有' : '缺'}，rustc=${rustc ? '有' : '缺'}`,
      '切流构建需要 cargo/rustc；安装工具链或设置 $CARGO/$RUSTC 后复跑。', {tools});
    return;
  }
  const versionNumber = (text) => /\d+\.\d+\.\d+/.exec(text)?.[0] ?? text;
  const sameVersion = versionNumber(cargo.version) === versionNumber(rustc.version);
  if (sameVersion) {
    pass('P0', 'cargo/rustc', `${cargo.version}；${rustc.version}（路径 ${homeShort(cargo.path)}）`, {tools});
  } else {
    warn('P0', 'cargo/rustc', `${cargo.version}；${rustc.version}（版本不一致）`,
      '确认 cargo/rustc 来自同一 toolchain，避免构建产物不可复现。', {tools});
  }
}

// ---------------------------------------------------------------------------
// P1 正式库与保存库

function checkP1(Sqlite, opts) {
  const main = opts.dbAbs;
  const directory = `${main}.conversations`;
  const databases = [{id: 'default', file: main}];
  let mainStat = null;

  if (!exists(main)) {
    fail('P1', '主库路径', `主库不存在：${rel(opts.root, main)}`,
      '核对 --db 是否指向正式库；路径拼错不得继续。', {path: main});
  } else {
    mainStat = fs.lstatSync(main, {bigint: true});
    const real = fs.realpathSync(main);
    const problems = [];
    if (!mainStat.isFile()) problems.push('不是普通文件');
    if (mainStat.nlink !== 1n) problems.push(`nlink=${mainStat.nlink}（要求 1）`);
    if (real !== main) problems.push(`实际路径是 ${real}（要求原址）`);
    try {
      fs.accessSync(main, fs.constants.R_OK);
    } catch {
      problems.push('不可读');
    }
    if (problems.length) {
      fail('P1', '主库路径', `${rel(opts.root, main)} 不合格：${problems.join('；')}`,
        '主库须为原址普通文件、nlink=1、可读；恢复原路径/去链接后再切。',
        {path: main, real, nlink: String(mainStat.nlink)});
    } else {
      pass('P1', '主库路径', `${rel(opts.root, main)} 原址普通文件，nlink=1，可读（${mainStat.size} B）`,
        {path: main, size: String(mainStat.size), nlink: String(mainStat.nlink)});
    }
  }

  if (!exists(directory)) {
    fail('P1', '保存库目录', `缺少 ${rel(opts.root, directory)}/`,
      'Rust 启动要求主库旁存在同名 .conversations 目录；缺目录会报 sealed_store 误导性错误。',
      {path: directory});
    return databases;
  }
  const directoryStat = fs.lstatSync(directory);
  if (!directoryStat.isDirectory() || fs.realpathSync(directory) !== directory) {
    fail('P1', '保存库目录', `${rel(opts.root, directory)} 不是原址目录（目录或链接身份不符）`,
      '恢复为工程根内的普通目录；不要用符号链接代替。', {path: directory});
    return databases;
  }
  pass('P1', '保存库目录', `${rel(opts.root, directory)}/ 存在且为原址目录`, {path: directory});

  const actual = fs.readdirSync(directory)
    .filter((name) => /\.sqlite(?:$|[-.])/i.test(name))
    .sort();
  const building = actual.filter((name) => /\.building$/i.test(name));
  const sqliteFiles = actual.filter((name) => /\.sqlite$/i.test(name));
  const unknown = actual.filter((name) => !/\.sqlite$/i.test(name) && !/\.building$/i.test(name) &&
    !SIDECARS.some((suffix) => name.endsWith(suffix)));

  const mainSidecars = SIDECARS.filter((suffix) => exists(main + suffix));
  let catalog = null;
  if (!mainStat) {
    skip('P1', 'catalog', '主库不可用，无法读取 conversation catalog');
  } else {
    try {
      catalog = withDb(Sqlite, main, (db) => db.prepare(`SELECT substr(key,14) AS id,
        json_extract(value,'$.id') AS record_id FROM records
        WHERE substr(key,1,13)='conversation:' ORDER BY key`).all());
    } catch (error) {
      fail('P1', 'catalog', `读取 catalog 失败：${oneLine(error.message)}`,
        '主库 records 不可读；先核库完整性，未查明前不得切流。', {error: error.message});
    }
  }

  if (catalog) {
    const expected = [];
    const badCatalog = [];
    for (const row of catalog) {
      if (!UUID.test(row.id) || row.id !== row.record_id) {
        badCatalog.push(`${row.id}（record_id=${row.record_id ?? 'null'}）`);
      } else {
        expected.push(`${row.id}.sqlite`);
      }
    }
    expected.sort();
    const missing = expected.filter((name) => !sqliteFiles.includes(name));
    const orphans = sqliteFiles.filter((name) => !expected.includes(name));
    const problems = [];
    if (badCatalog.length) problems.push(`catalog 行 ID 不匹配: ${badCatalog.join(', ')}`);
    if (missing.length) problems.push(`登记但缺文件: ${missing.join(', ')}`);
    if (orphans.length) problems.push(`未登记文件: ${orphans.join(', ')}`);
    if (building.length) problems.push(`存在 .building: ${building.join(', ')}`);
    if (unknown.length) problems.push(`非 sqlite 文件: ${unknown.join(', ')}`);
    if (problems.length) {
      const caveat = mainSidecars.length
        ? `；主文件口径（${mainSidecars.join('/')} 未合并），可能是 WAL 未合并造成的假阳性`
        : '';
      const catalogDetail = `${catalog.length} 个登记会话 / ${sqliteFiles.length} 个 .sqlite${caveat}；${problems.join('；')}`;
      const catalogData = {catalogCount: catalog.length, sqliteCount: sqliteFiles.length, expected, missing, orphans,
        building, unknown, mainSidecars};
      if (mainSidecars.length) {
        // 有侧文件时 immutable 读不到 WAL，catalog 差异多为暂态
        warn('P1', 'catalog', catalogDetail,
          '主库旁有侧文件，结论仅覆盖主文件：先停写者 checkpoint（P3）后复跑；复跑仍有差异才核对来源（预检不删任何文件）。',
          catalogData);
      } else {
        fail('P1', 'catalog', catalogDetail,
          'catalog 与目录必须一一对应。未登记文件先核对来源（可能来自 cp 热库/旧副本），确认后再决定删除或补登记；预检不删任何文件。',
          catalogData);
      }
    } else {
      const caveat = mainSidecars.length ? `；主文件口径（${mainSidecars.join('/')} 未合并）` : '';
      pass('P1', 'catalog', `${catalog.length} 个登记会话与 ${sqliteFiles.length} 个 .sqlite 一一对应，无 orphan/.building${caveat}`,
        {catalogCount: catalog.length, sqliteCount: sqliteFiles.length, expected, mainSidecars});
    }
    for (const name of sqliteFiles) {
      const id = name.replace(/\.sqlite$/, '');
      databases.push({id: catalog.some((row) => row.id === id) ? id : `UNREGISTERED:${id}`, file: path.join(directory, name)});
    }
  } else if (mainStat) {
    for (const name of sqliteFiles) {
      databases.push({id: `UNREGISTERED:${name.replace(/\.sqlite$/, '')}`, file: path.join(directory, name)});
    }
  }

  // 逐库 integrity_check（immutable 只读）
  for (const database of databases) {
    const label = `库·${shortDbId(database.id)}`;
    if (!exists(database.file)) {
      fail('P1', label, `文件不存在：${rel(opts.root, database.file)}`,
        '先补齐主库/保存库文件；缺库不得切流。', {path: database.file});
      continue;
    }
    const sidecars = SIDECARS.filter((suffix) => exists(database.file + suffix));
    try {
      const info = withDb(Sqlite, database.file, (db) => {
        const tables = tableNames(db);
        return {integrity: integrity(db), tables: tables.size, missingTables: REQUIRED_TABLES.filter((name) => !tables.has(name))};
      });
      const caveat = sidecars.length ? `；旁有 ${sidecars.join('/')}，immutable=1 不读 WAL，结论仅覆盖主文件` : '';
      if (info.integrity !== 'ok') {
        fail('P1', label, `integrity_check=${oneLine(info.integrity)}${caveat}`,
          '库文件损坏：先停写者、保留原文件并评估备份恢复；不得在损坏库上切流。',
          {path: database.file, ...info, sidecars});
      } else if (info.missingTables.length) {
        const missingDetail = `integrity=ok 但缺表 ${info.missingTables.join(',')}（共 ${info.tables} 表）${caveat}`;
        const missingData = {path: database.file, ...info, sidecars};
        if (sidecars.length) {
          warn('P1', label, missingDetail,
            '旁有侧文件、WAL 未合并，缺表极可能是假阳性：先停写者 checkpoint 后复跑；复跑仍缺表才按空库/损坏副本处置。',
            missingData);
        } else {
          fail('P1', label, missingDetail,
            '空库/非本工程库或损坏副本：核对来源，不能当作可用保存库。',
            missingData);
        }
      } else {
        pass('P1', label, `integrity=ok；${info.tables} 张表${caveat}`,
          {path: database.file, ...info, sidecars});
      }
    } catch (error) {
      fail('P1', label, `immutable 只读打开/检查失败：${oneLine(error.message)}`,
        '确认文件是 SQLite 库且未损坏；不要用普通只读连接替代（会在 WAL 库旁建 -shm）。',
        {path: database.file, error: error.message});
    }
  }
  return databases;
}

// ---------------------------------------------------------------------------
// P2 队列闸门

function checkP2(Sqlite, opts, databases) {
  for (const database of databases) {
    const label = `队列·${shortDbId(database.id)}`;
    if (!exists(database.file)) {
      skip('P2', label, '库文件不存在，P1 已判失败，队列无法核对');
      continue;
    }
    const dbSidecars = SIDECARS.filter((suffix) => exists(database.file + suffix));
    let outcome = null;
    let error = null;
    try {
      outcome = withDb(Sqlite, database.file, (db) => {
        const tables = tableNames(db);
        if (!REQUIRED_TABLES.every((name) => tables.has(name))) {
          return {noTables: true, tables: [...tables].length};
        }
        const dispatchRows = db.prepare(`SELECT id, generation, agent, status, claimant_pid, session_id
          FROM team_dispatch ORDER BY id`).all();
        const dispatch = {};
        for (const row of dispatchRows) dispatch[row.status] = (dispatch[row.status] ?? 0) + 1;
        const dispatchUnrecognized = dispatchRows.filter((row) => !KNOWN_DISPATCH.includes(row.status));
        const dispatchBlocking = dispatchRows.filter((row) => ['pending', 'claimed', 'needs_check'].includes(row.status));

        const sessions = db.prepare(`SELECT key, json_extract(value,'$.status') AS status,
          json_type(value,'$.pendingTools') AS pending_type,
          json_array_length(value,'$.pendingTools') AS pending_count
          FROM records WHERE substr(key,1,8)='session:' ORDER BY key`).all();
        const runs = {};
        for (const row of sessions) runs[row.status ?? 'null'] = (runs[row.status ?? 'null'] ?? 0) + 1;
        const runBlocking = sessions.filter((row) => BLOCKING_RUNS.includes(row.status));
        const runUnrecognized = sessions.filter((row) =>
          !BLOCKING_RUNS.includes(row.status) && !QUIESCENT_RUNS.includes(row.status));
        const pendingTools = sessions.filter((row) => row.pending_type !== 'array' || (row.pending_count ?? 0) > 0);

        const waitRows = db.prepare(`SELECT team_id, agent, kind, ref_id, deadline
          FROM ledger_agent_wait ORDER BY agent, kind, ref_id`).all();
        return {noTables: false, tables: tables.size, dispatchRows, dispatchUnrecognized, dispatchBlocking,
          sessions, runs, runBlocking, runUnrecognized, pendingTools, waitRows};
      });
    } catch (caught) {
      error = caught;
    }
    if (error) {
      fail('P2', label, `队列查询失败：${oneLine(error.message)}`,
        '主库/保存库必须可读；先用 P1 修库，队列未核对不得切流。', {path: database.file, error: error.message});
      continue;
    }
    if (outcome.noTables) {
      skip('P2', label, `库只有 ${outcome.tables} 张表，无 team_dispatch/records/ledger_agent_wait；队列不可核对（P1 已判失败）`);
      continue;
    }
    const dispatchCount = (status) => outcome.dispatchRows.filter((row) => row.status === status).length;
    const summary = `dispatch pending/claimed/needs_check/unrecognized=${dispatchCount('pending')}/${dispatchCount('claimed')}/${dispatchCount('needs_check')}/${outcome.dispatchUnrecognized.length}` +
      `；runs running/pause/cancel/unrecognized=${outcome.runBlocking.filter((row) => row.status === 'running').length}/${outcome.runBlocking.filter((row) => row.status === 'pause_requested').length}/${outcome.runBlocking.filter((row) => row.status === 'cancel_requested').length}/${outcome.runUnrecognized.length}` +
      `；pendingTools=${outcome.pendingTools.length}；wait=${outcome.waitRows.length}`;
    const blockers = [];
    if (outcome.dispatchBlocking.length) blockers.push(`${outcome.dispatchBlocking.length} 条非终结派发`);
    if (outcome.dispatchUnrecognized.length) blockers.push(`${outcome.dispatchUnrecognized.length} 条无法识别的 dispatch.status`);
    if (outcome.runBlocking.length) blockers.push(`${outcome.runBlocking.length} 个未静默运行`);
    if (outcome.runUnrecognized.length) blockers.push(`${outcome.runUnrecognized.length} 个未知 run.status`);
    if (outcome.pendingTools.length) blockers.push(`${outcome.pendingTools.length} 个会话有 pendingTools`);
    if (outcome.waitRows.length) blockers.push(`${outcome.waitRows.length} 条 Agent wait`);
    const walCaveat = dbSidecars.length
      ? `；主文件口径（${dbSidecars.join('/')} 未合并，可能为旧状态）`
      : '';
    if (blockers.length) {
      const rows = [
        ...outcome.dispatchBlocking.slice(0, 8).map((row) =>
          `#${row.id}/${row.agent}/${row.status}${row.claimant_pid ? `(pid=${row.claimant_pid}${processAlive(row.claimant_pid) ? '·存活' : '·已退出'})` : ''}`),
        ...outcome.dispatchUnrecognized.slice(0, 4).map((row) => `#${row.id}/${row.agent}/?${row.status}`),
        ...outcome.runBlocking.slice(0, 6).map((row) => `session ${String(row.key).slice(8, 16)}=${row.status}`),
        ...outcome.runUnrecognized.slice(0, 4).map((row) => `session ${String(row.key).slice(8, 16)}=?${row.status}`),
        ...outcome.pendingTools.slice(0, 6).map((row) => `session ${String(row.key).slice(8, 16)} pendingTools=${row.pending_count ?? '非数组'}`),
        ...outcome.waitRows.slice(0, 6).map((row) => `${row.agent}/${row.kind}/${row.ref_id}@${row.deadline}`),
      ];
      const more = [
        outcome.dispatchBlocking.length > 8 ? `+${outcome.dispatchBlocking.length - 8} 派发行` : '',
        outcome.runBlocking.length > 6 ? `+${outcome.runBlocking.length - 6} 运行` : '',
        outcome.pendingTools.length > 6 ? `+${outcome.pendingTools.length - 6} pendingTools` : '',
        outcome.waitRows.length > 6 ? `+${outcome.waitRows.length - 6} wait` : '',
      ].filter(Boolean).join('，');
      const detail = `${summary}${walCaveat}；${rows.join('，')}${more ? `（${more}）` : ''}`;
      const data = {path: database.file, summary, blockers, dispatch: outcome.dispatchRows, runs: outcome.sessions,
        pendingTools: outcome.pendingTools, wait: outcome.waitRows, sidecars: dbSidecars};
      if (dbSidecars.length) {
        // 有侧文件时 immutable=1 读不到 WAL：此处的“非零”极可能是旧状态，不能当阻断
        warn('P2', label, detail,
          '库旁有侧文件，结论仅覆盖主文件、可能是旧状态：先停写者 wal_checkpoint(TRUNCATE) 并清 0 字节侧文件后复跑；复跑仍非零才按行处置（pending 会被 Node serve 重放，claimed 先核对 claimant_pid，needs_check/wait 人工核对）。',
          data);
        continue;
      }
      fail('P2', label, detail,
        '任一非零即停：pending 不能靠启动探测（Node serve 会重放），claimed 先核对 claimant_pid，needs_check/wait 人工核对后再切。',
        data);
    } else {
      pass('P2', label, `${summary}${walCaveat}`, {path: database.file, summary, counts: {
        dispatch: Object.fromEntries(KNOWN_DISPATCH.map((status) => [status, dispatchCount(status)])),
        runs: outcome.runs, pendingTools: 0, wait: 0,
      }});
    }
  }
}

// ---------------------------------------------------------------------------
// P3 WAL/SHM

function checkP3(opts, databases) {
  const sidecars = [];
  const seen = new Set();
  for (const database of databases) {
    for (const suffix of SIDECARS) {
      const file = database.file + suffix;
      if (!isFile(file) || seen.has(file)) continue;
      seen.add(file);
      const stat = fs.statSync(file);
      sidecars.push({db: database.dbLabel ?? database.id, path: file, suffix, bytes: stat.size,
        mtime: stat.mtime.toISOString()});
    }
  }
  // 库已不在、但侧文件残留（或侧文件指向不存在的库）
  const directory = `${opts.dbAbs}.conversations`;
  if (exists(directory) && fs.statSync(directory).isDirectory()) {
    for (const name of fs.readdirSync(directory)) {
      const suffix = SIDECARS.find((item) => name.endsWith(item));
      if (!suffix) continue;
      const file = path.join(directory, name);
      if (seen.has(file) || !isFile(file)) continue;
      seen.add(file);
      const stat = fs.statSync(file);
      sidecars.push({db: name.slice(0, -suffix.length), path: file, suffix, bytes: stat.size,
        mtime: stat.mtime.toISOString(), orphan: true});
    }
  }
  if (sidecars.length) {
    const summary = sidecars.slice(0, 6).map((item) =>
      `${rel(opts.root, item.path)}(${item.bytes}B)`).join('；');
    fail('P3', '侧文件', `${sidecars.length} 个 -wal/-shm/-journal：${summary}${sidecars.length > 6 ? `；+${sidecars.length - 6} 个` : ''}`,
      '先停旧写者；逐库 sqlite3 "$db" \'PRAGMA wal_checkpoint(TRUNCATE);\'（期望 0|0|0），确认无进程持有后只删 0 字节侧文件；预检不删除、不 checkpoint。',
      {sidecars, count: sidecars.length});
  } else {
    pass('P3', '侧文件', `${databases.length} 个库旁均无 -wal/-shm/-journal`, {count: 0});
  }
}

// ---------------------------------------------------------------------------
// P4 端口与进程归属

function checkP4(opts, projects) {
  let pids = [];
  let lsofError = null;
  try {
    pids = listeners(opts.port);
  } catch (error) {
    lsofError = error;
  }
  if (lsofError) {
    fail('P4', `端口 ${opts.port}`, `lsof 无法执行：${oneLine(lsofError.message)}`,
      '确认 /usr/sbin/lsof 可用；无法核对端口时不得切流。', {port: opts.port, error: lsofError.message});
    return;
  }
  if (pids.length === 0) {
    pass('P4', `端口 ${opts.port}`, `无监听，端口空闲（切流停旧后应如此）`, {port: opts.port, listeners: []});
    return;
  }
  if (pids.length > 1) {
    fail('P4', `端口 ${opts.port}`, `${pids.length} 个监听者：${pids.join(', ')}；要求恰 1 个`,
      '先查清每个 PID 归属，禁止按端口批量 kill；双实例即停。', {port: opts.port, listeners: pids});
    return;
  }

  const pid = pids[0];
  const info = processInfo(pid);
  const records = stateFiles(opts.root);
  const stateProblems = [];
  let claimed = null;
  let stale = null;
  for (const item of records) {
    let record;
    try {
      record = JSON.parse(fs.readFileSync(item.file, 'utf8'));
    } catch (error) {
      stateProblems.push(`${item.project}/state.json 不可解析（${oneLine(error.message)}）`);
      continue;
    }
    if (record?.pid !== pid) continue;
    const same = Boolean(info?.cwd && record.cwd) &&
      normalizeCommand(record.birth) === normalizeCommand(info.birth) &&
      normalizeCommand(record.command) === normalizeCommand(info.command) &&
      path.resolve(record.cwd) === path.resolve(info.cwd);
    if (same) {
      claimed = {project: item.project, record, file: item.file};
    } else {
      stale = {project: item.project, record, file: item.file};
    }
  }
  if (stateProblems.length) {
    warn('P4', 'launcher state', stateProblems.join('；'),
      'state.json 损坏时 launcher 无法核验 PID 归属；先修复/重建该文件。', {problems: stateProblems});
  }
  if (!info) {
    fail('P4', `端口 ${opts.port}`, `监听者 PID ${pid} 存在，但 ps 读不到进程信息`,
      '确认权限；无法核验归属时不得停/切，禁止按端口 kill。', {port: opts.port, pid});
    return;
  }
  const type = classifyProcess(info);
  const typeText = type === 'node' ? '旧 Node' : type === 'rust' ? 'Rust' : '未知';
  const base = `PID ${pid} ${typeText}；start=${info.birth}；pgid=${info.pgid}；cwd=${homeShort(info.cwd || '(读不到)')}；cmd=${oneLine(redactCommand(info.command), 120)}`;
  if (stale) {
    fail('P4', `端口 ${opts.port}`, `state.json 记录 PID ${pid}（${stale.project}）但进程身份不一致：${base}`,
      'PID 复用/旧记录：launcher 不会认领该进程，禁止按端口 kill；先清理运行态并查归属。',
      {port: opts.port, pid, type, info, stale: stale.project});
    return;
  }
  if (!claimed) {
    fail('P4', `端口 ${opts.port}`, `监听者未在 launcher state.json 登记：${base}`,
      '不得按端口 kill。先查进程来源与启动方式；无法确认归属即停。',
      {port: opts.port, pid, type, info, claimed: false});
    return;
  }

  const project = projects.ok ? projects.document.projects?.[claimed.project] : null;
  if (!project) {
    warn('P4', `端口 ${opts.port}`, `state.json 认领（${claimed.project}），但 projects.json 不可读/无此工程：${base}`,
      '先修复 doc_project_startup/projects.json；没有工程配置就无法核验 entries 归属。',
      {port: opts.port, pid, type, info, claimed: claimed.project});
    return;
  }
  if (project.port !== opts.port) {
    fail('P4', `端口 ${opts.port}`, `state.json 工程 ${claimed.project} 配置端口 ${project.port}，与监听端口 ${opts.port} 不符：${base}`,
      'state 与端口配置不一致；先核 launcher 配置，禁止按端口 kill。',
      {port: opts.port, pid, type, info, projectPort: project.port});
    return;
  }
  const owned = launcherOwned(info, opts.root, {name: claimed.project, ...project});
  if (!owned.owned) {
    fail('P4', `端口 ${opts.port}`, `state.json 认领但命令 token 不命中 entries：${base}`,
      'launcher 会判“被非本工程进程占用”，status/stop 均会拒绝；先按 P5 修正 entries，禁止按端口 kill。',
      {port: opts.port, pid, type, info, claimed: claimed.project, entries: project.entries});
    return;
  }
  pass('P4', `端口 ${opts.port}`,
    `${base}；launcher state 认领（${claimed.project}，birth/命令/cwd 一致），命令命中 entries“${owned.matched}”`,
    {port: opts.port, pid, type, info, claimed: claimed.project, matchedEntry: owned.matched,
      stateFile: claimed.file, projectPort: project.port});
}

// ---------------------------------------------------------------------------
// P5 回退映射

function classifyEntry(entry) {
  const base = path.basename(entry);
  if (/\.(?:mjs|cjs|js)$/i.test(base)) return 'node';
  if (/^teamharness-[a-z0-9.-]+$/i.test(base) || entry.includes('serve-operations')) return 'rust';
  return 'other';
}

function commandProcessType(project) {
  const tokens = shellTokens((project.command ?? []).join(' '));
  if (tokens.some((token) => /(?:^|\/)teamharness-r5-sealed-api$/.test(token)) ||
      tokens.includes('serve-operations')) return 'rust';
  if (tokens.some((token) => /(?:^|\/)src\/interfaces\/cli\/main\.mjs$/.test(token)) ||
      tokens.some((token) => /\.(?:mjs|cjs|js)$/.test(token))) return 'node';
  return 'unknown';
}

function checkP5(opts, projects, port) {
  if (!projects.ok) {
    fail('P5', '回退映射', `无法读取 ${rel(opts.root, projects.file)}：${oneLine(projects.error)}`,
      '先修复 projects.json（JSON 语法/字段）；launcher 缺配置无法启动。', {path: projects.file, error: projects.error});
    return null;
  }
  const document = projects.document;
  const names = Object.keys(document.projects ?? {});
  let name = opts.project;
  let selection = 'explicit';
  if (!name) {
    const byPort = names.filter((item) => document.projects[item].port === port);
    if (byPort.length === 1) {
      [name] = byPort;
      selection = 'port';
    } else if (byPort.length > 1) {
      fail('P5', '回退映射', `端口 ${port} 匹配多个工程：${byPort.join(', ')}`,
        'projects.json 不允许重复端口；先修正配置。', {port, matches: byPort});
      return null;
    } else if (names.length === 1) {
      [name] = names;
      selection = 'single';
      warn('P5', '工程选择', `端口 ${port} 未匹配工程配置，按唯一工程 ${name} 处理`,
        '确认 --port 与 projects.json 的 port 一致。', {port, project: name});
    } else {
      fail('P5', '回退映射', `端口 ${port} 无法匹配任何工程（现有：${names.join(', ') || '无'}）`,
        '用 --project 显式指定工程，或先修 projects.json 的 port。', {port, projects: names});
      return null;
    }
  }
  if (!document.projects?.[name]) {
    fail('P5', '回退映射', `projects.json 中没有工程 ${name}`,
      '核对 --project 名称；不要新建平行配置。', {project: name, projects: names});
    return null;
  }
  const project = document.projects[name];
  const entries = Array.isArray(project.entries) ? project.entries : [];
  if (!entries.length) {
    fail('P5', '回退映射', `工程 ${name} 的 entries 为空`,
      '至少保留旧 Node 入口与新 Rust 入口两条；只留一条时 launcher 无法认领/停止。', {project: name, entries});
    return null;
  }
  const classified = entries.map((entry) => ({
    entry,
    type: classifyEntry(entry),
    path: path.resolve(projectRoot(opts.root, {name, ...project}), entry),
    exists: exists(path.resolve(projectRoot(opts.root, {name, ...project}), entry)),
  }));
  const nodeEntries = classified.filter((item) => item.type === 'node');
  const rustEntries = classified.filter((item) => item.type === 'rust');
  const sealedEntry = rustEntries.find((item) => /(?:^|\/)teamharness-r5-sealed-api$/.test(item.entry));
  const missing = [];
  if (!nodeEntries.length) missing.push('旧 Node 入口（.mjs/.js）');
  if (!rustEntries.length) missing.push('新 Rust 入口（teamharness-* 二进制）');
  else if (!sealedEntry) missing.push('Rust 服务入口（teamharness-r5-sealed-api）');
  const commandType = commandProcessType(project);
  const commandText = `command 当前指向 ${commandType === 'rust' ? 'Rust' : commandType === 'node' ? '旧 Node' : '未知'}（${oneLine(redactCommand((project.command ?? []).join(' ')), 100)}）`;

  if (missing.length) {
    fail('P5', '回退映射', `工程 ${name} 的 entries=${JSON.stringify(entries)}；缺 ${missing.join('、')}；${commandText}`,
      'entries 必须同时含旧入口与新入口（彩排已证：只留旧入口时 launcher 不能认领也不能停 Rust）。补齐后复跑；禁止按端口猜杀。',
      {project: name, entries, classified, missing, commandType, selection});
  } else {
    pass('P5', '回退映射', `工程 ${name} 的 entries 双入口齐全：Node=${nodeEntries.map((item) => item.entry).join(',')}；Rust=${sealedEntry.entry}；${commandText}`,
      {project: name, entries, classified, commandType, selection});
  }

  for (const item of classified.slice(0, 4)) {
    if (item.exists) continue;
    const packageCandidate = path.join(opts.packageAbs, 'bin', path.basename(item.entry));
    const inPackage = isFile(packageCandidate);
    warn('P5', `entry 文件·${path.basename(item.entry)}`,
      `${item.entry} 不存在${inPackage ? `（切流包内有同名二进制 ${rel(opts.root, packageCandidate)}）` : ''}`,
      'S5 前必须把二进制发布到 entry 指向的路径；否则 launcher 无法按映射认领新进程。',
      {entry: item.entry, path: item.path, inPackage});
  }
  return name;
}

// ---------------------------------------------------------------------------
// P6 切流包

function checkP6(opts) {
  const directory = opts.packageAbs;
  const manifestFile = path.join(directory, 'manifest.json');
  if (!exists(directory) || !fs.statSync(directory).isDirectory()) {
    fail('P6', '切流包', `包目录不存在：${rel(opts.root, directory)}`,
      '在本次切流窗口内重跑 node scripts/build-cutover-package.mjs --out ...；不得复用演练包。', {path: directory});
    return;
  }
  if (!isFile(manifestFile)) {
    fail('P6', '切流包', `缺少 ${rel(opts.root, manifestFile)}`,
      '包未构建或构建中断；重跑构建脚本，不得复用旧包。', {path: manifestFile});
    return;
  }
  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
  } catch (error) {
    fail('P6', '切流包', `manifest.json 不可解析：${oneLine(error.message)}`,
      '重跑构建脚本；不要手改 manifest。', {path: manifestFile, error: error.message});
    return;
  }
  const problems = [];
  const evidence = {path: directory, manifest: manifestFile, schema: manifest.schema,
    generated: manifest.generated_at_local ?? manifest.generated_at_utc ?? null,
    binaries: [], snapshot: null, source_digest: manifest.source?.inventory_digest ?? null};
  if (manifest.schema !== PACKAGE_SCHEMA) problems.push(`schema=${manifest.schema}（期望 ${PACKAGE_SCHEMA}）`);
  if (manifest.build?.all_exit_zero !== true) problems.push('构建三件套 exit 非全 0');
  if (manifest.build?.offline !== true || manifest.build?.locked !== true) problems.push('构建未同时 --offline --locked');
  if (manifest.checks?.self_check !== 'passed') problems.push('构建自检 self_check≠passed');
  if (manifest.source?.unchanged_during_build !== true) problems.push('构建前后源码清单不一致');
  if ((manifest.checks?.credential_scan?.content_matches ?? 0) > 0) problems.push('凭据内容扫描有命中');

  const packagePath = (value) => typeof value === 'string' && value && !path.isAbsolute(value) &&
    !value.split('/').includes('..') ? path.join(directory, value) : null;
  const binaries = Array.isArray(manifest.binaries) ? manifest.binaries : [];
  if (binaries.length !== 3) problems.push(`二进制条目 ${binaries.length} 个（期望 3）`);
  const crates = new Set(binaries.map((item) => item.crate));
  for (const crate of ['r5-sealed-api', 'team-runtime-host', 'sqlite-manual-dispatch']) {
    if (!crates.has(crate)) problems.push(`缺 crate ${crate}`);
  }
  for (const item of binaries) {
    const relative = typeof item.path === 'string' ? item.path : '';
    const file = packagePath(relative);
    if (!relative || !relative.startsWith('bin/') || !file) {
      problems.push(`二进制路径非法：${relative || '(空)'}`);
      continue;
    }
    if (!isFile(file)) {
      problems.push(`缺二进制 ${relative}`);
      continue;
    }
    const bytes = fs.statSync(file).size;
    if (bytes !== item.bytes) problems.push(`${relative} 字节 ${bytes}≠manifest ${item.bytes}`);
    const digest = sha256File(file);
    if (digest !== item.sha256) problems.push(`${relative} sha256 不符`);
    evidence.binaries.push({path: relative, bytes, sha256: digest});
  }

  const snapshot = manifest.snapshot;
  if (!snapshot?.path) {
    problems.push('manifest 缺 snapshot.path');
  } else {
    const file = packagePath(snapshot.path);
    if (!file || !isFile(file)) {
      problems.push(`缺源码快照 ${snapshot.path}`);
    } else {
      const bytes = fs.statSync(file).size;
      if (bytes !== snapshot.bytes) problems.push(`快照字节 ${bytes}≠manifest ${snapshot.bytes}`);
      const digest = sha256File(file);
      if (digest !== snapshot.sha256) problems.push('快照 sha256 不符');
      evidence.snapshot = {path: snapshot.path, bytes, sha256: digest, files: snapshot.files};
    }
  }
  for (const [key, expected] of [['source_inventory', manifest.artifacts?.source_inventory],
    ['snapshot_inventory', manifest.artifacts?.snapshot_inventory]]) {
    if (!expected?.path) {
      problems.push(`manifest.artifacts.${key} 缺失`);
      continue;
    }
    const file = packagePath(expected.path);
    if (!file || !isFile(file)) {
      problems.push(`缺清单附件 ${expected.path}`);
      continue;
    }
    const bytes = fs.statSync(file).size;
    if (bytes !== expected.bytes) problems.push(`${expected.path} 字节不符`);
    if (sha256File(file) !== expected.sha256) problems.push(`${expected.path} sha256 不符`);
  }

  if (problems.length) {
    fail('P6', '切流包', `${rel(opts.root, directory)}：${problems.join('；')}`,
      '包与账本不一致：在本次窗口内重跑 node scripts/build-cutover-package.mjs --out <dir>，再做一次 verify-cutover-package.mjs；不得复用旧包。',
      {...evidence, problems});
    return;
  }
  const short = (value) => (typeof value === 'string' ? value.slice(0, 12) : value);
  pass('P6', '切流包',
    `${rel(opts.root, directory)} manifest/schema/构建账本一致；3 个二进制与快照哈希复核通过（源码摘要 ${short(evidence.source_digest)}…，快照 ${short(evidence.snapshot?.sha256)}…）`,
    evidence);
  if (manifest.generated_at_utc) {
    const ageHours = (Date.now() - Date.parse(manifest.generated_at_utc)) / 3600000;
    if (Number.isFinite(ageHours) && ageHours > 24) {
      warn('P6', '包龄', `包生成于 ${manifest.generated_at_local ?? manifest.generated_at_utc}，距今 ${ageHours.toFixed(1)} 小时（>24h）`,
        '切流包必须在本次切流窗口内从同一份源码重建；演练包不得复用。', {ageHours});
    }
  }
  notes.push('P6 只复核 manifest 与包内文件哈希；快照解包逐文件比对请另跑 scripts/verify-cutover-package.mjs。');
}

// ---------------------------------------------------------------------------
// P7 权限闸门文件

function checkP7(opts, active) {
  const file = path.join(os.homedir(), 'Documents', 'Fuhua', 'auth_tokens.json');
  const display = homeShort(file);
  if (!exists(file)) {
    const envReference = active?.reference?.form === 'env';
    warn('P7', 'auth_tokens.json', `${display} 不存在${envReference ? `（active 凭据为 env:${active.reference.name}，不依赖此文件）` : ''}`,
      'network:true 且凭据引用 auth_tokens:* 时服务会因 missing_credential 拒启；补齐文件或改用 env: 引用（不要在本脚本/日志中传凭据值）。',
      {path: file, exists: false});
    return;
  }
  let stat;
  try {
    stat = fs.statSync(file);
    fs.accessSync(file, fs.constants.R_OK);
  } catch (error) {
    warn('P7', 'auth_tokens.json', `${display} 存在但不可读：${oneLine(error.message)}`,
      '服务解析 auth_tokens:* 凭据会失败；修正文件权限（不要打印内容）。', {path: file, error: error.message});
    return;
  }
  const problems = [];
  if (!stat.isFile()) problems.push('不是普通文件');
  if (stat.mode & 0o077) problems.push(`权限 ${(stat.mode & 0o777).toString(8)} 对组/其他开放`);
  const detail = `${display} 存在且可读（${stat.size} B，mode=${(stat.mode & 0o777).toString(8)}，mtime=${stat.mtime.toISOString()}）；只 stat，未读内容`;
  if (problems.length) {
    warn('P7', 'auth_tokens.json', `${detail}；${problems.join('；')}`,
      '建议 chmod 600；只读引用名，不要在任何日志/文档中落明文。', {path: file, size: stat.size, mode: (stat.mode & 0o777).toString(8)});
  } else {
    pass('P7', 'auth_tokens.json', detail,
      {path: file, size: stat.size, mode: (stat.mode & 0o777).toString(8)});
  }
  notes.push('P7 只 stat auth_tokens.json，未读取内容，也未校验 credential_ref 引用名是否存在；由服务启动时判定。');
}

// ---------------------------------------------------------------------------
// 汇总与输出

function gateSummary() {
  const gates = Object.keys(GATE_TITLES).map((gate) => {
    const items = checks.filter((item) => item.gate === gate);
    const status = items.some((item) => item.status === 'FAIL') ? 'FAIL'
      : items.some((item) => item.status === 'WARN') ? 'WARN'
        : items.some((item) => item.status === 'PASS') ? 'PASS' : 'SKIP';
    return {gate, title: GATE_TITLES[gate], status,
      counts: Object.fromEntries(['PASS', 'FAIL', 'WARN', 'SKIP'].map((key) =>
        [key, items.filter((item) => item.status === key).length]))};
  });
  const counts = Object.fromEntries(['PASS', 'FAIL', 'WARN', 'SKIP'].map((key) =>
    [key, checks.filter((item) => item.status === key).length]));
  const failed = checks.filter((item) => item.status === 'FAIL');
  return {gates, counts, failed, go: failed.length === 0};
}

function printHuman(opts, summary, elapsedMs) {
  const lines = [];
  lines.push(`R6 切流前置门自查（只读）  root=${homeShort(opts.root)}`);
  lines.push(`db=${rel(opts.root, opts.dbAbs)}  package=${rel(opts.root, opts.packageAbs)}  config=${rel(opts.root, opts.configAbs)}  port=${opts.port}`);
  lines.push('');
  for (const gate of summary.gates) {
    lines.push(`── ${gate.gate} ${gate.title}  [${gate.status}] ──`);
    for (const item of checks.filter((entry) => entry.gate === gate.gate)) {
      lines.push(`[${item.status}] ${item.gate} ${item.label} — ${item.detail}`);
      if (item.status === 'FAIL' && item.hint) lines.push(`  → 处置：${item.hint}`);
      if (item.status === 'WARN' && item.hint) lines.push(`  → 注意：${item.hint}`);
    }
    lines.push('');
  }
  const verdict = summary.go ? 'GO（go:true）' : 'NO-GO（go:false）';
  lines.push(`结论：${verdict} — FAIL ${summary.counts.FAIL} / WARN ${summary.counts.WARN} / PASS ${summary.counts.PASS} / SKIP ${summary.counts.SKIP}（${(elapsedMs / 1000).toFixed(2)}s）`);
  if (summary.go) {
    lines.push('说明：go:true 只表示本次只读自查未发现 FAIL；技术门/业务门与观察期仍按 runbook 与 rust-cutover-gates.md 签收。');
  } else {
    lines.push('失败即停（逐项）：');
    for (const item of summary.failed) lines.push(`  - ${item.gate} ${item.label}：${oneLine(item.detail, 260)}`);
    lines.push('动作：按上面每项的“处置”修完，再复跑本脚本；不得跳过失败项继续切流。');
  }
  if (summary.counts.SKIP) {
    lines.push('SKIP 表示该项无法核对或不适用，不阻断 go，但须在切流记录中注明原因。');
  }
  for (const note of [...new Set(notes)]) lines.push(`注：${note}`);
  process.stdout.write(`${lines.join('\n')}\n`);
}

function printJson(opts, summary, elapsedMs, started) {
  const payload = {
    schema: 'teamharness.cutover-preflight/1',
    generated_at: new Date().toISOString(),
    generated_at_local: started.toString(),
    duration_ms: elapsedMs,
    read_only: true,
    root: opts.root,
    inputs: {
      db: opts.dbAbs,
      package: opts.packageAbs,
      config: opts.configAbs,
      port: opts.port,
      project: opts.project ?? null,
    },
    gates: summary.gates,
    checks: checks.map((item) => ({
      gate: item.gate,
      label: item.label,
      status: item.status,
      detail: item.detail,
      hint: item.hint || null,
      ...(item.data === undefined ? {} : {data: item.data}),
    })),
    summary: {
      go: summary.go,
      counts: summary.counts,
      failed: summary.failed.map((item) => ({gate: item.gate, label: item.label, detail: item.detail})),
      warnings: checks.filter((item) => item.status === 'WARN').map((item) => ({gate: item.gate, label: item.label, detail: item.detail})),
      skipped: checks.filter((item) => item.status === 'SKIP').map((item) => ({gate: item.gate, label: item.label, detail: item.detail})),
    },
    notes: [...new Set(notes)],
  };
  process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
}

// ---------------------------------------------------------------------------
// 主流程

async function main() {
  const started = new Date();
  const startMs = Date.now();
  const opts = parseArgs(process.argv.slice(2));
  // 与正式服务一致：相对路径（尤其 profile.workspace="."）按工程根解析。
  process.chdir(opts.root);

  const projects = readProjects(opts.root);
  let port = opts.port;
  if (port === null) {
    if (opts.project && projects.ok && projects.document.projects?.[opts.project]) {
      port = projects.document.projects[opts.project].port;
    } else if (projects.ok && Object.keys(projects.document.projects ?? {}).length === 1) {
      port = Object.values(projects.document.projects)[0].port;
    } else {
      port = 8765;
    }
  }
  opts.port = port;

  let configModule = null;
  try {
    configModule = await import(pathToFileURL(path.join(opts.root, 'src', 'infrastructure', 'config.mjs')).href);
    if (typeof configModule.loadConfig !== 'function') configModule = null;
  } catch {
    configModule = null;
  }
  const Sqlite = await loadSqlite();

  const active = await checkP0(opts, configModule);
  checkToolchain();
  const databases = checkP1(Sqlite, opts);
  checkP2(Sqlite, opts, databases);
  checkP3(opts, databases);
  checkP4(opts, projects);
  checkP5(opts, projects, port);
  checkP6(opts);
  checkP7(opts, active);

  notes.push('P1/P2 使用 mode=ro&immutable=1 打开，不读 -wal；P3 有侧文件时须停机 checkpoint 后复跑才能定论。');
  notes.push('本脚本不做 dry-start，不替代 runbook P8/S6 的启动验收与观察期。');

  const summary = gateSummary();
  const elapsedMs = Date.now() - startMs;
  if (opts.json) printJson(opts, summary, elapsedMs, started);
  else printHuman(opts, summary, elapsedMs);
  process.exitCode = summary.go ? 0 : 1;
}

try {
  await main();
} catch (error) {
  if (process.argv.includes('--json')) {
    process.stdout.write(`${JSON.stringify({schema: 'teamharness.cutover-preflight/1', error: error.message}, null, 2)}\n`);
  } else {
    process.stderr.write(`切流前置自查失败：${error.message}\n`);
    usage(process.stderr);
  }
  process.exitCode = 2;
}
