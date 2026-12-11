#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {loadConfig, loadProfiles, effectiveConfig, redact, redactValue} from '../../infrastructure/config.mjs';
import {withSessionAdmission} from '../../prototypes/session-admission-entry/index.mjs';

export const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

function option(args, name, fallback) {
  const index = args.indexOf(`--${name}`);
  return index < 0 ? fallback : args[index + 1];
}

export async function main(args) {
  const command = args[0] || 'help';
  if (command === 'help') {
    return {entry: 'node src/interfaces/cli/main.mjs', commands: ['config [--file FILE] [--profile NAME]',
      'agent --file FILE --prompt TEXT [--session ID]', 'accept --stage P1|P2|P3|P4|P5|P6|P7|P8|V1|V2|V3|V4|V5|V6|V7|V8|V9|conversations|trace|cancel-generation|command-idempotency|dispatch-recovery|session-broadcast|maintenance|all',
      'api --method GET|POST|PATCH|DELETE --path /api/tasks --body JSON [--input JSON_FILE] [--db FILE]',
      'maintenance remove-baizhi-browser-smoke --db MAIN_DB [--apply] （默认只读预览，应用前停服）',
      'maintenance cutover-audit --db MAIN_DB （只读审计停机并 checkpoint 后的默认库及保存库）',
      'workspace-role-preview --enable --helper ABSOLUTE_BINARY --scope JSON （仅可信本地父进程；目录 FD 3，stdin 确认，不发模型）',
      'serve [--file FILE] --port PORT （由 project-launcher 调用）'],
      defaults: {config: 'configs/teamharness.example.json', serve: 'configs/teamharness.json',
        database: 'var/data/harness.sqlite'},
      runtime: 'HARNESS_RUNTIME_MODE=rust-http：api 只请求 HARNESS_RUST_HTTP_ORIGIN；agent/serve 不回退 Node',
      network: '示例配置关闭网络；真实请求需单独授权'};
  }
  if (command === 'accept') {
    const {accept} = await import('../../../tests/accept.mjs');
    return accept(option(args, 'stage', 'all'), projectRoot);
  }
  if (command === 'maintenance') {
    const {maintenance} = await import('../../infrastructure/maintenance.mjs');
    const result = maintenance(args.slice(1));
    if (result.operation === 'cutover-audit' && !result.ready) process.exitCode = 2;
    return result;
  }
  if (command === 'workspace-role-preview') {
    const {previewWorkspaceRole} = await import('./workspace-role-operator.mjs');
    return previewWorkspaceRole(args.slice(1));
  }
  if (['api', 'agent', 'serve'].includes(command)) {
    const mode = process.env.HARNESS_RUNTIME_MODE ?? 'node';
    if (mode === 'rust-http') {
      const {dispatchRustHttp, runtimeError} = await import('./rust-http.mjs');
      if (command !== 'api') throw runtimeError('rust_cli_unavailable', `Rust HTTP 模式不支持 CLI ${command}；不会回退 Node 运行时`);
      return dispatchRustHttp(args.slice(1), process.env.HARNESS_RUST_HTTP_ORIGIN);
    }
    if (mode !== 'node') throw Object.assign(new Error('未知 HARNESS_RUNTIME_MODE；不会打开本地数据库'),
      {code: 'rust_cli_config'});
  }
  const configFile = option(args, 'file', path.join(projectRoot, 'configs',
    command === 'serve' ? 'teamharness.json' : 'teamharness.example.json'));
  const settings = loadConfig(configFile, option(args, 'profile'));
  if (command === 'config') return effectiveConfig(settings);
  if (['api', 'agent', 'serve'].includes(command)) {
    const {Store} = await import('../../infrastructure/store.mjs');
    const {ConversationApplication} = await import('../../application/conversations.mjs');
    const databasePath = option(args, 'db', path.join(projectRoot, 'var/data/harness.sqlite'));
    const catalog = loadProfiles(configFile);
    const store = new Store(databasePath);
    const application = new ConversationApplication(store, settings, {databasePath,
      presets: catalog.presets, profiles: catalog.profiles,
      defaultProfile: catalog.active, activeProfile: option(args, 'profile')});
    const admission = withSessionAdmission(application);
    if (command === 'serve') {
      if (process.env.HARNESS_LAUNCHER_APPROVED !== '1') {
        store.close();
        throw new Error('服务未获启动授权；只能由登记的project-launcher在批准后调用');
      }
      const port = Number(option(args, 'port', '8765'));
      const {server} = await import('../http/server.mjs');
      const instance = server(admission, path.join(projectRoot, 'src/interfaces'), port);
      instance.listen(port, '127.0.0.1', () => application.recoverTeamDispatch());
      return {service: 'starting', host: '127.0.0.1', port};
    }
    try {
      if (command === 'agent') {
        const id = option(args, 'session') || application.runtime.session(application.settings).id;
        const abort = () => application.runtime.control(id, 'cancel');
        process.once('SIGINT', abort);
        try {
          const result = await application.runtime.prompt(id, option(args, 'prompt', ''));
          if (result.status !== 'ended') process.exitCode = 1;
          return result;
        } finally { process.removeListener('SIGINT', abort); }
      }
      const input = option(args, 'input');
      const body = input ? JSON.parse(fs.readFileSync(input, 'utf8')) : JSON.parse(option(args, 'body', '{}'));
      return await admission.dispatch(option(args, 'method', 'GET'), option(args, 'path', '/api/tasks'), body);
    } finally {
      await application.waitForTeamWork();
      application.closeConversations();
      store.close();
    }
  }
  throw new Error(`未知命令: ${command}`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then(result => console.log(JSON.stringify(redactValue(result), null, 2)))
    .catch(error => {
      console.error(JSON.stringify({error: error.code || error.name, message: redact(error.message)}));
      process.exitCode = 1;
    });
}
