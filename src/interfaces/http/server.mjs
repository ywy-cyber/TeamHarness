import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import {ensure, redact, redactValue} from '../../infrastructure/config.mjs';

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
    return {status: error.code === 'not_found' ? 404 : 400,
      body: {error: redact(error.code || error.name), message: redact(error.message)}};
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

export function server(application, interfacesDirectory, port = 8765) {
  const staticRoot = path.join(interfacesDirectory, 'web', 'out');
  return http.createServer(async (request, response) => {
    try {
      const host = `127.0.0.1:${port}`;
      ensure(request.headers.host === host, 'host', '仅接受已配置本机Host');
      ensure(!request.headers.origin || request.headers.origin === `http://${host}`, 'origin', '拒绝跨站请求');
      const url = new URL(request.url, `http://${host}`);
      if (url.pathname.startsWith('/api/')) {
        let content = '';
        for await (const chunk of request) {
          content += chunk.toString();
          ensure(Buffer.byteLength(content) <= 100000, 'body_limit', '请求体过大');
        }
        const result = await handle(application, {method: request.method, path: url.pathname + url.search,
          body: content ? JSON.parse(content) : {}});
        response.writeHead(result.status, {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
        });
        response.end(JSON.stringify(result.body));
      } else {
        const file = await resolveStatic(staticRoot, url.pathname);
        const content = await fs.readFile(file);
        response.writeHead(200, {
          'Content-Type': CONTENT_TYPES.get(path.extname(file)) ?? 'application/octet-stream',
          'Content-Security-Policy': CSP,
          'X-Content-Type-Options': 'nosniff',
          'Referrer-Policy': 'no-referrer',
          'Cache-Control': 'no-store',
        });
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
      response.writeHead(missing ? 404 : 400, {'Content-Type': 'application/json'});
      response.end(JSON.stringify({error: redact(error.code || error.name), message: redact(error.message)}));
    }
  });
}
