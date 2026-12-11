import {readFileSync} from 'node:fs';
import {request} from 'node:http';

export const runtimeError = (code, message) => Object.assign(new Error(message), {code});
const configError = message => runtimeError('rust_cli_config', message);

function parse(args) {
  const options = new Map();
  for (let index = 0; index < args.length; index += 2) {
    const flag = args[index];
    if (['--db', '--file', '--profile'].includes(flag)) {
      throw configError(`Rust HTTP 模式由宿主管理数据库和配置，不接受 ${flag}`);
    }
    if (!['--method', '--path', '--body', '--input'].includes(flag) || options.has(flag) || args[index + 1] === undefined) {
      throw configError('Rust HTTP API 参数无效或重复');
    }
    options.set(flag, args[index + 1]);
  }
  const method = options.get('--method') ?? 'GET';
  if (!['GET', 'POST', 'PATCH', 'DELETE'].includes(method)) throw configError('不支持的 HTTP 方法');
  const endpoint = options.get('--path') ?? '/api/tasks';
  if (!endpoint.startsWith('/api/') || /[\s\\#\p{Cc}]/u.test(endpoint)) throw configError('需要相对 /api/ 路径');
  if (options.has('--body') && options.has('--input')) throw configError('--body 与 --input 只能选其一');
  return {options, method, endpoint};
}

export async function dispatchRustHttp(args, origin) {
  const port = /^http:\/\/127\.0\.0\.1:([1-9]\d{0,4})\/?$/.exec(origin ?? '')?.[1];
  if (!port || Number(port) > 65535) throw configError('HARNESS_RUST_HTTP_ORIGIN 必须为明确的 http://127.0.0.1:PORT');
  const {options, method, endpoint} = parse(args);
  const input = options.has('--input') ? readFileSync(options.get('--input'), 'utf8') : options.get('--body');
  const body = input === undefined && method === 'GET' ? undefined : JSON.stringify(JSON.parse(input ?? '{}'));
  return new Promise((resolve, reject) => {
    const unavailable = () => reject(runtimeError('rust_cli_transport', method === 'GET'
      ? 'Rust HTTP 宿主不可用；未回退 Node'
      : 'Rust HTTP 未返回完整响应；写入结果未知，请核对后再操作，未重试或回退 Node'));
    const outgoing = request({hostname: '127.0.0.1', port, path: encodeURIPath(endpoint), method, agent: false,
      signal: AbortSignal.timeout(method === 'POST' && /\/run(?:\?|$)/.test(endpoint) ? 310_000 : 30_000),
      headers: body === undefined ? undefined : {'content-type': 'application/json', 'content-length': Buffer.byteLength(body)}},
    response => {
      response.on('error', unavailable);
      response.setEncoding('utf8');
      let raw = '';
      response.on('data', chunk => { raw += chunk; });
      response.on('end', () => {
        let payload;
        try { payload = JSON.parse(raw); } catch { unavailable(); return; }
        if (response.statusCode >= 200 && response.statusCode < 300) resolve(payload);
        else if (response.statusCode >= 400 && typeof payload?.error === 'string' && typeof payload.message === 'string') {
          reject(runtimeError(payload.error, payload.message));
        } else unavailable();
      });
    });
    outgoing.on('error', unavailable);
    outgoing.end(body);
  });
}

function encodeURIPath(endpoint) {
  return endpoint.replace(/[^\x21-\x7e]+/gu, part => encodeURIComponent(part));
}
