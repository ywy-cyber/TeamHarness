#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {loadConfig, effectiveConfig, redact, redactValue} from '../../infrastructure/config.mjs';

export const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

function option(args, name, fallback) {
  const index = args.indexOf(`--${name}`);
  return index < 0 ? fallback : args[index + 1];
}

export async function main(args) {
  const command = args[0] || 'help';
  if (command === 'help') {
    return {entry: 'node src/interfaces/cli/main.mjs', commands: ['config [--file FILE] [--profile NAME]',
      'api --method GET|POST|PATCH|DELETE --path /api/v2/state [--body JSON 或 --input JSON_FILE] （仅 HARNESS_RUNTIME_MODE=rust-http）',
      'maintenance cutover-audit --db MAIN_DB （只读审计停机并 checkpoint 后的默认库及保存库）',
      'maintenance discard-dispatch --db SESSION_DB --id ID [--apply PREVIEW_TOKEN] （默认只读预览，应用前停服）',
      'acceptance prepare|status|snapshot CAMPAIGN CASE ROUND',
      'acceptance bind CAMPAIGN CASE ROUND SESSION_UUID',
      'acceptance compare CAMPAIGN CASE OLD_ROUND NEW_ROUND',
      'init-db --db MAIN_DB （仅创建新库，不覆盖已有库）'],
      defaults: {config: 'configs/teamharness.example.json', database: 'var/data/harness.sqlite'},
      runtime: 'HARNESS_RUNTIME_MODE=rust-http：api 只请求 HARNESS_RUST_HTTP_ORIGIN；Node 本地 server/agent/serve 已删除，不回退 Node',
      network: '示例配置关闭网络；真实请求需单独授权'};
  }
  if (command === 'acceptance') {
    const {acceptance} = await import('./acceptance.mjs');
    return acceptance(args.slice(1), {projectRoot});
  }
  if (command === 'maintenance') {
    const {maintenance} = await import('../../infrastructure/maintenance.mjs');
    const result = maintenance(args.slice(1));
    if (result.operation === 'cutover-audit' && !result.ready) process.exitCode = 2;
    return result;
  }
  if (command === 'init-db') {
    if (args.length !== 3 || args[1] !== '--db' || !args[2]) throw new Error('用法：init-db --db MAIN_DB');
    const {initializeDatabase} = await import('./init-db.mjs');
    return initializeDatabase(path.resolve(args[2]));
  }
  if (command === 'api') {
    const mode = process.env.HARNESS_RUNTIME_MODE ?? 'node';
    if (mode !== 'rust-http') {
      throw Object.assign(new Error('Node 本地服务已删除；api 仅支持 HARNESS_RUNTIME_MODE=rust-http'),
        {code: 'runtime_removed'});
    }
    const {dispatchRustHttp} = await import('./rust-http.mjs');
    return dispatchRustHttp(args.slice(1), process.env.HARNESS_RUST_HTTP_ORIGIN);
  }
  const configFile = option(args, 'file', path.join(projectRoot, 'configs/teamharness.example.json'));
  const settings = loadConfig(configFile, option(args, 'profile'));
  if (command === 'config') return effectiveConfig(settings);
  throw new Error(`未知命令: ${command}`);
}

const entryPath = process.argv[1] ? (() => {
  try { return fs.realpathSync(path.resolve(process.argv[1])); }
  catch { return path.resolve(process.argv[1]); }
})() : '';
const modulePath = (() => {
  try { return fs.realpathSync(fileURLToPath(import.meta.url)); }
  catch { return fileURLToPath(import.meta.url); }
})();
if (entryPath && entryPath === modulePath) {
  // 进程级兜底：记录（脱敏）后再退出，不让后台异常静默消失。
  const reportCrash = error => console.error(JSON.stringify({error: error?.code || error?.name,
    message: redact(String(error?.message ?? error))}));
  process.on('unhandledRejection', reportCrash);
  process.on('uncaughtException', error => { reportCrash(error); process.exitCode = 1; });
  main(process.argv.slice(2)).then(result => console.log(JSON.stringify(redactValue(result), null, 2)))
    .catch(error => {
      console.error(JSON.stringify({error: error.code || error.name, message: redact(error.message)}));
      process.exitCode = 1;
    });
}
