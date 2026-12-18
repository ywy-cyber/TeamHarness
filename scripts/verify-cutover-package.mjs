#!/usr/bin/env node
/**
 * 切流包完整性校验（Node，无第三方依赖）。
 *
 * 用法：
 *   node scripts/verify-cutover-package.mjs --out tmp/cutover-package              # debug 包
 *   node scripts/verify-cutover-package.mjs --out tmp/cutover-package-release      # release 包
 *
 * 校验内容（任何一项失败即非零退出）：
 *   1. manifest.json 存在、可解析、schema 正确，构建元数据自洽（offline/locked/exit=0，
 *      build.profile 为 debug 或 release，且与 command_template 是否带 --release 一致）；
 *   2. 三个二进制都在、字节数与 sha256 与 manifest 一致；
 *   3. 源码快照存在、sha256 与字节数一致；
 *   4. 快照可解包，解包后逐文件清单摘要、文件数、总字节数、src/ 摘要与 manifest 一致；
 *   5. 三份 Cargo.lock 在快照内且 sha256 与 manifest 一致；
 *   6. source-inventory.json / snapshot-inventory.txt 哈希与摘要一致；
 *   7. 包内不含凭据：按文件名规则扫描 tar 条目 + 按内容特征扫描解包文件；
 *   8. manifest 中 checks.self_check 为 passed（构建时自检已通过）。
 *
 * 只读校验：解包到系统临时目录，校验完即删；不写包内任何文件、不调用 cargo。
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { verifyCutoverRuntime } from './cutover-runtime.mjs';

const SCHEMA = 'teamharness.cutover-package/1';
const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_ROOT = path.resolve(SCRIPT_DIR, '..');
const DEFAULT_OUT = 'tmp/cutover-package';

// 与 build-cutover-package.mjs 保持一致的凭据文件名规则。
const CREDENTIAL_PATH_RULES = [
  ['auth_tokens.json', (rel) => path.posix.basename(rel) === 'auth_tokens.json'],
  ['.env*', (rel) => /^\.env(\..*)?$/i.test(path.posix.basename(rel))],
  ['*.sqlite*', (rel) => /\.sqlite[0-9]*(-(wal|shm|journal))?$/i.test(path.posix.basename(rel))],
  ['*.pem/*.key/*.p12/*.pfx', (rel) => /\.(pem|key|p12|pfx)$/i.test(path.posix.basename(rel))],
  ['id_rsa*/id_ed25519*', (rel) => /^id_(rsa|dsa|ecdsa|ed25519)/i.test(path.posix.basename(rel))],
  ['credentials/ 目录', (rel) => rel.split('/').includes('credentials')],
  ['.netrc/.npmrc/.pypirc', (rel) => /^\.(netrc|npmrc|pypirc)$/i.test(path.posix.basename(rel))],
];

// 与 build-cutover-package.mjs 一致的构造方式：拼接字符串，避免扫描脚本自身时假阳性。
const CONTENT_PATTERNS = [
  { label: '私钥块', re: new RegExp('-----BEGIN [A-Z0-9 ]*' + 'PRIVATE KEY-----') },
  { label: 'AWS Access Key ID', re: new RegExp('\\bAK' + 'IA[0-9A-Z]{16}\\b') },
  { label: 'GitLab 访问令牌', re: new RegExp('\\bgl' + 'pat-[A-Za-z0-9_-]{10,}') },
  { label: 'GitHub 访问令牌', re: new RegExp('\\bgh' + '[pousr]_[A-Za-z0-9]{20,}') },
  { label: 'OpenAI 风格密钥', re: new RegExp('\\bsk' + '-[A-Za-z0-9]{32,}') },
];

function sha256(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

function credentialRuleFor(rel) {
  for (const [label, test] of CREDENTIAL_PATH_RULES) {
    if (test(rel)) return label;
  }
  return null;
}

function inventoryDigest(entries) {
  const lines = entries
    .map((e) => `${e.sha256}  ${e.bytes}  ${e.path}`)
    .sort()
    .join('\n');
  return sha256(Buffer.from(`${lines}\n`, 'utf8'));
}

function walkAll(rootAbs, relBase, out) {
  const dirAbs = relBase === '' ? rootAbs : path.join(rootAbs, relBase);
  const entries = fs.readdirSync(dirAbs, { withFileTypes: true });
  entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  for (const ent of entries) {
    const rel = relBase === '' ? ent.name : `${relBase}/${ent.name}`;
    if (ent.isDirectory()) {
      walkAll(rootAbs, rel, out);
    } else if (ent.isFile()) {
      const abs = path.join(rootAbs, rel);
      const buf = fs.readFileSync(abs);
      out.push({ path: rel, bytes: buf.length, sha256: sha256(buf) });
    }
  }
}

function listTarEntries(tarAbs) {
  const res = spawnSync('tar', ['-tzf', tarAbs], { encoding: 'utf8', maxBuffer: 128 * 1024 * 1024 });
  if (res.error) throw new Error(res.error.message);
  if (res.status !== 0) throw new Error((res.stderr || 'tar -tzf 非零退出').trim());
  return res.stdout
    .split('\n')
    .filter((line) => line && !line.endsWith('/'))
    .map((line) => line.replace(/^\.\//, ''));
}

function extractSnapshot(tarAbs) {
  const dest = fs.mkdtempSync(path.join(os.tmpdir(), 'cutover-verify-'));
  const res = spawnSync('tar', ['-xzf', tarAbs, '-C', dest], { encoding: 'utf8' });
  if (res.error) throw new Error(res.error.message);
  if (res.status !== 0) throw new Error((res.stderr || 'tar -xzf 非零退出').trim());
  const entries = [];
  walkAll(dest, '', entries);
  return { dest, entries };
}

function scanCredentials(root, files) {
  const hits = [];
  let textFiles = 0;
  for (const rel of files) {
    const buf = fs.readFileSync(path.join(root, rel));
    if (buf.includes(0)) continue;
    textFiles += 1;
    const text = buf.toString('utf8');
    for (const { label, re } of CONTENT_PATTERNS) {
      if (re.test(text)) hits.push({ path: rel, pattern: label });
    }
  }
  return { textFiles, hits };
}

function parseArgs(argv) {
  const opts = { root: DEFAULT_ROOT, out: DEFAULT_OUT };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--out') {
      opts.out = argv[++i];
      if (!opts.out) {
        console.error('校验失败：--out 需要目录参数');
        process.exit(1);
      }
    } else if (arg.startsWith('--out=')) {
      opts.out = arg.slice('--out='.length);
    } else if (arg === '--root') {
      opts.root = argv[++i];
      if (!opts.root) {
        console.error('校验失败：--root 需要目录参数');
        process.exit(1);
      }
    } else if (arg.startsWith('--root=')) {
      opts.root = arg.slice('--root='.length);
    } else if (arg === '--help' || arg === '-h') {
      console.log('用法：node scripts/verify-cutover-package.mjs [--out <dir>] [--root <工程根>]');
      process.exit(0);
    } else {
      console.error(`校验失败：未知参数 ${arg}`);
      process.exit(1);
    }
  }
  return opts;
}

const opts = parseArgs(process.argv.slice(2));
const outAbs = path.resolve(opts.root, opts.out);
const results = []; // { ok, label, detail }

function record(ok, label, detail = '') {
  results.push({ ok, label, detail });
  const tag = ok ? 'PASS' : 'FAIL';
  console.log(`[${tag}] ${label}${detail ? ` — ${detail}` : ''}`);
}

function check(ok, label, detail = '') {
  record(Boolean(ok), label, detail);
  return Boolean(ok);
}

function fatal(label, detail) {
  record(false, label, detail);
  summary();
}

function summary() {
  const failed = results.filter((r) => !r.ok);
  console.log('');
  if (failed.length === 0) {
    console.log(`结论：PASS — 切流包完整（${results.length} 项检查全部通过，profile=${profile}）。`);
    console.log('注意：本包只证明“文件与清单一致”；切流必须用本窗口内新构建的包，不得复用演练包。');
    process.exit(0);
  }
  console.log(`结论：FAIL — ${failed.length}/${results.length} 项检查失败，切流包不可用于切流。`);
  process.exit(1);
}

const manifestAbs = path.join(outAbs, 'manifest.json');
if (!fs.existsSync(manifestAbs)) {
  fatal('manifest.json 存在', `找不到 ${manifestAbs}`);
}
let manifest;
try {
  manifest = JSON.parse(fs.readFileSync(manifestAbs, 'utf8'));
} catch (err) {
  fatal('manifest.json 可解析', err.message);
}
if (!manifest || manifest.schema !== SCHEMA) {
  fatal('manifest schema', `期望 ${SCHEMA}，实际 ${manifest && manifest.schema}`);
}
try {
  verifyCutoverRuntime(outAbs, manifest);
  check(true, '冻结 Pi 运行时完整');
} catch (error) {
  check(false, '冻结 Pi 运行时完整', error.message);
}

check(manifest.build && manifest.build.all_exit_zero === true, '构建三件套全部 exit=0（manifest.build.all_exit_zero）');
check(manifest.build && manifest.build.offline === true && manifest.build.locked === true,
  '构建口径 --offline --locked', manifest.build ? `offline=${manifest.build.offline} locked=${manifest.build.locked}` : '');
const profile = manifest.build && manifest.build.profile;
const PROFILE = ['debug', 'release'].includes(profile);
check(PROFILE, '构建 profile 为 debug 或 release', `manifest.build.profile=${profile === undefined ? '(缺失)' : profile}`);
if (PROFILE) {
  const template = manifest.build.command_template || '';
  check(
    profile === 'release'
      ? template.includes('--release') && template.includes('cargo build --release')
      : !template.includes('--release'),
    `command_template 与 profile=${profile} 一致`, template,
  );
}
check(manifest.checks && manifest.checks.self_check === 'passed', '构建时自检已通过（manifest.checks.self_check=passed）');
check(manifest.source && manifest.source.unchanged_during_build === true,
  '构建前后源码清单一致（manifest.source.unchanged_during_build）');

// 二进制
const binaries = Array.isArray(manifest.binaries) ? manifest.binaries : [];
check(binaries.length === 3, '二进制条目数为 3', `实际 ${binaries.length}`);
const crateNames = new Set(['r5-sealed-api', 'team-runtime-host', 'sqlite-manual-dispatch']);
check(
  binaries.length > 0 && binaries.every((b) => crateNames.has(b.crate)) &&
    new Set(binaries.map((b) => b.crate)).size === crateNames.size,
  '三个二进制分别对应三个 crate',
  binaries.map((b) => b.crate).join(', '),
);
for (const bin of binaries) {
  const rel = typeof bin.path === 'string' ? bin.path : '';
  const abs = path.join(outAbs, rel);
  if (!rel || !rel.startsWith('bin/')) {
    check(false, `二进制路径 ${bin.name}`, `manifest 中的 path 不是 bin/ 下相对路径：${rel}`);
    continue;
  }
  if (!fs.existsSync(abs)) {
    check(false, `二进制存在 ${rel}`, '文件缺失');
    continue;
  }
  const buf = fs.readFileSync(abs);
  check(buf.length === bin.bytes, `二进制字节数 ${rel}`, `manifest=${bin.bytes} 实际=${buf.length}`);
  const digest = sha256(buf);
  check(digest === bin.sha256, `二进制 sha256 ${rel}`, `manifest=${bin.sha256} 实际=${digest}`);
}

// 快照文件
const snapshotRel = manifest.snapshot && manifest.snapshot.path;
const tarAbs = path.join(outAbs, snapshotRel || '');
if (!snapshotRel || !fs.existsSync(tarAbs)) {
  fatal('源码快照存在', `找不到 ${snapshotRel || '(manifest.snapshot.path 为空)'}`);
}
const tarBuf = fs.readFileSync(tarAbs);
check(tarBuf.length === manifest.snapshot.bytes, '源码快照字节数',
  `manifest=${manifest.snapshot.bytes} 实际=${tarBuf.length}`);
check(sha256(tarBuf) === manifest.snapshot.sha256, '源码快照 sha256',
  `manifest=${manifest.snapshot.sha256} 实际=${sha256(tarBuf)}`);

// 快照内部
let extracted = null;
try {
  const tarNames = listTarEntries(tarAbs);
  check(tarNames.length === manifest.snapshot.files, '快照文件数',
    `manifest=${manifest.snapshot.files} tar 条目=${tarNames.length}`);
  const badNames = tarNames.filter((p) => credentialRuleFor(p));
  check(badNames.length === 0, '快照内无凭据类文件名',
    badNames.length ? JSON.stringify(badNames.slice(0, 10)) : 'auth_tokens.json/.env*/*.sqlite*/*.pem 等 0 命中');

  extracted = extractSnapshot(tarAbs);
  const totalBytes = extracted.entries.reduce((s, e) => s + e.bytes, 0);
  check(totalBytes === manifest.snapshot.total_bytes, '解包总字节数',
    `manifest=${manifest.snapshot.total_bytes} 实际=${totalBytes}`);
  const digest = inventoryDigest(extracted.entries);
  check(digest === manifest.snapshot.inventory_digest, '解包逐文件清单摘要',
    `manifest=${manifest.snapshot.inventory_digest} 实际=${digest}`);

  const srcEntries = extracted.entries.filter((e) => e.path.startsWith('src/'));
  const srcDigest = inventoryDigest(srcEntries);
  check(srcDigest === manifest.source.inventory_digest, '快照内 src/ 摘要 = 构建前源码清单摘要',
    `manifest=${manifest.source.inventory_digest} 实际=${srcDigest}`);

  const locks = Array.isArray(manifest.cargo_locks) ? manifest.cargo_locks : [];
  check(locks.length === 3, 'Cargo.lock 条目数为 3', `实际 ${locks.length}`);
  for (const lock of locks) {
    const hit = extracted.entries.find((e) => e.path === lock.path);
    if (!hit) {
      check(false, `快照内 Cargo.lock ${lock.path}`, '缺失');
      continue;
    }
    check(hit.sha256 === lock.sha256, `Cargo.lock sha256 ${lock.path}`,
      `manifest=${lock.sha256} 实际=${hit.sha256}`);
  }

  const scan = scanCredentials(extracted.dest, extracted.entries.map((e) => e.path));
  check(scan.hits.length === 0, '解包内容无凭据特征',
    scan.hits.length
      ? JSON.stringify(scan.hits.slice(0, 10))
      : `${extracted.entries.length} 个文件（文本 ${scan.textFiles} 个）按内容扫描 0 命中`);
  check(scan.textFiles > 0, '内容扫描确实扫到了文本文件', `扫描文本文件 ${scan.textFiles} 个`);
} catch (err) {
  check(false, '源码快照可解包', err.message);
} finally {
  if (extracted) fs.rmSync(extracted.dest, { recursive: true, force: true });
}

// 清单附件
function checkArtifact(key, label) {
  const meta = manifest.artifacts && manifest.artifacts[key];
  if (!meta || !meta.path) {
    check(false, label, 'manifest.artifacts 缺条目');
    return null;
  }
  const abs = path.join(outAbs, meta.path);
  if (!fs.existsSync(abs)) {
    check(false, label, `文件缺失：${meta.path}`);
    return null;
  }
  const buf = fs.readFileSync(abs);
  check(buf.length === meta.bytes, `${label} 字节数`, `manifest=${meta.bytes} 实际=${buf.length}`);
  check(sha256(buf) === meta.sha256, `${label} sha256`, `manifest=${meta.sha256} 实际=${sha256(buf)}`);
  return buf;
}

const sourceInventoryBuf = checkArtifact('source_inventory', 'source-inventory.json');
if (sourceInventoryBuf) {
  try {
    const inv = JSON.parse(sourceInventoryBuf.toString('utf8'));
    check(inv.file_count === manifest.source.files, 'source-inventory.json 文件数',
      `manifest=${manifest.source.files} 实际=${inv.file_count}`);
    check(inv.total_lines === manifest.source.total_lines, 'source-inventory.json 总行数',
      `manifest=${manifest.source.total_lines} 实际=${inv.total_lines}`);
    const digest = inventoryDigest(inv.files.map((f) => ({ path: f.path, bytes: f.bytes, sha256: f.sha256 })));
    check(digest === manifest.source.inventory_digest, 'source-inventory.json 逐文件重算摘要',
      `manifest=${manifest.source.inventory_digest} 实际=${digest}`);
    check(inv.files.every((f) => typeof f.mtime_local === 'string' && f.mtime_local.length > 0),
      'source-inventory.json 每条含 mtime');
  } catch (err) {
    check(false, 'source-inventory.json 可解析', err.message);
  }
}
const snapshotInventoryBuf = checkArtifact('snapshot_inventory', 'snapshot-inventory.txt');
if (snapshotInventoryBuf) {
  try {
    const rows = snapshotInventoryBuf
      .toString('utf8')
      .split('\n')
      .filter(Boolean)
      .map((line) => {
        const parts = line.split(/\s{2}/);
        return { sha256: parts[0], bytes: Number(parts[1]), path: parts.slice(2).join('  ') };
      });
    check(rows.length === manifest.snapshot.files, 'snapshot-inventory.txt 行数',
      `manifest=${manifest.snapshot.files} 实际=${rows.length}`);
    const digest = inventoryDigest(rows);
    check(digest === manifest.snapshot.inventory_digest, 'snapshot-inventory.txt 逐文件重算摘要',
      `manifest=${manifest.snapshot.inventory_digest} 实际=${digest}`);
  } catch (err) {
    check(false, 'snapshot-inventory.txt 可解析', err.message);
  }
}

summary();
