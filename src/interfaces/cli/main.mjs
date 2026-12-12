#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import {randomBytes} from 'node:crypto';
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
    // 供应商凭据存放在独立文件，启动时注入环境变量；主配置只保留 env: 引用。
    const credentialsFile = path.join(path.dirname(configFile), 'teamharness.credentials.json');
    if (fs.existsSync(credentialsFile)) {
      try {
        const credentials = JSON.parse(fs.readFileSync(credentialsFile, 'utf8'));
        for (const [name, value] of Object.entries(credentials)) {
          if (typeof value === 'string' && value && !process.env[name]) process.env[name] = value;
        }
      } catch { /* 文件损坏不阻断启动；缺凭据会在状态里显示 missing_credential */ }
    }
    const catalog = loadProfiles(configFile);
    const store = new Store(databasePath);
    const application = new ConversationApplication(store, settings, {databasePath, configFile,
      presets: catalog.presets, profiles: catalog.profiles,
      defaultProfile: catalog.active, activeProfile: option(args, 'profile')});
    const admission = withSessionAdmission(application);
    if (command === 'serve') {
      if (process.env.HARNESS_LAUNCHER_APPROVED !== '1') {
        store.close();
        throw new Error('服务未获启动授权；只能由登记的project-launcher在批准后调用');
      }
      const port = Number(option(args, 'port', '8765'));
      // 本地访问令牌：首次生成后落 var/data/http-token，浏览器经 cookie、命令行经头携带。
      const tokenFile = path.join(projectRoot, 'var/data/http-token');
      fs.mkdirSync(path.dirname(tokenFile), {recursive: true});
      let localToken = '';
      try { localToken = fs.readFileSync(tokenFile, 'utf8').trim(); } catch { localToken = ''; }
      if (localToken.length < 32) {
        localToken = randomBytes(32).toString('hex');
        fs.writeFileSync(tokenFile, `${localToken}\n`, 'utf8');
      }
      const {server} = await import('../http/server.mjs');
      const instance = server(admission, path.join(projectRoot, 'src/interfaces'), port, {token: localToken});
      instance.listen(port, '127.0.0.1', () => application.recoverTeamDispatch());
      // 优雅退出：停止接收新请求、等团队工作收尾、关闭数据库；超时兜底强制退出。
      const shutdown = signal => {
        console.error(JSON.stringify({scope: 'shutdown', signal}));
        instance.close(() => {
          Promise.resolve()
            .then(() => application.waitForTeamWork?.())
            .catch(() => {})
            .finally(() => {
              try { application.closeConversations?.(); } catch { /* 已关闭 */ }
              try { store.close(); } catch { /* 已关闭 */ }
              process.exit(0);
            });
        });
        setTimeout(() => process.exit(0), 5000).unref();
      };
      process.once('SIGINT', () => shutdown('SIGINT'));
      process.once('SIGTERM', () => shutdown('SIGTERM'));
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
