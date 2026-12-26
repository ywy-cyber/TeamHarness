import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';

const entries = ['pi-worker.mjs', 'context-worker.mjs', 'run-preflight.mjs', 'frozen-loader.mjs'];
const hostDir = 'src/prototypes/team-runtime-host';
const digest = data => createHash('sha256').update(data).digest('hex');
const readJson = file => JSON.parse(fs.readFileSync(file, 'utf8'));

function files(root, relative = '', skipNestedPackages = false) {
  const directory = path.join(root, relative);
  if (!fs.lstatSync(directory).isDirectory()) throw new Error(`运行时目录无效：${relative}`);
  return fs.readdirSync(directory, {withFileTypes: true}).flatMap(entry => {
    const name = path.posix.join(relative, entry.name);
    if (entry.isDirectory()) return skipNestedPackages && entry.name === 'node_modules'
      ? [] : files(root, name, skipNestedPackages);
    if (entry.isFile()) return [name];
    throw new Error(`运行时不允许符号链接或特殊文件：${name}`);
  });
}

function measure(root) {
  const inventory = files(root).sort().map(name => [name, digest(fs.readFileSync(path.join(root, name)))]);
  return {files: inventory.length, sha256: digest(JSON.stringify(inventory))};
}

export function freezeAcceptanceWeb(source, target) {
  const before = measure(source);
  fs.cpSync(source, target, {recursive: true, errorOnExist: true, force: false});
  const frozen = measure(target);
  if (before.sha256 !== frozen.sha256 || frozen.sha256 !== measure(source).sha256) {
    throw new Error('复制期间 Web 静态导出已变化，未启动服务');
  }
  return frozen.sha256;
}

export function stageCutoverRuntime(project, target, sourceEntries, credentialRule) {
  const copy = (source, name) => {
    const rule = credentialRule(name);
    if (rule && !(rule === 'credentials/ 目录' && name.startsWith('node_modules/'))) {
      throw new Error(`不打包运行时凭据路径：${name}`);
    }
    const output = path.join(target, name);
    fs.mkdirSync(path.dirname(output), {recursive: true});
    fs.copyFileSync(source, output, fs.constants.COPYFILE_EXCL);
    return output;
  };
  for (const {path: name, sha256} of sourceEntries) {
    if (name !== 'src/domain/compaction-policy.json' && !/^src\/(?:application|domain|infrastructure|prototypes)\/.*\.mjs$/.test(name)) continue;
    const file = copy(path.join(project, name), name);
    if (digest(fs.readFileSync(file)) !== sha256) throw new Error(`打包时运行时源码已变更：${name}`);
  }
  copy(path.join(project, 'package.json'), 'package.json');
  copy(path.join(project, 'package-lock.json'), 'package-lock.json');
  const lock = readJson(path.join(target, 'package-lock.json')).packages;
  const installed = readJson(path.join(project, 'node_modules/.package-lock.json')).packages;
  for (const [name, entry] of Object.entries(lock)) {
    if (!name) continue;
    if (!name.startsWith('node_modules/') || path.posix.normalize(name) !== name) {
      throw new Error(`无效的 npm 锁定路径：${name}`);
    }
    const local = installed[name];
    if (!local && entry.optional) continue;
    const directory = path.join(project, name);
    if (!local || local.version !== entry.version || local.integrity !== entry.integrity ||
        fs.realpathSync(directory) !== directory || readJson(path.join(directory, 'package.json')).version !== entry.version) {
      throw new Error(`运行时依赖与 package-lock.json 不符：${name}`);
    }
    for (const file of files(directory, '', true)) copy(path.join(directory, file), path.posix.join(name, file));
  }
  for (const entry of entries) fs.accessSync(path.join(target, hostDir, entry), fs.constants.R_OK);
  return {path: 'worker-runtime', ...measure(target)};
}

export function verifyCutoverRuntime(packageRoot, manifest) {
  if (manifest?.worker_runtime?.path !== 'worker-runtime') throw new Error('制品没有冻结的 Pi 运行时，请重新打包');
  const root = path.join(packageRoot, 'worker-runtime');
  const observed = measure(root);
  if (observed.sha256 !== manifest.worker_runtime.sha256 || observed.files !== manifest.worker_runtime.files) {
    throw new Error('Pi 运行时文件与制品清单不符');
  }
  for (const entry of entries) fs.accessSync(path.join(root, hostDir, entry), fs.constants.R_OK);
  return root;
}

export function loadAcceptanceRelease(packageRoot) {
  const root = fs.realpathSync(packageRoot);
  const manifestBytes = fs.readFileSync(path.join(root, 'manifest.json'));
  const manifest = JSON.parse(manifestBytes);
  if (manifest.schema !== 'teamharness.cutover-package/1' || manifest.build?.profile !== 'release' ||
      manifest.checks?.self_check !== 'passed' || manifest.platform?.os !== process.platform ||
      manifest.platform?.arch !== process.arch || manifest.platform?.node !== process.version) {
    throw new Error('实战需要经自检的 release 包，且 Node 版本与平台须一致');
  }
  const runtime = verifyCutoverRuntime(root, manifest);
  const bin = Object.fromEntries(['r5-sealed-api', 'team-runtime-host', 'sqlite-manual-dispatch'].map(crate => {
    const relative = `bin/teamharness-${crate}`;
    const file = path.join(root, relative);
    const entry = manifest.binaries.find(item => item.crate === crate && item.path === relative);
    if (!entry || fs.realpathSync(file) !== file || digest(fs.readFileSync(file)) !== entry.sha256) {
      throw new Error(`实战二进制与制品清单不符：${relative}`);
    }
    return [crate, file];
  }));
  return {bin, runtime, manifestSha256: digest(manifestBytes), runtimeSha256: manifest.worker_runtime.sha256};
}
