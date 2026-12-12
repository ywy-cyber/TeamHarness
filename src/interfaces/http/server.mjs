import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import {ensure, HarnessError, redact, redactValue} from '../../infrastructure/config.mjs';

const CONTENT_TYPES = new Map([
  ['.html', 'text/html; charset=utf-8'],
  ['.js', 'text/javascript; charset=utf-8'],
  ['.css', 'text/css; charset=utf-8'],
  ['.json', 'application/json; charset=utf-8'],
  ['.txt', 'text/plain; charset=utf-8'],
  ['.svg', 'image/svg+xml'],
  ['.png', 'image/png'],
  ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'],
  ['.webp', 'image/webp'],
  ['.ico', 'image/x-icon'],
  ['.woff', 'font/woff'],
  ['.woff2', 'font/woff2'],
  ['.map', 'application/json; charset=utf-8'],
]);

const CSP = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-inline'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "font-src 'self' data:",
  "connect-src 'self'",
  "media-src 'self'",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join('; ');

export async function handle(application, request) {
  try {
    const result = await application.dispatch(request.method, request.path, request.body);
    return {status: 200, body: redactValue(result)};
  } catch (error) {
    if (error instanceof HarnessError) {
      const status = error.code === 'not_found' ? 404 : error.code === 'conflict' ? 409 : 400;
      return {status,
        body: {error: redact(error.code), message: redact(error.message)}};
    }
    // 未归类异常是真正的服务端故障，不能伪装成 400 业务拒绝。
    console.error(JSON.stringify({scope: 'http', error: error?.code || error?.name,
      message: String(error?.message ?? error).slice(0, 500)}));
    return {status: 500, body: {error: 'internal', message: '服务端内部错误'}};
  }
}

async function resolveStatic(staticRoot, pathname) {
  let decoded;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    decoded = pathname;
  }
  const relative = decoded === '/' ? 'index.html' : decoded.replace(/^\/+/, '');
  const candidates = [relative];
  if (!path.extname(relative)) {
    candidates.push(`${relative}.html`, path.join(relative, 'index.html'));
  }
  for (const candidate of candidates) {
    const full = path.resolve(staticRoot, candidate);
    ensure(full === staticRoot || full.startsWith(`${staticRoot}${path.sep}`), 'not_found', '页面不存在');
    try {
      const info = await fs.stat(full);
      if (info.isFile()) return full;
    } catch {
      // try the next candidate
    }
  }
  throw Object.assign(new Error('页面不存在'), {code: 'not_found'});
}

export function server(application, interfacesDirectory, port = 8765, {token = null} = {}) {
  const staticRoot = path.join(interfacesDirectory, 'web', 'out');
  return http.createServer(async (request, response) => {
    try {
      const host = `127.0.0.1:${port}`;
      ensure(request.headers.host === host, 'host', '仅接受已配置本机Host');
      ensure(!request.headers.origin || request.headers.origin === `http://${host}`, 'origin', '拒绝跨站请求');
      const url = new URL(request.url, `http://${host}`);
      // 运维健康检查：不写库、不依赖业务状态，供启动脚本与监控探活。
      if (url.pathname === '/api/health') {
        response.writeHead(200, {'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store'});
        response.end(JSON.stringify({status: 'ok', uptime_seconds: Math.round(process.uptime()),
          pid: process.pid, now: Date.now()}));
        return;
      }
      if (url.pathname.startsWith('/api/')) {
        // 本地令牌：浏览器首次打开页面会拿到 HttpOnly cookie；命令行调用带 X-Harness-Token 头。
        requireLocalToken(request, token);
        const chunks = [];
        let size = 0;
        for await (const chunk of request) {
          size += chunk.length;
          ensure(size <= 100000, 'body_limit', '请求体过大');
          chunks.push(chunk);
        }
        // 一次性解码：逐块 toString 会在多字节字符跨块时产生 U+FFFD。
        const content = Buffer.concat(chunks).toString('utf8');
        let body = {};
        if (content) {
          try { body = JSON.parse(content); }
          catch { throw new HarnessError('config', '请求体不是合法 JSON'); }
        }
        const result = await handle(application, {method: request.method, path: url.pathname + url.search,
          body});
        response.writeHead(result.status, {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
        });
        response.end(JSON.stringify(result.body));
      } else {
        const file = await resolveStatic(staticRoot, url.pathname);
        const content = await fs.readFile(file);
        const headers = {
          'Content-Type': CONTENT_TYPES.get(path.extname(file)) ?? 'application/octet-stream',
          'Content-Security-Policy': CSP,
          'X-Content-Type-Options': 'nosniff',
          'Referrer-Policy': 'no-referrer',
          'Cache-Control': 'no-store',
        };
        // 页面响应顺便下发本地令牌 cookie（HttpOnly + SameSite=Strict），前端同源 fetch 自动携带。
        if (token) headers['Set-Cookie'] = `harness_token=${token}; HttpOnly; SameSite=Strict; Path=/`;
        response.writeHead(200, headers);
        response.end(content);
      }
    } catch (error) {
      const missing = error.code === 'not_found' || error.code === 'ENOENT';
      if (missing && !request.url.startsWith('/api/')) {
        const message = '前端尚未构建。请先执行：pnpm --dir src/interfaces/web build';
        response.writeHead(404, {'Content-Type': 'text/plain; charset=utf-8'});
        response.end(message);
        return;
      }
      response.writeHead(missing ? 404 : error.code === 'auth' ? 401 : 400,
        {'Content-Type': 'application/json'});
      response.end(JSON.stringify({error: redact(error.code || error.name), message: redact(error.message)}));
    }
  });
}

/** 本地令牌校验：cookie（浏览器）或 X-Harness-Token（命令行）；未配置 token 时放行（测试/CLI）。 */
function requireLocalToken(request, token) {
  if (!token) return;
  const header = request.headers['x-harness-token'];
  const provided = typeof header === 'string' ? header.trim() : parseCookie(request.headers.cookie, 'harness_token');
  ensure(provided === token, 'auth',
    '需要本地访问令牌：浏览器先打开一次页面，命令行请带 X-Harness-Token 头');
}

function parseCookie(raw, name) {
  if (typeof raw !== 'string') return null;
  for (const part of raw.split(';')) {
    const index = part.indexOf('=');
    if (index < 0) continue;
    if (part.slice(0, index).trim() === name) return part.slice(index + 1).trim();
  }
  return null;
}
