// Security regression tests for standalone server, CDP pin, config key filtering, and Web UI XSS safety.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { readFileSync } from 'node:fs';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { createStandaloneServer, MAX_STANDALONE_BODY_BYTES } from '../packages/agy/sidecars/codex_micro/standalone-server.mjs';
import { isLoopbackWsUrl } from '../packages/agy/sidecars/codex_micro/cdp-pin.mjs';
import * as orcaConfig from '../packages/orca/src/config.mjs';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));

function rawHttpRequest({ port, method = 'GET', path = '/', headers = {}, body = null, chunked = false }) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        resolve({
          status: res.statusCode,
          headers: res.headers,
          body: Buffer.concat(chunks).toString('utf8'),
        });
      });
    });
    req.on('error', (err) => {
      // Server may intentionally close connection after 413 on oversized streaming body.
      if (err.code === 'ECONNRESET' || err.code === 'EPIPE') return;
      reject(err);
    });
    if (body !== null) {
      if (chunked) {
        req.useChunkedEncodingByDefault = true;
        req.setHeader('Transfer-Encoding', 'chunked');
        const buf = Buffer.isBuffer(body) ? body : Buffer.from(body);
        const step = 16 * 1024;
        for (let i = 0; i < buf.length; i += step) {
          req.write(buf.subarray(i, i + step));
        }
      } else {
        req.write(body);
      }
    }
    req.end();
  });
}

test('standalone server enforces auth token, Host, Origin, Content-Type, and 64 KB body limit', async (t) => {
  const pages = new Map([
    ['/', () => ({ contentType: 'text/html; charset=utf-8', body: '<!doctype html><html><head><title>Test</title></head><body>ok</body></html>' })],
    ['/preload.js', () => ({ contentType: 'application/javascript; charset=utf-8', body: '' })],
  ]);
  const apis = new Map([
    ['/styles.css', new Map([['GET', () => ({ contentType: 'text/css; charset=utf-8', body: 'body{}' })]])],
    ['/api/state', new Map([['GET', () => ({ ok: true, state: 'ready' })]])],
    ['/api/simulate-key', new Map([['POST', (data) => ({ ok: true, echoed: data })]])],
  ]);

  const { server, token } = createStandaloneServer({ pages, apis });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const port = server.address().port;

  // 1. Index page injects per-run token in <meta>; /preload.js does NOT expose it.
  const indexRes = await rawHttpRequest({ port, path: '/', headers: { Host: `127.0.0.1:${port}` } });
  assert.equal(indexRes.status, 200);
  assert.ok(indexRes.body.includes(`<meta name="sidecar-token" content="${token}">`));

  const preloadRes = await rawHttpRequest({ port, path: '/preload.js', headers: { Host: `127.0.0.1:${port}` } });
  assert.equal(preloadRes.status, 200);
  assert.equal(preloadRes.body.includes(token), false);

  // 2. Static assets work with valid Host without token, reject bad Host.
  const cssOk = await rawHttpRequest({ port, path: '/styles.css', headers: { Host: `localhost:${port}` } });
  assert.equal(cssOk.status, 200);
  const cssBadHost = await rawHttpRequest({ port, path: '/styles.css', headers: { Host: `evil.example:${port}` } });
  assert.equal(cssBadHost.status, 403);

  // 3. Invalid Host is rejected on / and /api/* (DNS rebinding protection).
  for (const badHost of [`evil.example:${port}`, `127.0.0.1:${port + 1}`, '127.0.0.1', 'localhost']) {
    const r1 = await rawHttpRequest({ port, path: '/', headers: { Host: badHost } });
    assert.equal(r1.status, 403, `expected 403 on / for Host=${badHost}`);
    const r2 = await rawHttpRequest({
      port,
      path: '/api/state',
      headers: { Host: badHost, 'X-Sidecar-Token': token },
    });
    assert.equal(r2.status, 403, `expected 403 on /api/state for Host=${badHost}`);
  }
  // Empty Host header via raw HTTP/1.1 socket (Node's http.request auto-fills falsy Host).
  const emptyHostStatus = await new Promise((resolve, reject) => {
    const sock = net.connect(port, '127.0.0.1', () => {
      sock.write('GET / HTTP/1.1\r\nHost:\r\nConnection: close\r\n\r\n');
    });
    let raw = '';
    sock.setEncoding('utf8');
    sock.on('data', (c) => { raw += c; });
    sock.on('end', () => resolve(raw.split('\r\n')[0]));
    sock.on('error', reject);
  });
  assert.match(emptyHostStatus, /^HTTP\/1\.1 403 /);

  // 4. Auth token required on /api/* GET and POST routes.
  const noTokGet = await rawHttpRequest({ port, path: '/api/state', headers: { Host: `127.0.0.1:${port}` } });
  assert.equal(noTokGet.status, 401);
  const badTokGet = await rawHttpRequest({
    port,
    path: '/api/state',
    headers: { Host: `127.0.0.1:${port}`, 'X-Sidecar-Token': 'wrong-token' },
  });
  assert.equal(badTokGet.status, 401);
  const okGet = await rawHttpRequest({
    port,
    path: '/api/state',
    headers: { Host: `localhost:${port}`, 'X-Sidecar-Token': token },
  });
  assert.equal(okGet.status, 200);
  assert.deepEqual(JSON.parse(okGet.body), { ok: true, state: 'ready' });

  const noTokPost = await rawHttpRequest({
    port,
    method: 'POST',
    path: '/api/simulate-key',
    headers: { Host: `127.0.0.1:${port}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ logicalKey: 'cmd_1' }),
  });
  assert.equal(noTokPost.status, 401);

  // 5. Origin and Sec-Fetch-Site validation.
  for (const badOrigin of ['https://evil.example', 'null', `http://127.0.0.1:${port + 1}`, `https://localhost:${port}`]) {
    const r = await rawHttpRequest({
      port,
      method: 'POST',
      path: '/api/simulate-key',
      headers: {
        Host: `127.0.0.1:${port}`,
        Origin: badOrigin,
        'X-Sidecar-Token': token,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ logicalKey: 'cmd_1' }),
    });
    assert.equal(r.status, 403, `expected 403 for Origin=${badOrigin}`);
  }
  const crossSiteRes = await rawHttpRequest({
    port,
    method: 'POST',
    path: '/api/simulate-key',
    headers: {
      Host: `127.0.0.1:${port}`,
      'Sec-Fetch-Site': 'cross-site',
      'X-Sidecar-Token': token,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ logicalKey: 'cmd_1' }),
  });
  assert.equal(crossSiteRes.status, 403);

  for (const goodOrigin of [`http://127.0.0.1:${port}`, `http://localhost:${port}`]) {
    const r = await rawHttpRequest({
      port,
      method: 'POST',
      path: '/api/simulate-key',
      headers: {
        Host: `127.0.0.1:${port}`,
        Origin: goodOrigin,
        'X-Sidecar-Token': token,
        'Content-Type': 'application/json; charset=utf-8',
      },
      body: JSON.stringify({ logicalKey: 'cmd_1' }),
    });
    assert.equal(r.status, 200);
    assert.deepEqual(JSON.parse(r.body), { ok: true, echoed: { logicalKey: 'cmd_1' } });
  }

  // 6. Content-Type: application/json required on POST routes.
  for (const badCt of ['text/plain', 'application/x-www-form-urlencoded', '']) {
    const headers = {
      Host: `127.0.0.1:${port}`,
      'X-Sidecar-Token': token,
    };
    if (badCt) headers['Content-Type'] = badCt;
    const r = await rawHttpRequest({
      port,
      method: 'POST',
      path: '/api/simulate-key',
      headers,
      body: JSON.stringify({ logicalKey: 'cmd_1' }),
    });
    assert.equal(r.status, 415, `expected 415 for Content-Type=${badCt}`);
  }

  // 7. Malformed JSON returns 400.
  const badJsonRes = await rawHttpRequest({
    port,
    method: 'POST',
    path: '/api/simulate-key',
    headers: {
      Host: `127.0.0.1:${port}`,
      'X-Sidecar-Token': token,
      'Content-Type': 'application/json',
    },
    body: '{not-json',
  });
  assert.equal(badJsonRes.status, 400);

  // 8. Body size cap (> 64 KB) returns 413 (both Content-Length and chunked).
  const oversized = JSON.stringify({ data: 'x'.repeat(MAX_STANDALONE_BODY_BYTES + 1024) });
  const bigClRes = await rawHttpRequest({
    port,
    method: 'POST',
    path: '/api/simulate-key',
    headers: {
      Host: `127.0.0.1:${port}`,
      'X-Sidecar-Token': token,
      'Content-Type': 'application/json',
      'Content-Length': Buffer.byteLength(oversized),
    },
    body: oversized,
  });
  assert.equal(bigClRes.status, 413);

  const bigChunkedRes = await rawHttpRequest({
    port,
    method: 'POST',
    path: '/api/simulate-key',
    headers: {
      Host: `127.0.0.1:${port}`,
      'X-Sidecar-Token': token,
      'Content-Type': 'application/json',
    },
    body: oversized,
    chunked: true,
  });
  assert.equal(bigChunkedRes.status, 413);
});

test('config-core filters __proto__, constructor, and prototype keys', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'codex-micro-cfg-sec-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const configPath = join(dir, 'config.json');

  const malicious = JSON.parse(
    '{"__proto__":{"polluted":"yes"},"constructor":{"bad":1},"keyBindings":{"__proto__":{"action":"approve"},"constructor":{"action":"approve"},"prototype":{"action":"approve"},"cmd_1":{"action":"approve","__proto__":{"nested":"bad"}}},"made90MapVersion":2,"made90PhysicalMap":{"__proto__":"cmd_1","constructor":"cmd_2","prototype":"cmd_3","num_1":"agent_0"},"rawKeyAliases":{"__proto__":"cmd_1","constructor":"cmd_2","prototype":"cmd_3","K1":"cmd_2"}}'
  );

  const merged = orcaConfig.mergeConfig(malicious);
  assert.equal(({}).polluted, undefined);
  assert.equal(Object.prototype.hasOwnProperty.call(merged.keyBindings, '__proto__'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(merged.keyBindings, 'constructor'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(merged.keyBindings, 'prototype'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(merged.keyBindings.cmd_1, '__proto__'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(merged.made90PhysicalMap, '__proto__'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(merged.made90PhysicalMap, 'constructor'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(merged.rawKeyAliases, 'prototype'), false);
  assert.equal(merged.rawKeyAliases.K1, 'cmd_2');

  const patched = orcaConfig.patchConfig(malicious, { configPath });
  assert.equal(({}).polluted, undefined);
  assert.equal(Object.prototype.hasOwnProperty.call(patched.keyBindings, 'constructor'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(patched.rawKeyAliases, '__proto__'), false);

  const replaced = orcaConfig.patchConfig(malicious, { configPath, replaceMaps: true });
  assert.equal(Object.prototype.hasOwnProperty.call(replaced.keyBindings, 'constructor'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(replaced.made90PhysicalMap, 'prototype'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(replaced.rawKeyAliases, '__proto__'), false);
});

test('cdp-pin validates loopback WebSocket URLs and avoids wildcard postMessage', () => {
  assert.equal(isLoopbackWsUrl('ws://127.0.0.1:9222/devtools/page/123'), true);
  assert.equal(isLoopbackWsUrl('ws://localhost:9222/devtools/page/123'), true);
  assert.equal(isLoopbackWsUrl('wss://[::1]:9222/devtools/page/123'), true);
  assert.equal(isLoopbackWsUrl('ws://evil.example:9222/devtools/page/123'), false);
  assert.equal(isLoopbackWsUrl('ws://127.0.0.1.evil.example:9222/x'), false);
  assert.equal(isLoopbackWsUrl('http://127.0.0.1:9222/json/list'), false);
  assert.equal(isLoopbackWsUrl(''), false);

  const cdpSrc = readFileSync(join(REPO_ROOT, 'packages/agy/sidecars/codex_micro/cdp-pin.mjs'), 'utf8');
  assert.equal(cdpSrc.includes("postMessage(") && cdpSrc.includes("'*'"), false);
  assert.ok(cdpSrc.includes('new URL(CFG.panelUrl).origin'));
});

test('Web UI panels avoid .innerHTML and validate GitHub release URLs', () => {
  for (const rel of ['packages/orca/panels/app.js', 'packages/agy/sidecars/codex_micro/app.js']) {
    const src = readFileSync(join(REPO_ROOT, rel), 'utf8');
    assert.equal(/\.innerHTML\s*=/.test(src), false, `${rel} must not assign .innerHTML`);
    assert.ok(src.includes("startsWith('https://github.com/')"), `${rel} must validate releaseUrl prefix`);
  }
});
