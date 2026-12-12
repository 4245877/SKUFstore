// Local plumbing for browser-fullstack.mjs: a GitHub-Pages-like static server, a
// proxy that can break the network in front of the real API, and a client for the
// control port of the SKUFnya test stand (apps/api/test/fullstack-stand.ts).
// Everything binds to loopback. Nothing here may point at the live shop.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const storefront = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const port = (name, fallback) => Number(process.env[name] || fallback);
export const ports = {
  site: port('FULLSTACK_SITE_PORT', 54380),
  proxy: port('FULLSTACK_PROXY_PORT', 54381),
  api: port('FULLSTACK_API_PORT', 54382),
  control: port('FULLSTACK_CONTROL_PORT', 54383),
};
// `localhost`, not 127.0.0.1: the session cookie is Secure, and Chromium accepts
// such a cookie over plain HTTP only from localhost.
export const siteOrigin = `http://localhost:${ports.site}`;
export const apiOrigin = `http://localhost:${ports.proxy}`;
// The proxy plays Google's consent page under its other name: to the browser it is
// another site, as Google is. Nobody but this process is ever asked to sign in.
const GOOGLE = 'https://accounts.google.com/';
const googleOrigin = `http://127.0.0.1:${ports.proxy}`;

// Chromium silently repeats a request, POST included, when a reused connection dies
// before the answer. One connection per request keeps a lost answer lost.
const FRESH = { Connection: 'close' };

const listen = (server, at) => new Promise((resolve, reject) => {
  server.once('error', reject);
  server.listen(at, '127.0.0.1', resolve);
});
const close = server => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });

/** Asks the stand to do what a customer cannot do through the shop. */
export async function control(operation, body = {}) {
  const response = await fetch(`http://127.0.0.1:${ports.control}/${operation}`, { method: 'POST', body: JSON.stringify(body) });
  const result = await response.json();
  assert.ok(response.ok, `${operation}: ${JSON.stringify(result)}`);
  return result;
}

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'application/javascript', '.css': 'text/css', '.xml': 'application/xml',
  '.json': 'application/json', '.txt': 'text/plain; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon',
  '.webp': 'image/webp', '.woff2': 'font/woff2' };

/** Serves a static export the way GitHub Pages does: directory redirects and 404.html. */
export async function startSite(root) {
  const site = { root };
  const server = http.createServer((request, response) => {
    const url = new URL(request.url, siteOrigin);
    const pathname = decodeURIComponent(url.pathname);
    let file = path.join(site.root, pathname);
    if (!file.startsWith(site.root)) { response.writeHead(400).end(); return; }
    if (fs.existsSync(file) && fs.statSync(file).isDirectory()) {
      if (!pathname.endsWith('/')) { response.writeHead(301, { Location: `${url.pathname}/${url.search}` }).end(); return; }
      file = path.join(file, 'index.html');
    }
    const found = fs.existsSync(file);
    if (!found) file = path.join(site.root, '404.html');
    response.writeHead(found ? 200 : 404, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream' });
    fs.createReadStream(file).pipe(response);
  });
  await listen(server, ports.site);
  return Object.assign(site, { close: () => close(server) });
}

/** What Google shows, reduced to its two answers. The addresses are those the API has asked for. */
function consentPage(query) {
  const link = (id, answer) => {
    const back = new URLSearchParams({ ...answer, state: query.get('state') });
    return `<a id="${id}" href="${query.get('redirect_uri')}?${back.toString().replaceAll('&', '&amp;')}">${id}</a>`;
  };
  return `<!doctype html><title>Google</title>${link('deny', { error: 'access_denied' })} ${link('allow', { code: 'stand-code' })}`;
}

/**
 * Forwards to the real API and records every call. `fail()` adds a rule for the
 * next matching requests; the browser sees a genuine network effect:
 *   drop   – the connection dies before the API hears about the request
 *   lose   – the API completes the request, the answer never arrives
 *   status – an HTTP error, with the CORS headers a real answer would carry
 *   hold   – the answer waits until `rule.release()`
 *   delay  – the request reaches the API `delayMs` later
 *   stall  – the request reaches the API only after `rule.release()`
 */
export async function startProxy() {
  const proxy = { offline: false, clientIp: '10.77.0.1', calls: [], rules: [], refusals: [], brokeConnections: false };
  const server = http.createServer((request, response) => {
    const chunks = [];
    request.on('data', chunk => chunks.push(chunk));
    request.on('end', () => { void handle(request, response, Buffer.concat(chunks)).catch(() => request.socket.destroy()); });
  });

  async function handle(request, response, body) {
    const url = new URL(request.url, apiOrigin);
    const preflight = request.method === 'OPTIONS' && 'access-control-request-method' in request.headers;
    const call = { method: request.method, path: url.pathname, search: url.search, preflight, contentType: request.headers['content-type'] ?? null,
      idempotencyKey: request.headers['idempotency-key'] ?? null, body: body.toString('utf8'), at: Date.now(), status: null };
    proxy.calls.push(call);
    if (proxy.offline) { call.status = 'offline'; proxy.brokeConnections = true; request.socket.destroy(); return; }
    if (url.pathname === '/google-consent') { response.writeHead(200, { ...FRESH, 'Content-Type': 'text/html' }).end(consentPage(url.searchParams)); return; }
    // Delivery directories would make the stand call outside providers.
    if (/^\/api\/(nova-poshta|shipping\/(nova|ukr))/.test(url.pathname)) { answer(request, response, 503, { error: 'DIRECTORY_DISABLED' }); call.status = 503; return; }

    const rule = preflight ? undefined : proxy.rules.find(item => item.left > 0 && item.method === request.method && item.path.test(url.pathname));
    if (rule) { rule.left -= 1; rule.hits += 1; call.rule = rule.action; }
    if (rule?.action === 'drop' || rule?.action === 'lose') proxy.brokeConnections = true;
    if (rule?.action === 'drop') { call.status = 'dropped'; request.socket.destroy(); return; }
    if (rule?.action === 'status') { call.status = rule.status; answer(request, response, rule.status, rule.body ?? { error: 'INTERNAL_SERVER_ERROR', message: 'Something went wrong' }); return; }
    if (rule?.action === 'delay') await new Promise(resolve => setTimeout(resolve, rule.delayMs));
    if (rule?.action === 'stall') await rule.released;

    const { statusCode, headers, payload } = await forward(request, body);
    call.status = statusCode;
    if (headers.location?.startsWith(GOOGLE)) headers.location = `${googleOrigin}/google-consent${new URL(headers.location).search}`;
    if (statusCode >= 400) proxy.refusals.push(call);
    if (rule?.action === 'lose') { call.status = `lost ${statusCode}`; request.socket.destroy(); return; }
    if (rule?.action === 'hold') await rule.released;
    if (!response.destroyed) response.writeHead(statusCode, { ...headers, ...FRESH }).end(payload);
  }

  function forward(request, body) {
    return new Promise((resolve, reject) => {
      const upstream = http.request({ host: '127.0.0.1', port: ports.api, method: request.method, path: request.url,
        headers: { ...request.headers, 'x-forwarded-for': proxy.clientIp, connection: 'close' } }, reply => {
        const parts = [];
        reply.on('data', part => parts.push(part));
        reply.on('end', () => {
          const headers = { ...reply.headers };
          for (const hop of ['connection', 'keep-alive', 'transfer-encoding']) delete headers[hop];
          resolve({ statusCode: reply.statusCode, headers, payload: Buffer.concat(parts) });
        });
        reply.on('error', reject);
      });
      upstream.on('error', reject);
      upstream.end(body);
    });
  }

  function answer(request, response, status, body) {
    const origin = request.headers.origin;
    response.writeHead(status, { ...FRESH, 'Content-Type': 'application/json', ...(origin === siteOrigin
      ? { 'Access-Control-Allow-Origin': origin, 'Access-Control-Allow-Credentials': 'true', Vary: 'Origin' } : {}) }).end(JSON.stringify(body));
  }

  await listen(server, ports.proxy);
  return Object.assign(proxy, {
    fail(method, pathPattern, action, options = {}) {
      const rule = { method, path: pathPattern, action, left: options.times ?? 1, hits: 0, ...options };
      rule.released = new Promise(resolve => { rule.release = resolve; });
      proxy.rules.push(rule);
      return rule;
    },
    reset(clientIp) {
      for (const rule of proxy.rules) rule.release();
      Object.assign(proxy, { offline: false, calls: [], rules: [], refusals: [], brokeConnections: false, clientIp });
    },
    /** Real requests, without CORS preflights. */
    requests: (method, pathPattern) => proxy.calls.filter(call => !call.preflight && call.method === method && pathPattern.test(call.path)),
    preflights: () => proxy.calls.filter(call => call.preflight),
    close: () => close(server),
  });
}

function run(command, args, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd: storefront, env, stdio: 'inherit' });
    child.on('error', reject);
    child.on('exit', code => code === 0 ? resolve() : reject(new Error(`${args[0]} exited with ${code}`)));
  });
}

/** The official Pages build, pointed at the proxy. It needs the stand running. */
export async function buildExport() {
  const env = { ...process.env, DEPLOY_TARGET: 'pages', NEXT_PUBLIC_API_URL: apiOrigin, NEXT_TELEMETRY_DISABLED: '1' };
  delete env.CATALOG_REDIRECTS_FILE;
  fs.rmSync(path.join(storefront, '.next'), { recursive: true, force: true });
  await run(process.execPath, ['node_modules/next/dist/bin/next', 'build'], env);
  await run(process.execPath, ['scripts/finalize-export.mjs'], env);
  return path.join(storefront, 'out');
}
