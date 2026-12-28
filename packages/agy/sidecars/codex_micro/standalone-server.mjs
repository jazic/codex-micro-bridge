// Hardened local HTTP server for `--standalone` mode.
// Enforces per-run random auth token, Host validation, Origin/CSRF checks,
// JSON Content-Type on POST routes, and strict request body size limits.
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';

export const MAX_STANDALONE_BODY_BYTES = 64 * 1024;

function tokensMatch(provided, expected) {
  if (typeof provided !== 'string' || typeof expected !== 'string' || !expected) return false;
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

export function injectStandaloneTokenMeta(html, token) {
  const src = Buffer.isBuffer(html) ? html.toString('utf8') : String(html || '');
  const metaTag = `<meta name="sidecar-token" content="${token}">`;
  if (src.includes('</head>')) {
    return src.replace('</head>', `  ${metaTag}\n</head>`);
  }
  return `${metaTag}\n${src}`;
}

function sendJson(res, statusCode, payload, extraHeaders = {}) {
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...extraHeaders,
  });
  res.end(JSON.stringify(payload));
}

function isAllowedHost(hostHeader, port) {
  const host = String(hostHeader || '').trim().toLowerCase();
  return host === `127.0.0.1:${port}` || host === `localhost:${port}`;
}

function isAllowedOrigin(originHeader, port) {
  const origin = String(originHeader || '').trim().toLowerCase();
  return origin === `http://127.0.0.1:${port}` || origin === `http://localhost:${port}`;
}

export function createStandaloneServer({
  pages,
  apis,
  token = randomBytes(32).toString('hex'),
  maxBodyBytes = MAX_STANDALONE_BODY_BYTES,
}) {
  const server = createServer(async (req, res) => {
    const addr = server.address();
    const port = addr && typeof addr === 'object' ? addr.port : 0;

    if (!port || !isAllowedHost(req.headers.host, port)) {
      sendJson(res, 403, { error: 'Forbidden host' });
      return;
    }

    if (req.headers.origin !== undefined && !isAllowedOrigin(req.headers.origin, port)) {
      sendJson(res, 403, { error: 'Forbidden origin' });
      return;
    }

    const secFetchSite = String(req.headers['sec-fetch-site'] || '').trim().toLowerCase();
    if (secFetchSite === 'cross-site') {
      sendJson(res, 403, { error: 'Cross-site request rejected' });
      return;
    }

    let url;
    try {
      url = new URL(req.url || '/', `http://127.0.0.1:${port}`);
    } catch {
      sendJson(res, 400, { error: 'Invalid request URL' });
      return;
    }

    if (req.method === 'GET' && pages.has(url.pathname)) {
      try {
        const out = await pages.get(url.pathname)();
        const body = url.pathname === '/'
          ? injectStandaloneTokenMeta(out.body, token)
          : out.body;
        res.writeHead(200, {
          'Content-Type': out.contentType,
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
        });
        res.end(body);
      } catch (err) {
        sendJson(res, 500, { error: err?.message || 'Internal error' });
      }
      return;
    }

    const methodMap = apis.get(url.pathname);
    if (!methodMap || !methodMap.has(req.method)) {
      sendJson(res, 404, { error: 'Not found' });
      return;
    }

    const isApiRoute = url.pathname.startsWith('/api/');
    if (isApiRoute) {
      const providedToken = String(req.headers['x-sidecar-token'] || '');
      if (!tokensMatch(providedToken, token)) {
        sendJson(res, 401, { error: 'Unauthorized' });
        return;
      }
    }

    if (req.method === 'POST') {
      const contentType = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
      if (contentType !== 'application/json') {
        sendJson(res, 415, { error: 'Content-Type must be application/json' });
        return;
      }

      const contentLength = Number(req.headers['content-length']);
      if (Number.isFinite(contentLength) && contentLength > maxBodyBytes) {
        sendJson(res, 413, { error: 'Payload too large' }, { Connection: 'close' });
        req.resume();
        return;
      }
    }

    const chunks = [];
    let totalBytes = 0;
    let tooLarge = false;

    req.on('data', (chunk) => {
      if (tooLarge) return;
      totalBytes += chunk.length;
      if (totalBytes > maxBodyBytes) {
        tooLarge = true;
        chunks.length = 0;
        sendJson(res, 413, { error: 'Payload too large' }, { Connection: 'close' });
        req.resume();
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', async () => {
      if (tooLarge || res.writableEnded) return;
      let payload = {};
      if (chunks.length > 0) {
        const rawBody = Buffer.concat(chunks).toString('utf8');
        if (rawBody) {
          try {
            payload = JSON.parse(rawBody);
          } catch {
            sendJson(res, 400, { error: 'Invalid JSON body' });
            return;
          }
        }
      }
      try {
        const out = await methodMap.get(req.method)(payload);
        if (out?.contentType && out?.body !== undefined) {
          res.writeHead(200, {
            'Content-Type': out.contentType,
            'Cache-Control': 'no-store',
            'X-Content-Type-Options': 'nosniff',
          });
          res.end(out.body);
        } else {
          sendJson(res, 200, out);
        }
      } catch (err) {
        sendJson(res, 500, { error: err?.message || 'Internal error' });
      }
    });
  });

  return { server, token };
}
