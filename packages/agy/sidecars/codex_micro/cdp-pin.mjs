// Injects a pinned top-right shortcut button into Antigravity chat pages via local CDP.
// @author zhongzhaorui
import { existsSync, readFileSync } from 'node:fs';
import http from 'node:http';
import { homedir } from 'node:os';
import { join } from 'node:path';

export function resolveDevToolsPortFile(env = process.env, home = homedir(), platform = process.platform) {
  if (env.AGY_DEVTOOLS_PORT_FILE) return env.AGY_DEVTOOLS_PORT_FILE;
  if (platform === 'win32') {
    return join(env.APPDATA || join(home, 'AppData', 'Roaming'), 'Antigravity', 'DevToolsActivePort');
  }
  if (platform === 'darwin') {
    return join(home, 'Library', 'Application Support', 'Antigravity', 'DevToolsActivePort');
  }
  return join(env.XDG_CONFIG_HOME || join(home, '.config'), 'Antigravity', 'DevToolsActivePort');
}

function readDebugPort() {
  const portFile = resolveDevToolsPortFile();
  if (!existsSync(portFile)) return 0;
  try {
    const firstLine = readFileSync(portFile, 'utf8').trim().split(/\r?\n/)[0];
    const port = Number(firstLine);
    return Number.isInteger(port) && port > 0 && port <= 65535 ? port : 0;
  } catch {
    return 0;
  }
}

function fetchJson(url, timeoutMs = 2000) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, { agent: false, timeout: timeoutMs }, (res) => {
      let raw = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { raw += chunk; });
      res.on('end', () => {
        try { resolve(JSON.parse(raw)); }
        catch (err) { reject(err); }
      });
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
  });
}

export function isLoopbackWsUrl(wsUrl) {
  try {
    const u = new URL(String(wsUrl || ''));
    if (u.protocol !== 'ws:' && u.protocol !== 'wss:') return false;
    const host = u.hostname.toLowerCase();
    return host === '127.0.0.1' || host === 'localhost' || host === '[::1]' || host === '::1';
  } catch {
    return false;
  }
}

function evalOnTarget(wsUrl, expression, timeoutMs = 3000) {
  return new Promise((resolve, reject) => {
    if (!isLoopbackWsUrl(wsUrl)) {
      reject(new Error('non-loopback cdp websocket url'));
      return;
    }
    if (typeof WebSocket !== 'function') {
      reject(new Error('WebSocket unavailable'));
      return;
    }
    let settled = false;
    let ws;
    let timer;
    const finish = (err, value) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      try { ws?.close(); } catch {}
      if (err) reject(err);
      else resolve(value);
    };
    try {
      ws = new WebSocket(wsUrl);
    } catch (err) {
      finish(err);
      return;
    }
    timer = setTimeout(() => {
      finish(new Error('cdp timeout'));
    }, timeoutMs);
    timer.unref?.();

    ws.addEventListener('open', () => {
      if (settled) return;
      try {
        ws.send(JSON.stringify({
          id: 1,
          method: 'Runtime.evaluate',
          params: { expression, returnByValue: true, awaitPromise: false },
        }));
      } catch (err) {
        finish(err);
      }
    });
    ws.addEventListener('message', (event) => {
      if (settled) return;
      try {
        const msg = JSON.parse(String(event.data || '{}'));
        if (msg.id === 1) {
          finish(null, msg.result?.result?.value);
        }
      } catch {}
    });
    ws.addEventListener('error', (err) => {
      finish(err instanceof Error ? err : new Error('cdp websocket error'));
    });
    ws.addEventListener('close', () => {
      finish(new Error('cdp websocket closed'));
    });
  });
}

function buildInjectScript({ extId, stateKey, title, panelUrl, version }) {
  const cfg = JSON.stringify({ extId, stateKey, title, panelUrl, version });
  return `(() => {
  const CFG = ${cfg};
  const prev = window[CFG.stateKey];
  if (prev && prev.panelUrl === CFG.panelUrl && prev.version === CFG.version && prev.active) {
    if (typeof prev.ensureMounted === 'function') prev.ensureMounted();
    return { status: 'already-mounted' };
  }
  if (prev && typeof prev.cleanup === 'function') {
    try { prev.cleanup(); } catch {}
  }

  const STYLE_ID = CFG.extId + '-pin-style';
  const BTN_ID = CFG.extId + '-pin-btn';
  const DRAWER_ID = CFG.extId + '-pin-drawer';
  const tip = CFG.title;

  const state = {
    active: true,
    panelUrl: CFG.panelUrl,
    version: CFG.version,
    open: false,
    pollTimer: null,
    ensureMounted: null,
    cleanup: null,
  };
  window[CFG.stateKey] = state;

  function ensureStyle() {
    if (document.getElementById(STYLE_ID)) return;
    const style = document.createElement('style');
    style.id = STYLE_ID;
    style.textContent = [
      '.ptmod-pin-btn{position:relative;display:inline-flex;align-items:center;justify-content:center;width:28px;height:28px;border:0;border-radius:7px;background:transparent;color:var(--foreground,#e2e8f0);opacity:.82;cursor:pointer;-webkit-app-region:no-drag;transition:background .12s ease,opacity .12s ease;}',
      '.ptmod-pin-btn:hover,.ptmod-pin-btn[data-open="1"]{opacity:1;background:color-mix(in srgb,var(--foreground,#fff) 10%,transparent);}',
      '.ptmod-pin-btn.ptmod-pin-fallback{position:fixed;top:11px;right:230px;z-index:2147483000;background:var(--card,#18181b);border:1px solid var(--border,rgba(255,255,255,.14));}',
      '.ptmod-pin-drawer{position:fixed;top:46px;right:14px;width:min(560px,calc(100vw - 28px));height:min(780px,calc(100vh - 64px));z-index:2147483500;display:flex;flex-direction:column;border-radius:12px;background:var(--card,var(--background,#14161a));color:var(--foreground,#f1f5f9);border:1px solid var(--border,rgba(255,255,255,.12));box-shadow:0 16px 42px rgba(0,0,0,.42);overflow:hidden;font-family:system-ui,-apple-system,"Segoe UI","PingFang SC",sans-serif;}',
      '.ptmod-pin-hdr{flex:0 0 auto;display:flex;align-items:center;justify-content:space-between;gap:8px;padding:8px 12px;border-bottom:1px solid var(--border,rgba(255,255,255,.1));}',
      '.ptmod-pin-title{font-size:13px;font-weight:600;}',
      '.ptmod-pin-acts{display:flex;align-items:center;gap:4px;}',
      '.ptmod-pin-iconbtn{border:1px solid transparent;background:transparent;color:var(--muted-foreground,#94a3b8);border-radius:6px;padding:3px 7px;font-size:11.5px;cursor:pointer;line-height:1.4;}',
      '.ptmod-pin-iconbtn:hover{background:var(--secondary,rgba(255,255,255,.08));color:var(--foreground,#f1f5f9);}',
      '.ptmod-pin-frame{flex:1 1 auto;width:100%;height:100%;border:0;background:transparent;}',
    ].join('\\n');
    (document.head || document.documentElement).appendChild(style);
  }

  function createIcon() {
    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('width', '15');
    svg.setAttribute('height', '15');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '1.8');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    const rect = document.createElementNS(ns, 'rect');
    rect.setAttribute('x', '2');
    rect.setAttribute('y', '5');
    rect.setAttribute('width', '20');
    rect.setAttribute('height', '14');
    rect.setAttribute('rx', '2.5');
    svg.appendChild(rect);
    for (const [cx, cy] of [[6.5, 9.5], [10.5, 9.5], [14.5, 9.5], [17.5, 9.5], [6.5, 13.5]]) {
      const c = document.createElementNS(ns, 'circle');
      c.setAttribute('cx', String(cx));
      c.setAttribute('cy', String(cy));
      c.setAttribute('r', '0.9');
      c.setAttribute('fill', 'currentColor');
      svg.appendChild(c);
    }
    const bar = document.createElementNS(ns, 'path');
    bar.setAttribute('d', 'M9.5 14h6');
    svg.appendChild(bar);
    return svg;
  }

  function updateButton() {
    const btn = document.getElementById(BTN_ID);
    if (!btn) return;
    btn.setAttribute('data-open', state.open ? '1' : '0');
    btn.setAttribute('aria-label', tip);
    btn.setAttribute('title', tip);
  }

  function renderDrawer() {
    let drawer = document.getElementById(DRAWER_ID);
    if (!state.open) {
      if (drawer) drawer.remove();
      updateButton();
      return;
    }
    if (!drawer) {
      drawer = document.createElement('div');
      drawer.id = DRAWER_ID;
      drawer.className = 'ptmod-pin-drawer';
      drawer.setAttribute('data-agy-ext-root', CFG.extId);

      const hdr = document.createElement('div');
      hdr.className = 'ptmod-pin-hdr';
      const title = document.createElement('span');
      title.className = 'ptmod-pin-title';
      title.textContent = CFG.title;
      const acts = document.createElement('div');
      acts.className = 'ptmod-pin-acts';

      const iframe = document.createElement('iframe');
      iframe.className = 'ptmod-pin-frame';
      const panelOrigin = (() => {
        try { return new URL(CFG.panelUrl).origin; } catch { return ''; }
      })();
      const syncThemeToFrame = () => {
        if (!panelOrigin) return;
        try {
          const rootStyle = getComputedStyle(document.documentElement);
          const bodyStyle = getComputedStyle(document.body);
          const keys = [
            '--background', '--foreground', '--card', '--card-foreground',
            '--popover', '--popover-foreground', '--sidebar', '--sidebar-foreground',
            '--border', '--input', '--ring', '--primary', '--primary-foreground',
            '--secondary', '--secondary-foreground', '--muted', '--muted-foreground',
            '--accent', '--accent-foreground', '--success', '--warning', '--error',
            '--destructive', '--radius', '--font-sans', '--font-mono',
            '--agy-fw-normal', '--agy-fw-medium', '--agy-fw-semibold',
          ];
          const cssVariables = {};
          for (const k of keys) {
            const v = rootStyle.getPropertyValue(k).trim() || bodyStyle.getPropertyValue(k).trim();
            if (v) cssVariables[k] = v;
          }
          iframe.contentWindow?.postMessage({ type: 'theme-change', payload: { cssVariables } }, panelOrigin);
        } catch {}
      };
      iframe.addEventListener('load', () => {
        syncThemeToFrame();
        setTimeout(syncThemeToFrame, 150);
      });
      iframe.src = CFG.panelUrl;

      const refBtn = document.createElement('button');
      refBtn.type = 'button';
      refBtn.className = 'ptmod-pin-iconbtn';
      refBtn.textContent = 'Refresh';
      refBtn.addEventListener('click', () => { iframe.src = CFG.panelUrl; });

      const closeBtn = document.createElement('button');
      closeBtn.type = 'button';
      closeBtn.className = 'ptmod-pin-iconbtn';
      closeBtn.textContent = 'Close';
      closeBtn.addEventListener('click', () => { state.open = false; renderDrawer(); });

      acts.appendChild(refBtn);
      acts.appendChild(closeBtn);
      hdr.appendChild(title);
      hdr.appendChild(acts);
      drawer.appendChild(hdr);
      drawer.appendChild(iframe);
      document.body.appendChild(drawer);
    }
    updateButton();
  }

  function ensureButton() {
    ensureStyle();
    const moreBtn = document.querySelector('button[aria-label="More actions"]');
    const targetParent = moreBtn?.parentElement || document.querySelector('button[aria-label="Toggle Overview Panel"]')?.parentElement;
    let btn = document.getElementById(BTN_ID);
    if (!btn) {
      btn = document.createElement('button');
      btn.id = BTN_ID;
      btn.type = 'button';
      btn.className = 'ptmod-pin-btn';
      btn.setAttribute('data-agy-ext-root', CFG.extId);
      btn.appendChild(createIcon());
      btn.addEventListener('click', () => {
        state.open = !state.open;
        renderDrawer();
      });
    }
    if (targetParent) {
      btn.className = 'ptmod-pin-btn';
      if (btn.parentElement !== targetParent) {
        const anchor = moreBtn && moreBtn.parentElement === targetParent ? moreBtn : targetParent.firstElementChild;
        if (anchor) targetParent.insertBefore(btn, anchor);
        else targetParent.appendChild(btn);
      }
    } else if (!btn.parentElement) {
      btn.className = 'ptmod-pin-btn ptmod-pin-fallback';
      document.body.appendChild(btn);
    }
    updateButton();
  }

  const onKeyDown = (e) => {
    if (e.key === 'Escape' && state.open) {
      state.open = false;
      renderDrawer();
    }
  };
  const onPointerDown = (e) => {
    if (!state.open) return;
    const drawer = document.getElementById(DRAWER_ID);
    const btn = document.getElementById(BTN_ID);
    const target = e.target;
    if (drawer && drawer.contains(target)) return;
    if (btn && btn.contains(target)) return;
    state.open = false;
    renderDrawer();
  };
  document.addEventListener('keydown', onKeyDown);
  document.addEventListener('pointerdown', onPointerDown, true);

  state.ensureMounted = () => { ensureButton(); };
  state.cleanup = () => {
    state.active = false;
    clearInterval(state.pollTimer);
    document.removeEventListener('keydown', onKeyDown);
    document.removeEventListener('pointerdown', onPointerDown, true);
    document.getElementById(BTN_ID)?.remove();
    document.getElementById(DRAWER_ID)?.remove();
    document.getElementById(STYLE_ID)?.remove();
  };

  ensureButton();
  state.pollTimer = setInterval(() => {
    if (!state.active) return;
    ensureButton();
  }, 4000);
  return { status: 'mounted' };
})()`;
}

export function createTopBarPin({
  extId = 'codex-micro-agy',
  stateKey = '__ptmodCodexMicroPinState',
  title = 'Codex Micro',
  port,
  token,
  version = '0.2.1',
}) {
  let timer = null;
  let running = false;
  let inFlight = false;

  const numPort = Number(port);
  const panelUrl = Number.isInteger(numPort) && numPort > 0
    ? `http://127.0.0.1:${numPort}/${token ? `?token=${encodeURIComponent(token)}` : ''}`
    : '';

  const forEachChatPage = async (expr) => {
    const dbgPort = readDebugPort();
    if (!dbgPort) return;
    const targets = await fetchJson(`http://127.0.0.1:${dbgPort}/json/list`);
    if (!Array.isArray(targets)) return;
    const chatPages = targets.filter(
      (t) => t && t.type === 'page' && isLoopbackWsUrl(t.webSocketDebuggerUrl) && /^https?:\/\/(?:127\.0\.0\.1|localhost):\d+\/c\//i.test(String(t.url || ''))
    );
    for (const page of chatPages) {
      try { await evalOnTarget(page.webSocketDebuggerUrl, expr); } catch {}
    }
  };

  const tick = async () => {
    if (!running || inFlight || !panelUrl) return;
    inFlight = true;
    try {
      const expr = buildInjectScript({ extId, stateKey, title, panelUrl, version });
      await forEachChatPage(expr);
    } catch {} finally {
      inFlight = false;
    }
  };

  return {
    start() {
      if (running || !panelUrl) return;
      running = true;
      void tick();
      timer = setInterval(() => { void tick(); }, 3000);
      timer.unref?.();
    },
    stop() {
      running = false;
      if (timer) clearInterval(timer);
      timer = null;
    },
    async unmount() {
      this.stop();
      const expr = `(() => { try { window[${JSON.stringify(stateKey)}]?.cleanup?.(); } catch {} })()`;
      try { await forEachChatPage(expr); } catch {}
    },
    async switchConversation(conversationId) {
      const cid = String(conversationId || '').trim();
      if (!/^[a-zA-Z0-9_-]{8,128}$/.test(cid)) return { ok: false, reason: 'invalid_cid' };
      try {
        const dbgPort = readDebugPort();
        if (!dbgPort) return { ok: false, reason: 'no_debug_port' };
        const targets = await fetchJson(`http://127.0.0.1:${dbgPort}/json/list`);
        if (!Array.isArray(targets)) return { ok: false, reason: 'no_targets' };
        const page =
          targets.find((t) => t && t.type === 'page' && isLoopbackWsUrl(t.webSocketDebuggerUrl) && /^https?:\/\/(?:127\.0\.0\.1|localhost):\d+\/c\//i.test(String(t.url || ''))) ||
          targets.find((t) => t && t.type === 'page' && isLoopbackWsUrl(t.webSocketDebuggerUrl) && /^https?:\/\/(?:127\.0\.0\.1|localhost):\d+\/?/i.test(String(t.url || '')));
        if (!page) return { ok: false, reason: 'no_chat_page' };
        const cidJson = JSON.stringify(cid);
        const expr = `(() => {
          const cid = ${cidJson};
          const targetPath = '/c/' + cid;
          if (location.pathname === targetPath) return { ok: true, method: 'already' };
          const links = document.querySelectorAll('a[href]');
          for (const a of links) {
            const href = a.getAttribute('href') || '';
            if (href === targetPath || href.endsWith(targetPath)) {
              a.click();
              return { ok: true, method: 'link' };
            }
          }
          location.assign(targetPath);
          return { ok: true, method: 'assign' };
        })()`;
        const res = await evalOnTarget(page.webSocketDebuggerUrl, expr, 2500);
        return res && typeof res === 'object' ? res : { ok: Boolean(res) };
      } catch (err) {
        return { ok: false, reason: err?.message || 'cdp_error' };
      }
    },
  };
}
