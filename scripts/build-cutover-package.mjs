#!/usr/bin/env node
/**
 * 切流包一键构建（Node，无第三方依赖）。
 *
 * 用法：
 *   node scripts/build-cutover-package.mjs --out tmp/cutover-package            # debug（默认）
 *   node scripts/build-cutover-package.mjs --out tmp/cutover-package-release --release
 *
 * 构建 profile 由 --release 决定：缺省 debug（cargo build --offline --locked），
 * 加 --release 走 cargo build --release --offline --locked。profile 写入
 * manifest.json 的 build.profile（debug|release），默认可执行行为不变。
 *
 * 行为（顺序即步骤，任何一步失败立即非零退出，不写 manifest.json）：
 *   1. 校验工程根与三个 crate 的 Cargo.toml / Cargo.lock；
 *   2. 记录构建前源码清单（src/ 全部文件：路径 + sha256 + 字节数 + mtime，排除
 *      node_modules / out / .next / target / .git，且跳过凭据类文件）；
 *   3. 用固定 --target-dir <out>/target 依次构建三个 crate（--offline --locked）；
 *   4. 复记构建后源码清单，与构建前不一致即失败（二进制与快照可能不同源）；
 *   5. 三个二进制拷进 <out>/bin/；
 *   6. 打源码快照 <out>/source-snapshot.tar.gz（src/、configs/*.example.json、
 *      scripts/、tests/ 的 Rust 相关脚本；排除凭据与 backend/data，不在打包范围）；
 *   7. 生成 <out>/manifest.json，并作自检：重新读 manifest、重新算哈希、重新解包
 *      快照，逐项与内存中的值比对，不一致即失败。
 *
 * 本脚本只读源码、只写 --out 目录，不联网（cargo --offline）、不碰服务端口。
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const SCHEMA = 'teamharness.cutover-package/1';
const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_ROOT = path.resolve(SCRIPT_DIR, '..');
const DEFAULT_OUT = 'tmp/cutover-package';
const PROFILES = new Set(['debug', 'release']);

const CRATES = [
  { crate: 'r5-sealed-api', dir: 'src/prototypes/r5-sealed-api' },
  { crate: 'team-runtime-host', dir: 'src/prototypes/team-runtime-host' },
  { crate: 'sqlite-manual-dispatch', dir: 'src/prototypes/sqlite-manual-dispatch' },
];

// 目录级排除（任意层级同名目录都跳过）。
const EXCLUDED_DIRS = new Set([
  'node_modules',
  'out',
  '.next',
  'target',
  '.git',
  '.turbo',
  'coverage',
  'dist',
]);

// tests/ 下与 Rust 相关的根级脚本与子目录（切流复跑 Rust 回归要用）。
const RUST_TEST_ROOT_RE = /^(r[4-6]-|.*rust)/i;
const RUST_TEST_DIRS = new Set(['r5-contract', 'r6-rollback', 'team-runtime-gate-host', 'fixtures']);

// 凭据类文件：一律不进源码清单、不进快照。
// path 规则按“路径是否命中”判断；命中即跳过并记入 manifest 的 excluded 列表。
const CREDENTIAL_PATH_RULES = [
  ['auth_tokens.json', (rel) => path.posix.basename(rel) === 'auth_tokens.json'],
  ['.env*', (rel) => /^\.env(\..*)?$/i.test(path.posix.basename(rel))],
  ['*.sqlite*', (rel) => /\.sqlite[0-9]*(-(wal|shm|journal))?$/i.test(path.posix.basename(rel))],
  ['*.pem/*.key/*.p12/*.pfx', (rel) => /\.(pem|key|p12|pfx)$/i.test(path.posix.basename(rel))],
  ['id_rsa*/id_ed25519*', (rel) => /^id_(rsa|dsa|ecdsa|ed25519)/i.test(path.posix.basename(rel))],
  ['credentials/ 目录', (rel) => rel.split('/').includes('credentials')],
  ['.netrc/.npmrc/.pypirc', (rel) => /^\.(netrc|npmrc|pypirc)$/i.test(path.posix.basename(rel))],
];

// 内容扫描：只查高置信度的凭据特征，不查“含 token 字样”这类会误报的词。
// 注意：这些正则必须用字符串拼接构造 —— 本脚本自己也会进快照，若把完整模式
// 写成字面量，扫描自身源码时会命中自己，造成假阳性。
const CONTENT_PATTERNS = [
  { label: '私钥块', re: new RegExp('-----BEGIN [A-Z0-9 ]*' + 'PRIVATE KEY-----') },
  { label: 'AWS Access Key ID', re: new RegExp('\\bAK' + 'IA[0-9A-Z]{16}\\b') },
  { label: 'GitLab 访问令牌', re: new RegExp('\\bgl' + 'pat-[A-Za-z0-9_-]{10,}') },
  { label: 'GitHub 访问令牌', re: new RegExp('\\bgh' + '[pousr]_[A-Za-z0-9]{20,}') },
  { label: 'OpenAI 风格密钥', re: new RegExp('\\bsk' + '-[A-Za-z0-9]{32,}') },
];

// ---------------------------------------------------------------------------
// 小工具
// ---------------------------------------------------------------------------

function fail(message) {
  console.error(`\n构建失败：${message}\n`);
  process.exit(1);
}

function sha256(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

function isoUtc(date) {
  return date.toISOString().replace(/\.\d{3}Z$/, 'Z');
}

function isoLocal(date) {
  const off = -date.getTimezoneOffset();
  const sign = off >= 0 ? '+' : '-';
  const abs = Math.abs(off);
  const pad = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`;
}

function countLines(buf) {
  if (buf.includes(0)) return 0; // 二进制文件不按行统计
  let n = 0;
  for (let i = 0; i < buf.length; i += 1) {
    if (buf[i] === 0x0a) n += 1;
  }
  if (buf.length > 0 && buf[buf.length - 1] !== 0x0a) n += 1;
  return n;
}

function credentialRuleFor(rel) {
  for (const [label, test] of CREDENTIAL_PATH_RULES) {
    if (test(rel)) return label;
  }
  return null;
}

function sortByName(entries) {
  return entries.slice().sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

function isExecutableFile(abs) {
  try {
    const st = fs.statSync(abs);
    if (!st.isFile()) return false;
    fs.accessSync(abs, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

// 清单摘要：对 "sha256␠␠bytes␠␠path" 排序后取 sha256。
function inventoryDigest(entries) {
  const lines = entries
    .map((e) => `${e.sha256}  ${e.bytes}  ${e.path}`)
    .sort()
    .join('\n');
  return sha256(Buffer.from(`${lines}\n`, 'utf8'));
}

function inspectFile(root, rel, withLines) {
  const abs = path.join(root, rel);
  const st = fs.statSync(abs);
  const buf = fs.readFileSync(abs);
  const entry = {
    path: rel,
    bytes: st.size,
    sha256: sha256(buf),
    mtime_local: isoLocal(st.mtime),
  };
  if (withLines) entry.lines = countLines(buf);
  return entry;
}

// 递归收集 root/topRel 下的普通文件；跳过排除目录、凭据类文件与符号链接。
function walkTree(root, topRel, list, skipped, skippedLinks) {
  const dirAbs = path.join(root, topRel);
  for (const ent of sortByName(fs.readdirSync(dirAbs, { withFileTypes: true }))) {
    const rel = `${topRel}/${ent.name}`;
    if (ent.isDirectory()) {
      if (EXCLUDED_DIRS.has(ent.name)) continue;
      walkTree(root, rel, list, skipped, skippedLinks);
      continue;
    }
    if (ent.isSymbolicLink()) {
      skippedLinks.push(rel);
      continue;
    }
    if (!ent.isFile()) continue;
    const rule = credentialRuleFor(rel);
    if (rule) {
      skipped.push({ path: rel, rule });
      continue;
    }
    list.push(rel);
  }
}

function collectSourceInventory(root) {
  const files = [];
  const skipped = [];
  const skippedLinks = [];
  walkTree(root, 'src', files, skipped, skippedLinks);
  const entries = files.map((rel) => inspectFile(root, rel, true));
  entries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return {
    entries,
    skippedCredentials: skipped,
    skippedSymlinks: skippedLinks,
    files: entries.length,
    bytes: entries.reduce((s, e) => s + e.bytes, 0),
    totalLines: entries.reduce((s, e) => s + e.lines, 0),
    digest: inventoryDigest(entries),
  };
}

function collectSnapshotFiles(root) {
  const files = [];
  const skipped = [];
  const skippedLinks = [];

  walkTree(root, 'src', files, skipped, skippedLinks);

  // configs/ 只带示例配置；正式 teamharness.json 属部署侧，不进切流包。
  const configsAbs = path.join(root, 'configs');
  for (const ent of sortByName(fs.readdirSync(configsAbs, { withFileTypes: true }))) {
    if (!ent.isFile() || !/\.example\.json$/i.test(ent.name)) continue;
    const rel = `configs/${ent.name}`;
    const rule = credentialRuleFor(rel);
    if (rule) {
      skipped.push({ path: rel, rule });
      continue;
    }
    files.push(rel);
  }

  walkTree(root, 'scripts', files, skipped, skippedLinks);

  const testsAbs = path.join(root, 'tests');
  for (const ent of sortByName(fs.readdirSync(testsAbs, { withFileTypes: true }))) {
    const rel = `tests/${ent.name}`;
    if (ent.isDirectory()) {
      if (!RUST_TEST_DIRS.has(ent.name)) continue;
      walkTree(root, rel, files, skipped, skippedLinks);
      continue;
    }
    if (!ent.isFile() || !RUST_TEST_ROOT_RE.test(ent.name)) continue;
    const rule = credentialRuleFor(rel);
    if (rule) {
      skipped.push({ path: rel, rule });
      continue;
    }
    files.push(rel);
  }

  const unique = [...new Set(files)].sort();
  return { files: unique, skippedCredentials: skipped, skippedSymlinks: skippedLinks };
}

function scanCredentials(root, files) {
  const hits = [];
  let textFiles = 0;
  for (const rel of files) {
    const buf = fs.readFileSync(path.join(root, rel));
    if (buf.includes(0)) continue; // 二进制不扫
    textFiles += 1;
    const text = buf.toString('utf8');
    for (const { label, re } of CONTENT_PATTERNS) {
      if (re.test(text)) hits.push({ path: rel, pattern: label });
    }
  }
  return { files_checked: files.length, text_files_checked: textFiles, matches: hits };
}

function resolveCargo() {
  const candidates = [];
  if (process.env.CARGO) candidates.push(process.env.CARGO);
  for (const dir of (process.env.PATH || '').split(':').filter(Boolean)) {
    candidates.push(path.join(dir, 'cargo'));
  }
  candidates.push(path.join(os.homedir(), '.cargo', 'bin', 'cargo'));
  candidates.push('/usr/local/bin/cargo');
  candidates.push('/opt/homebrew/bin/cargo');
  for (const candidate of candidates) {
    if (isExecutableFile(candidate)) return candidate;
  }
  // 最后回退到 PATH 查找（spawnSync 会按 PATH 解析）
  const probe = spawnSync('cargo', ['--version'], { encoding: 'utf8' });
  if (probe.status === 0) return 'cargo';
  fail('找不到 cargo（PATH、CARGO、~/.cargo/bin 都没有）');
}

function toolVersion(bin, args) {
  const res = spawnSync(bin, args, { encoding: 'utf8' });
  if (res.error || res.status !== 0) {
    fail(`执行 ${bin} ${args.join(' ')} 失败：${res.error ? res.error.message : (res.stderr || '').trim()}`);
  }
  return { path: bin, version: res.stdout.trim() };
}

function resolveRustc(cargoPath) {
  if (cargoPath !== 'cargo') {
    const sibling = path.join(path.dirname(cargoPath), 'rustc');
    if (isExecutableFile(sibling)) return sibling;
  }
  const probe = spawnSync('rustc', ['--version'], { encoding: 'utf8' });
  if (probe.status === 0) return 'rustc';
  fail('找不到 rustc（与 cargo 同目录及 PATH 都没有）');
}

function parseArgs(argv) {
  const opts = { root: DEFAULT_ROOT, out: DEFAULT_OUT, force: false, profile: 'debug' };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--out') {
      opts.out = argv[++i];
      if (!opts.out) fail('--out 需要目录参数');
    } else if (arg.startsWith('--out=')) {
      opts.out = arg.slice('--out='.length);
    } else if (arg === '--root') {
      opts.root = argv[++i];
      if (!opts.root) fail('--root 需要目录参数');
    } else if (arg.startsWith('--root=')) {
      opts.root = arg.slice('--root='.length);
    } else if (arg === '--release') {
      opts.profile = 'release';
    } else if (arg === '--force') {
      opts.force = true;
    } else if (arg === '--help' || arg === '-h') {
      console.log('用法：node scripts/build-cutover-package.mjs [--out <dir>] [--root <工程根>] [--release] [--force]');
      process.exit(0);
    } else {
      fail(`未知参数 ${arg}`);
    }
  }
  if (!PROFILES.has(opts.profile)) fail(`构建 profile 只能是 debug 或 release，实际 ${opts.profile}`);
  return opts;
}

function isInside(parent, child) {
  const rel = path.relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function parsePackageName(manifestPath) {
  const text = fs.readFileSync(manifestPath, 'utf8');
  const match = text.match(/^\s*name\s*=\s*"([^"]+)"/m);
  if (!match) fail(`${manifestPath} 里找不到 [package] name`);
  return match[1];
}

function deepEqual(a, b) {
  return JSON.stringify(a) === JSON.stringify(b);
}

// 列出 tar 内的普通文件条目（目录条目以 "/" 结尾，跳过）。不经过排除规则，
// 用于证明“包内确实没有凭据类文件名”，而不是靠排除规则把证据藏起来。
function listTarEntries(tarAbs) {
  const res = spawnSync('tar', ['-tzf', tarAbs], {
    encoding: 'utf8',
    maxBuffer: 128 * 1024 * 1024,
  });
  if (res.error) throw new Error(res.error.message);
  if (res.status !== 0) throw new Error((res.stderr || 'tar -tzf 非零退出').trim());
  return res.stdout
    .split('\n')
    .filter((line) => line && !line.endsWith('/'))
    .map((line) => line.replace(/^\.\//, ''));
}

// 解包快照并对内容做独立清单（用于自检与 verify）。
function extractSnapshot(tarAbs) {
  const dest = fs.mkdtempSync(path.join(os.tmpdir(), 'cutover-extract-'));
  const res = spawnSync('tar', ['-xzf', tarAbs, '-C', dest], { encoding: 'utf8' });
  if (res.error || res.status !== 0) {
    fs.rmSync(dest, { recursive: true, force: true });
    fail(`快照解包失败：${res.error ? res.error.message : (res.stderr || '').trim()}`);
  }
  const files = [];
  const skipped = [];
  const skippedLinks = [];
  walkTree(dest, '.', files, skipped, skippedLinks);
  const entries = files.map((rel) => {
    // walkTree 生成的路径是 "./x" 形式相对 dest；清掉前导 "./"
    const clean = rel.replace(/^\.\//, '');
    return { ...inspectFile(dest, rel, false), path: clean };
  });
  entries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return { dest, entries };
}

// ---------------------------------------------------------------------------
// 主流程
// ---------------------------------------------------------------------------

const opts = parseArgs(process.argv.slice(2));
const root = path.resolve(opts.root);
const outAbs = path.resolve(root, opts.out);

if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) fail(`工程根不存在：${root}`);
const prototypesAbs = path.join(root, 'src', 'prototypes');
if (!fs.existsSync(prototypesAbs) || !fs.statSync(prototypesAbs).isDirectory()) {
  fail(`src/prototypes 不存在：${prototypesAbs}`);
}
if (!fs.existsSync(path.join(root, 'src'))) fail(`src/ 不存在：${root}/src`);
if (isInside(path.join(root, 'src'), outAbs)) fail(`--out 不能落在 src/ 内：${outAbs}`);
if (outAbs === root) fail('--out 不能是工程根本身');

// 三个 crate 与锁文件必须齐备，否则 --locked 无从谈起。
const crateInfo = [];
for (const item of CRATES) {
  const dirAbs = path.join(root, item.dir);
  const manifestPath = path.join(dirAbs, 'Cargo.toml');
  const lockPath = path.join(dirAbs, 'Cargo.lock');
  if (!fs.existsSync(manifestPath)) fail(`缺少 ${item.dir}/Cargo.toml`);
  if (!fs.existsSync(lockPath)) fail(`缺少 ${item.dir}/Cargo.lock（--locked 需要）`);
  const pkgName = parsePackageName(manifestPath);
  crateInfo.push({ ...item, manifestPath, lockPath, pkgName });
}

if (fs.existsSync(outAbs)) {
  const contents = fs.readdirSync(outAbs);
  if (contents.length > 0) {
    if (!opts.force) {
      fail(`输出目录已存在且非空：${outAbs}（确认要覆盖请加 --force）`);
    }
    console.log(`[清理] --force：删除旧输出目录 ${outAbs}`);
    fs.rmSync(outAbs, { recursive: true, force: true });
  }
}
fs.mkdirSync(outAbs, { recursive: true });

const cargoPath = resolveCargo();
const rustcPath = resolveRustc(cargoPath);
const cargoVersion = toolVersion(cargoPath, ['--version']);
const rustcVersion = toolVersion(rustcPath, ['--version']);
const targetDir = path.join(outAbs, 'target');
const profileDir = path.join(targetDir, opts.profile);
const binDir = path.join(outAbs, 'bin');
const tarAbs = path.join(outAbs, 'source-snapshot.tar.gz');
const manifestAbs = path.join(outAbs, 'manifest.json');

console.log(`工程根：${root}`);
console.log(`输出目录：${outAbs}`);
console.log(`构建 profile：${opts.profile}`);
console.log(`cargo：${cargoVersion.version}`);
console.log(`rustc：${rustcVersion.version}`);

// 1) 构建前源码清单
const beforeRecordedAt = new Date();
const before = collectSourceInventory(root);
console.log(
  `\n[1/8] 构建前源码清单：${before.files} 个文件、${before.totalLines} 行、${before.bytes} 字节，摘要 ${before.digest}`,
);
if (before.skippedCredentials.length > 0) {
  console.log(`      跳过凭据类文件 ${before.skippedCredentials.length} 个（不进清单、不进包）`);
}

// 2) 构建三件套
const buildStartedAt = new Date();
const crateResults = [];
for (let i = 0; i < crateInfo.length; i += 1) {
  const item = crateInfo[i];
  const manifestRel = path.posix.join(item.dir, 'Cargo.toml');
  const args = [
    'build',
    '--offline',
    '--locked',
    '--manifest-path',
    manifestRel,
    '--target-dir',
    targetDir,
  ];
  if (opts.profile === 'release') args.splice(1, 0, '--release');
  const startedAt = new Date();
  console.log(`\n[2/8] 构建 ${i + 1}/${crateInfo.length}（${opts.profile}）：${item.crate}`);
  console.log(`      ${cargoPath} ${args.join(' ')}`);
  const res = spawnSync(cargoPath, args, { cwd: root, stdio: 'inherit', env: process.env });
  if (res.error) fail(`启动 cargo 失败：${res.error.message}`);
  if (res.status !== 0) {
    fail(`cargo build 非零退出（${item.crate}，exit=${res.status}），整体构建中止，未生成 manifest.json`);
  }
  const finishedAt = new Date();
  const binPath = path.join(profileDir, item.pkgName);
  if (!fs.existsSync(binPath)) fail(`构建成功但找不到二进制：${binPath}`);
  const binMtime = isoLocal(fs.statSync(binPath).mtime);
  crateResults.push({
    crate: item.crate,
    package: item.pkgName,
    manifest: manifestRel,
    binary: item.pkgName,
    exit_code: res.status,
    started_at_utc: isoUtc(startedAt),
    finished_at_utc: isoUtc(finishedAt),
    duration_ms: finishedAt.getTime() - startedAt.getTime(),
    built_binary_mtime_local: binMtime,
  });
}
const buildFinishedAt = new Date();

// 3) 构建后源码清单：必须与构建前一致
const after = collectSourceInventory(root);
console.log(
  `\n[3/8] 构建后源码清单：${after.files} 个文件、${after.totalLines} 行，摘要 ${after.digest}`,
);
if (after.digest !== before.digest) {
  const beforeMap = new Map(before.entries.map((e) => [e.path, e]));
  const afterMap = new Map(after.entries.map((e) => [e.path, e]));
  const changed = [];
  for (const [p, e] of afterMap) {
    const old = beforeMap.get(p);
    if (!old) changed.push(`+ ${p}`);
    else if (old.sha256 !== e.sha256) changed.push(`~ ${p}`);
  }
  for (const p of beforeMap.keys()) if (!afterMap.has(p)) changed.push(`- ${p}`);
  fail(
    `构建期间源码发生变化（src/ 清单摘要不一致），二进制与快照可能不同源：\n${changed.slice(0, 20).join('\n')}\n（共 ${changed.length} 处；请等源码稳定后重跑）`,
  );
}

// 4) 拷贝二进制
fs.mkdirSync(binDir, { recursive: true });
const binaries = [];
for (const result of crateResults) {
  const srcPath = path.join(profileDir, result.binary);
  const relBin = `bin/${result.binary}`;
  const dstPath = path.join(outAbs, relBin);
  fs.copyFileSync(srcPath, dstPath);
  fs.chmodSync(dstPath, 0o755);
  const buf = fs.readFileSync(dstPath);
  binaries.push({
    crate: result.crate,
    name: result.binary,
    path: relBin,
    bytes: buf.length,
    sha256: sha256(buf),
    mtime_local: result.built_binary_mtime_local,
  });
  console.log(`\n[4/8] 拷贝二进制：${relBin}（${buf.length} 字节，sha256 ${sha256(buf)}）`);
}

// 5) 源码快照
const snapshotSelection = collectSnapshotFiles(root);
const staging = path.join(outAbs, '.snapshot-staging');
fs.mkdirSync(staging, { recursive: true });
for (const rel of snapshotSelection.files) {
  const srcAbs = path.join(root, rel);
  const dstAbs = path.join(staging, rel);
  fs.mkdirSync(path.dirname(dstAbs), { recursive: true });
  fs.copyFileSync(srcAbs, dstAbs);
  const st = fs.statSync(srcAbs);
  fs.chmodSync(dstAbs, st.mode & 0o777);
  fs.utimesSync(dstAbs, st.atime, st.mtime);
}
const stagedFiles = [];
const stagedSkipped = [];
const stagedLinks = [];
walkTree(staging, '.', stagedFiles, stagedSkipped, stagedLinks);
const snapEntries = stagedFiles
  .map((rel) => {
    const clean = rel.replace(/^\.\//, '');
    return { ...inspectFile(staging, rel, false), path: clean };
  })
  .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
const snapDigest = inventoryDigest(snapEntries);
const snapBytes = snapEntries.reduce((s, e) => s + e.bytes, 0);

console.log(
  `\n[5/8] 打包源码快照：${snapEntries.length} 个文件、${snapBytes} 字节，清单摘要 ${snapDigest}`,
);
if (snapshotSelection.skippedCredentials.length > 0) {
  console.log(`      跳过凭据类文件 ${snapshotSelection.skippedCredentials.length} 个`);
}

// 快照里的 src/ 必须与构建前清单逐字节一致
const snapSrcEntries = snapEntries.filter((e) => e.path.startsWith('src/'));
const snapSrcDigest = inventoryDigest(snapSrcEntries);
if (snapSrcDigest !== before.digest) {
  fail(`快照中的 src/ 清单摘要（${snapSrcDigest}）与构建前清单（${before.digest}）不一致`);
}
console.log(`      快照内 src/ 摘要与构建前清单一致：${snapSrcDigest}`);

const tarRes = spawnSync('tar', ['-czf', tarAbs, '-C', staging, '.'], { encoding: 'utf8' });
if (tarRes.error || tarRes.status !== 0) {
  fail(`tar 打包失败：${tarRes.error ? tarRes.error.message : (tarRes.stderr || '').trim()}`);
}
fs.rmSync(staging, { recursive: true, force: true });
const tarBuf = fs.readFileSync(tarAbs);
const tarSha = sha256(tarBuf);
console.log(`      source-snapshot.tar.gz：${tarBuf.length} 字节，sha256 ${tarSha}`);

// 6) 凭据扫描（扫描对象 = 快照实际内容）
const contentScan = scanCredentials(root, snapEntries.map((e) => e.path));
const credentialScan = {
  scanned: 'source-snapshot.tar.gz 内容（解包前按文件逐个扫描）',
  path_rules: CREDENTIAL_PATH_RULES.map(([label]) => label),
  content_patterns: CONTENT_PATTERNS.map(({ label }) => label),
  snapshot_files_checked: snapEntries.length,
  text_files_checked: contentScan.text_files_checked,
  excluded_by_name: [...before.skippedCredentials, ...snapshotSelection.skippedCredentials],
  excluded_symlinks: [...before.skippedSymlinks, ...snapshotSelection.skippedSymlinks],
  content_matches: contentScan.matches,
};
console.log(
  `\n[6/8] 凭据扫描：${snapEntries.length} 个文件（文本 ${contentScan.text_files_checked} 个），` +
    `按名排除 ${credentialScan.excluded_by_name.length} 个，内容命中 ${contentScan.matches.length} 个`,
);
if (credentialScan.excluded_by_name.length > 0) {
  fail(`快照选择阶段仍有凭据类文件被选中：${JSON.stringify(credentialScan.excluded_by_name)}`);
}
if (contentScan.matches.length > 0) {
  fail(`快照内容疑似含凭据：${JSON.stringify(contentScan.matches)}`);
}

// 7) 清单文件 + manifest.json
const sourceInventoryAbs = path.join(outAbs, 'source-inventory.json');
const sourceInventory = {
  schema: `${SCHEMA}#source-inventory`,
  recorded_at_utc: isoUtc(beforeRecordedAt),
  project_root: root,
  scope: 'src/**（排除 node_modules / out / .next / target / .git 等构建目录，排除凭据类文件）',
  excludes: [...EXCLUDED_DIRS],
  excluded_credential_files: before.skippedCredentials,
  file_count: before.files,
  total_bytes: before.bytes,
  total_lines: before.totalLines,
  inventory_digest: before.digest,
  files: before.entries,
};
fs.writeFileSync(sourceInventoryAbs, `${JSON.stringify(sourceInventory, null, 2)}\n`, 'utf8');

const snapshotInventoryAbs = path.join(outAbs, 'snapshot-inventory.txt');
fs.writeFileSync(
  snapshotInventoryAbs,
  `${snapEntries.map((e) => `${e.sha256}  ${e.bytes}  ${e.path}`).join('\n')}\n`,
  'utf8',
);
const sourceInventoryBuf = fs.readFileSync(sourceInventoryAbs);
const snapshotInventoryBuf = fs.readFileSync(snapshotInventoryAbs);

const cargoLocks = crateInfo.map((item) => {
  const buf = fs.readFileSync(item.lockPath);
  return {
    crate: item.crate,
    path: path.posix.join(item.dir, 'Cargo.lock'),
    sha256: sha256(buf),
    bytes: buf.length,
    mtime_local: isoLocal(fs.statSync(item.lockPath).mtime),
  };
});

const now = new Date();
const manifest = {
  schema: SCHEMA,
  generated_at_utc: isoUtc(now),
  generated_at_local: isoLocal(now),
  project_root: root,
  out_dir: outAbs,
  build: {
    command_template:
      `cargo build${opts.profile === 'release' ? ' --release' : ''} --offline --locked --manifest-path src/prototypes/<crate>/Cargo.toml --target-dir <out>/target`,
    target_dir: targetDir,
    target_dir_relative: 'target',
    profile: opts.profile,
    profile_dir_relative: opts.profile,
    offline: true,
    locked: true,
    started_at_utc: isoUtc(buildStartedAt),
    finished_at_utc: isoUtc(buildFinishedAt),
    duration_ms: buildFinishedAt.getTime() - buildStartedAt.getTime(),
    cargo: cargoVersion,
    rustc: rustcVersion,
    crates: crateResults,
    all_exit_zero: crateResults.every((r) => r.exit_code === 0),
  },
  binaries,
  cargo_locks: cargoLocks,
  source: {
    scope: 'src/**',
    excludes: [...EXCLUDED_DIRS],
    files: before.files,
    bytes: before.bytes,
    total_lines: before.totalLines,
    inventory_digest: before.digest,
    inventory_file: 'source-inventory.json',
    recorded_at_utc: isoUtc(beforeRecordedAt),
    post_build: {
      files: after.files,
      bytes: after.bytes,
      total_lines: after.totalLines,
      inventory_digest: after.digest,
    },
    unchanged_during_build: before.digest === after.digest,
  },
  snapshot: {
    path: 'source-snapshot.tar.gz',
    sha256: tarSha,
    bytes: tarBuf.length,
    files: snapEntries.length,
    total_bytes: snapBytes,
    inventory_digest: snapDigest,
    inventory_file: 'snapshot-inventory.txt',
    src_inventory_digest: snapSrcDigest,
    includes: [
      'src/**（全量源码，排除构建目录与凭据类文件）',
      'configs/*.example.json（示例配置；正式 teamharness.json 不进包）',
      'scripts/**',
      'tests/ 的 Rust 相关脚本与目录（r4-* / r5-* / r6-* / *rust*、r5-contract/、r6-rollback/、team-runtime-gate-host/、fixtures/）',
    ],
    excludes: [
      'node_modules/、out/、.next/、target/、.git/ 等构建与缓存目录',
      'auth_tokens.json、.env*、*.sqlite*、*.pem、*.key、*.p12、*.pfx、id_rsa*/id_ed25519*、credentials/、.netrc/.npmrc/.pypirc',
      'backend/data/（本就不在打包范围）',
    ],
    created_at_utc: isoUtc(now),
  },
  artifacts: {
    source_inventory: {
      path: 'source-inventory.json',
      sha256: sha256(sourceInventoryBuf),
      bytes: sourceInventoryBuf.length,
    },
    snapshot_inventory: {
      path: 'snapshot-inventory.txt',
      sha256: sha256(snapshotInventoryBuf),
      bytes: snapshotInventoryBuf.length,
    },
  },
  platform: {
    os: process.platform,
    arch: process.arch,
    release: os.release(),
    node: process.version,
    cpus: os.cpus().length,
  },
  checks: {
    self_check: 'pending',
    credential_scan: {
      snapshot_files_checked: credentialScan.snapshot_files_checked,
      text_files_checked: credentialScan.text_files_checked,
      excluded_by_name: credentialScan.excluded_by_name.length,
      excluded_symlinks: credentialScan.excluded_symlinks.length,
      content_matches: credentialScan.content_matches.length,
      path_rules: credentialScan.path_rules,
      content_patterns: credentialScan.content_patterns,
    },
  },
};

fs.writeFileSync(manifestAbs, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
console.log(`\n[7/8] 已写 manifest.json，开始自检`);

// 8) 自检：重新读回、重新算哈希、重新解包，逐项与内存中的值比对
const errors = [];
function expect(cond, message) {
  if (!cond) errors.push(message);
}

let diskManifest = null;
try {
  diskManifest = JSON.parse(fs.readFileSync(manifestAbs, 'utf8'));
} catch (err) {
  errors.push(`重读 manifest.json 失败：${err.message}`);
}
if (diskManifest) {
  expect(deepEqual(diskManifest, manifest), 'manifest.json 重读值与内存值不一致');
  expect(diskManifest.schema === SCHEMA, `manifest.json schema 期望 ${SCHEMA}`);
  expect(diskManifest.source.unchanged_during_build === true, 'manifest 记录源码在构建期间发生变化');
  expect(diskManifest.build.all_exit_zero === true, 'manifest 记录存在非零退出的构建');
  expect(diskManifest.build.profile === opts.profile, `manifest.json build.profile 期望 ${opts.profile}`);
  expect(diskManifest.build.offline === true && diskManifest.build.locked === true, 'manifest 未记录 offline/locked');
  expect(diskManifest.source.inventory_digest === before.digest, 'manifest 源码摘要与内存值不一致');
  expect(diskManifest.snapshot.inventory_digest === snapDigest, 'manifest 快照摘要与内存值不一致');
  expect(diskManifest.snapshot.sha256 === tarSha, 'manifest 快照 sha256 与内存值不一致');
  for (let i = 0; i < binaries.length; i += 1) {
    const entry = diskManifest.binaries[i];
    expect(!!entry, `manifest 缺第 ${i + 1} 个二进制条目`);
    if (entry) {
      expect(entry.sha256 === binaries[i].sha256, `manifest 二进制 ${entry.name} sha256 不一致`);
      expect(entry.bytes === binaries[i].bytes, `manifest 二进制 ${entry.name} 字节数不一致`);
    }
  }
  for (let i = 0; i < cargoLocks.length; i += 1) {
    const entry = diskManifest.cargo_locks[i];
    expect(!!entry, `manifest 缺第 ${i + 1} 个 Cargo.lock 条目`);
    if (entry) expect(entry.sha256 === cargoLocks[i].sha256, `manifest Cargo.lock ${entry.crate} sha256 不一致`);
  }
}

// 二进制文件重新读盘核对
for (const bin of binaries) {
  const abs = path.join(outAbs, bin.path);
  if (!fs.existsSync(abs)) {
    errors.push(`二进制文件缺失：${bin.path}`);
    continue;
  }
  const buf = fs.readFileSync(abs);
  expect(buf.length === bin.bytes, `二进制 ${bin.path} 字节数与内存值不一致`);
  expect(sha256(buf) === bin.sha256, `二进制 ${bin.path} sha256 与内存值不一致`);
}

// 三份 Cargo.lock 重新读盘核对
for (const lock of cargoLocks) {
  const abs = path.join(root, lock.path);
  if (!fs.existsSync(abs)) {
    errors.push(`Cargo.lock 缺失：${lock.path}`);
    continue;
  }
  const buf = fs.readFileSync(abs);
  expect(buf.length === lock.bytes, `Cargo.lock ${lock.path} 字节数与内存值不一致`);
  expect(sha256(buf) === lock.sha256, `Cargo.lock ${lock.path} sha256 与内存值不一致`);
}

// 快照文件重新读盘核对
{
  const buf = fs.readFileSync(tarAbs);
  expect(buf.length === tarBuf.length, 'source-snapshot.tar.gz 字节数与内存值不一致');
  expect(sha256(buf) === tarSha, 'source-snapshot.tar.gz sha256 与内存值不一致');
}

// 清单附件重新读盘核对
{
  const buf = fs.readFileSync(sourceInventoryAbs);
  expect(sha256(buf) === manifest.artifacts.source_inventory.sha256, 'source-inventory.json sha256 与内存值不一致');
  expect(buf.length === manifest.artifacts.source_inventory.bytes, 'source-inventory.json 字节数与内存值不一致');
  const parsed = JSON.parse(buf.toString('utf8'));
  expect(parsed.inventory_digest === before.digest, 'source-inventory.json 摘要与内存值不一致');
  expect(parsed.files.length === before.files, 'source-inventory.json 文件数与内存值不一致');
  expect(inventoryDigest(parsed.files.map((f) => ({ path: f.path, bytes: f.bytes, sha256: f.sha256 }))) === before.digest,
    'source-inventory.json 逐文件重算摘要与内存值不一致');
}
{
  const buf = fs.readFileSync(snapshotInventoryAbs);
  expect(sha256(buf) === manifest.artifacts.snapshot_inventory.sha256, 'snapshot-inventory.txt sha256 与内存值不一致');
  expect(buf.length === manifest.artifacts.snapshot_inventory.bytes, 'snapshot-inventory.txt 字节数与内存值不一致');
}

// 解包快照：内容清单必须与 manifest 记录一致，且 src/ 摘要等于构建前清单
let extracted = null;
try {
  // 先直接列 tar 条目：按名证明包内没有凭据类文件（不依赖排除规则）
  const tarNames = listTarEntries(tarAbs);
  expect(tarNames.length === snapEntries.length, `tar 条目数（${tarNames.length}）与内存值（${snapEntries.length}）不一致`);
  const expectedNames = snapEntries.map((e) => e.path).sort();
  const sortedTarNames = tarNames.slice().sort();
  expect(deepEqual(sortedTarNames, expectedNames), 'tar 条目清单与内存中的快照清单不一致');
  const tarCredentialNames = tarNames.filter((p) => credentialRuleFor(p));
  expect(tarCredentialNames.length === 0, `tar 内存在凭据类文件名：${JSON.stringify(tarCredentialNames)}`);

  extracted = extractSnapshot(tarAbs);
  expect(extracted.entries.length === snapEntries.length, '解包文件数与内存值不一致');
  expect(extracted.entries.reduce((s, e) => s + e.bytes, 0) === snapBytes, '解包总字节数与内存值不一致');
  const extractedDigest = inventoryDigest(extracted.entries);
  expect(extractedDigest === snapDigest, '解包清单摘要与内存值不一致');
  const extractedSrc = extracted.entries.filter((e) => e.path.startsWith('src/'));
  expect(inventoryDigest(extractedSrc) === before.digest, '解包 src/ 摘要与构建前源码清单不一致');
  for (const lock of cargoLocks) {
    const hit = extracted.entries.find((e) => e.path === lock.path);
    expect(!!hit, `解包快照缺 Cargo.lock：${lock.path}`);
    if (hit) expect(hit.sha256 === lock.sha256, `解包快照 Cargo.lock ${lock.path} sha256 与内存值不一致`);
  }
  const extractedScan = scanCredentials(extracted.dest, extracted.entries.map((e) => e.path));
  expect(extractedScan.matches.length === 0, `解包快照内容命中凭据特征：${JSON.stringify(extractedScan.matches)}`);
  const extractedNames = extracted.entries.map((e) => e.path).filter((p) => credentialRuleFor(p));
  expect(extractedNames.length === 0, `解包快照存在凭据类文件名：${JSON.stringify(extractedNames)}`);
} catch (err) {
  errors.push(`自检解包失败：${err.message}`);
} finally {
  if (extracted) fs.rmSync(extracted.dest, { recursive: true, force: true });
}

if (errors.length > 0) {
  console.error('\n[8/8] 自检失败：');
  for (const message of errors) console.error(`  - ${message}`);
  console.error(`\n包不完整，已保留 ${outAbs} 供排查；manifest.json 的 checks.self_check 不是 passed。`);
  process.exit(1);
}

// 自检通过后才把状态写回 manifest，并做最终读回校验
manifest.checks.self_check = 'passed';
manifest.checks.self_checked_at_utc = isoUtc(new Date());
fs.writeFileSync(manifestAbs, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
const finalDisk = JSON.parse(fs.readFileSync(manifestAbs, 'utf8'));
if (!deepEqual(finalDisk, manifest)) {
  console.error('构建失败：写入自检状态后再次读回 manifest.json 与内存值不一致');
  process.exit(1);
}

console.log(`
[8/8] 自检通过：manifest 重读、二进制/锁/快照重新哈希、快照解包逐项比对、凭据扫描均一致

切流包已生成：${outAbs}
  构建 profile：${opts.profile}
  bin/${binaries.map((b) => b.name).join('  bin/')}
  ${binaries.map((b) => `${b.name}  sha256=${b.sha256}  bytes=${b.bytes}`).join('\n  ')}
  源码：files=${before.files} lines=${before.totalLines} bytes=${before.bytes} digest=${before.digest}
  快照：files=${snapEntries.length} bytes=${snapBytes} sha256=${tarSha} digest=${snapDigest}
  manifest.json：${manifestAbs}

下一步可跑：node scripts/verify-cutover-package.mjs --out ${path.relative(root, outAbs)}
`);
