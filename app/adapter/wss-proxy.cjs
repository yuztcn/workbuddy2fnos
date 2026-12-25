// fnOS adapter: proxy-aware WebSocket transport for the 5.9.3 channel-sdk.
//
// WHY THIS EXISTS
// ---------------
// In the official Electron desktop build, `channel-sdk` (centrifuge v5) creates
// its long-lived connection with `globalThis.WebSocket`.  In Electron that is
// Chromium's WebSocket: it obeys the Electron session proxy (system PAC /
// manual proxy), sends Origin + UA, and reuses the session cookie jar.
//
// Under fnOS the daemon runs in plain Node.js 22, so `globalThis.WebSocket` is
// the undici implementation.  undici's WebSocket ignores HTTP_PROXY /
// HTTPS_PROXY entirely and cannot be given an `agent`.  The HTTP half of
// edge-sync (axios, `proxy-from-env`) DOES read those variables, which produces
// a very confusing failure mode on a NAS that needs an outbound proxy:
//
//   /devices/online   -> 200 (device list looks perfectly healthy)
//   /edge-cloud/credentials -> 200 (STS credentials are issued)
//   cfWsUrl WSS       -> ETIMEDOUT / ECONNREFUSED forever
//   UI                -> "对方设备已断开" / "无法连接对方电脑的同步通道"
//
// `desktopHost:resolveProxy` (implemented in server.mjs) only answers Electron
// session-style proxy queries.  It cannot influence a Node WebSocket.  This
// module closes that gap without touching any vendor file:
//
//   * no proxy needed  -> delegate to the original native WebSocket (identical
//                         behaviour to the stock Node runtime);
//   * proxy needed     -> use the bundled `ws` + `https-proxy-agent`, which
//                         performs a real HTTP CONNECT tunnel for wss://.
//
// Proxy settings are re-read on EVERY connection from the same
// `$WORKBUDDY_CONFIG_DIR/fnos-proxy.json` that server.mjs persists, so changing
// the proxy in the Settings page (or POST /_wb/edge-sync/proxy) takes effect
// immediately -- no application restart.  The same file is also mirrored into
// process.env every 15s so axios (proxy-from-env) picks up hot changes too.
//
// Connection outcomes are appended to `fnos-wss.json`; /_wb/edge-sync/status
// surfaces them so a real WSS failure is never again mis-reported as an offline
// peer.
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createRequire } = require('node:module');

const APP_DIR = process.env.WB_APP_DIR || path.resolve(__dirname, '..', 'runtime');
const appRequire = createRequire(path.join(APP_DIR, 'package.json'));

function firstEnv(...names) {
  for (const name of names) {
    const v = process.env[name];
    if (typeof v === 'string' && v.trim()) return v.trim();
  }
  return '';
}

// server.mjs stores host state under $DATA_DIR/.workbuddy, which is exactly
// WORKBUDDY_CONFIG_DIR in the daemon environment (see DaemonBridge.start()).
function stateDir() {
  if (process.env.WORKBUDDY_CONFIG_DIR) return process.env.WORKBUDDY_CONFIG_DIR;
  if (process.env.WB_DATA_DIR) return path.join(process.env.WB_DATA_DIR, '.workbuddy');
  return path.join(process.env.HOME || process.cwd(), '.workbuddy');
}

const PROXY_FILE = path.join(stateDir(), 'fnos-proxy.json');
const WSS_FILE = path.join(stateDir(), 'fnos-wss.json');
const WSS_LOG_MAX = 24;

const ENV_PROXY = firstEnv('WB_PROXY_URL', 'HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy');
const ENV_NO_PROXY = firstEnv('WB_NO_PROXY', 'NO_PROXY', 'no_proxy');

function readProxyState() {
  let state = null;
  try {
    const saved = JSON.parse(fs.readFileSync(PROXY_FILE, 'utf8'));
    if (saved && typeof saved === 'object' && ['none', 'manual', 'system'].includes(saved.mode)) {
      state = saved;
    }
  } catch {}
  if (!state) {
    state = {
      mode: ENV_PROXY ? 'manual' : 'none',
      url: ENV_PROXY,
      noProxy: ENV_NO_PROXY,
    };
  }
  return state;
}

function normalizeProxyUrl(raw) {
  let url = String(raw || '').trim();
  if (!url) return '';
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(url)) url = 'http://' + url;
  try {
    const parsed = new URL(url);
    if (!/^https?:$/.test(parsed.protocol) || !parsed.hostname) return '';
    return parsed.toString();
  } catch { return ''; }
}

function noProxyMatches(targetUrl, list) {
  const rules = String(list || '').split(/[,;\s]+/).filter(Boolean);
  if (!rules.length) return false;
  let host = '';
  try { host = new URL(targetUrl).hostname.toLowerCase(); } catch { return false; }
  // Loopback targets are always direct: the adapter's own local RPC / health
  // endpoints must never be tunnelled through a user proxy.
  if (host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]') return true;
  return rules.some((entry) => {
    const rule = entry.replace(/^\*/, '').replace(/^\./, '').toLowerCase();
    if (!rule) return false;
    if (rule === '*') return true;
    return host === rule || host.endsWith('.' + rule) || host.includes(rule);
  });
}

function resolveProxy(targetUrl) {
  // Keep axios (proxy-from-env, the HTTP half of edge-sync) in lockstep with
  // the WebSocket decision.  Cheap enough to do once per connection and gives
  // immediate effect when the operator changes the proxy in Settings.
  syncProxyEnv();
  const state = readProxyState();
  if (state.mode === 'none') return '';
  const url = normalizeProxyUrl(state.url || (state.mode === 'system' ? ENV_PROXY : ''));
  if (!url) return '';
  if (noProxyMatches(targetUrl, state.noProxy || ENV_NO_PROXY)) return '';
  return url;
}

// proxy-from-env reads process.env on every request.  Mirror the persisted
// settings there so the HTTP half of edge-sync hot-reloads too.
function syncProxyEnv() {
  const state = readProxyState();
  const direct = state.mode === 'none';
  const url = direct ? '' : normalizeProxyUrl(state.url || (state.mode === 'system' ? ENV_PROXY : ''));
  const pairs = {
    HTTP_PROXY: url,
    HTTPS_PROXY: url,
    http_proxy: url,
    https_proxy: url,
  };
  for (const [key, value] of Object.entries(pairs)) {
    if (value) process.env[key] = value;
    else delete process.env[key];
  }
  const noProxy = String(state.noProxy || ENV_NO_PROXY || '');
  if (noProxy) { process.env.NO_PROXY = noProxy; process.env.no_proxy = noProxy; }
  else { delete process.env.NO_PROXY; delete process.env.no_proxy; }
}

function record(entry) {
  try {
    let list = [];
    try {
      const parsed = JSON.parse(fs.readFileSync(WSS_FILE, 'utf8'));
      if (Array.isArray(parsed)) list = parsed;
    } catch {}
    list.push(Object.assign({ at: new Date().toISOString() }, entry));
    if (list.length > WSS_LOG_MAX) list = list.slice(-WSS_LOG_MAX);
    fs.mkdirSync(stateDir(), { recursive: true });
    fs.writeFileSync(WSS_FILE, JSON.stringify(list, null, 2), 'utf8');
  } catch {}
}

function hostOf(target) {
  try { return new URL(String(target)).host; } catch { return String(target).slice(0, 120); }
}

function proxyHostOf(proxyUrl) {
  try { return new URL(proxyUrl).host; } catch { return String(proxyUrl).slice(0, 120); }
}

function install(log) {
  const say = typeof log === 'function' ? log : () => {};
  const NativeWS = globalThis.WebSocket;
  let WS, HttpsProxyAgent;
  try {
    WS = appRequire('ws');
    HttpsProxyAgent = appRequire('https-proxy-agent');
  } catch (err) {
    say('[wb-wss] bundled ws/https-proxy-agent unavailable, keeping native WebSocket:', err.message);
    return false;
  }
  if (typeof WS !== 'function' && typeof (WS && WS.WebSocket) !== 'function') {
    say('[wb-wss] unexpected ws export, keeping native WebSocket');
    return false;
  }
  const WsClass = typeof WS === 'function' ? WS : WS.WebSocket;

  // Called with `new` by centrifuge.  Returning an object from a constructor
  // replaces `this`, which lets us transparently pick the implementation.
  function ProxyAwareWebSocket(target, protocols) {
    const url = String(target || '');
    const proxy = resolveProxy(url);
    const info = {
      target: hostOf(url),
      proxied: !!proxy,
      proxy: proxy ? proxyHostOf(proxy) : null,
    };
    let socket;
    try {
      if (!proxy) {
        if (typeof NativeWS === 'function') {
          socket = protocols === undefined ? new NativeWS(url) : new NativeWS(url, protocols);
        } else {
          socket = new WsClass(url, protocols);
        }
      } else {
        socket = new WsClass(url, protocols, {
          agent: new HttpsProxyAgent(proxy),
          handshakeTimeout: 30000,
          perMessageDeflate: false,
        });
        try { socket.binaryType = 'arraybuffer'; } catch {}
        say('[wb-wss] WSS via CONNECT proxy', info.proxy, '->', info.target);
      }
    } catch (err) {
      record(Object.assign(info, { ok: false, phase: 'construct', error: String(err && err.message || err) }));
      throw err;
    }

    try {
      socket.addEventListener('open', () => record(Object.assign({}, info, { ok: true, phase: 'open' })));
      socket.addEventListener('error', (ev) => {
        const error = (ev && (ev.message || ev.error && ev.error.message)) || 'websocket error';
        record(Object.assign({}, info, { ok: false, phase: 'error', error: String(error).slice(0, 300) }));
        say('[wb-wss] connect error', info.target, 'proxy=' + (info.proxy || 'DIRECT'), String(error).slice(0, 200));
      });
      socket.addEventListener('close', (ev) => {
        const code = ev && ev.code;
        // 1005 = no status received (normal for a locally initiated close),
        // 1000 = clean close.  Neither is a transport failure.
        if (code && code !== 1000 && code !== 1005 && !ev.wasClean) {
          record(Object.assign({}, info, { ok: false, phase: 'close', code, error: 'closed code=' + code }));
        }
      });
    } catch {}
    return socket;
  }

  ProxyAwareWebSocket.CONNECTING = 0;
  ProxyAwareWebSocket.OPEN = 1;
  ProxyAwareWebSocket.CLOSING = 2;
  ProxyAwareWebSocket.CLOSED = 3;
  if (NativeWS && NativeWS.prototype) ProxyAwareWebSocket.prototype = NativeWS.prototype;

  try {
    syncProxyEnv();
    const timer = setInterval(syncProxyEnv, 15000);
    if (timer && typeof timer.unref === 'function') timer.unref();
  } catch (err) { say('[wb-wss] proxy env sync failed:', err.message); }

  globalThis.WebSocket = ProxyAwareWebSocket;
  // A startup marker lets /_wb/edge-sync/status distinguish "shim not loaded"
  // from "shim loaded but the cloud WSS never connected".
  const startupProxy = resolveProxy('https://www.workbuddy.cn/edge-cloud/credentials');
  record({
    phase: 'installed', ok: true, target: '(startup)',
    proxied: !!startupProxy, proxy: startupProxy ? proxyHostOf(startupProxy) : null,
    note: 'proxy-aware WebSocket installed',
  });
  say('[wb-wss] proxy-aware WebSocket installed; state=' + stateDir());
  return true;
}

module.exports = { install, resolveProxy, syncProxyEnv, readProxyState, PROXY_FILE, WSS_FILE };
