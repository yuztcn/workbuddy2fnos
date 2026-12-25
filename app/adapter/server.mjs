#!/usr/bin/env node
/**
 * WorkBuddy 5.9.3 NAS adapter
 * ---------------------------
 * Runs the original 5.9.3 daemon (a pure Node process from the Linux desktop
 * build) and serves the original 5.9.3 renderer as a web UI, so the complete
 * WorkBuddy workbench lives inside fnOS without Electron / X11 / VNC / Docker.
 *
 * Architecture:
 *   browser (original renderer + shim.js)
 *       │  WebSocket /_wb/ws  (daemon transport, preload's MessagePort framing)
 *       ▼
 *   this server ── JSON-RPC over stdio ──> main/daemon-app-server-entry.js --stdio
 *
 * 5.9.3 differences handled here (vs the 5.6.2.4 adapter):
 *   - every rpc-response is a SPLIT frame: `<envelope JSON>\x1f<result JSON>\n`
 *   - the daemon issues ~50 `desktopHost:*` reverse RPCs (5.6.2 had 4); each
 *     must be answered or bootstrap deadlocks before emitting `ready`
 *   - rpc-event frames carry a `reliable` flag that must not reach the renderer
 *   - the daemon needs fd3/fd4 pipes for the optional catalog stdio channel
 *   - desktop-main-only channels of the new features are acknowledged locally
 *
 * The daemon is started with the system Node.js 22 runtime (the same runtime
 * fnOS provides as `nodejs_v22`).  Nothing from Electron's GUI stack is used.
 */
import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = process.env.WB_ROOT || path.resolve(__dirname, '..');
const APP_DIR = process.env.WB_APP_DIR || path.join(ROOT, 'runtime');
const RES_DIR = process.env.WB_RES_DIR || APP_DIR;
const APP_VERSION = '5.11.0';
const ELECTRON_BIN = process.env.WB_NODE_BIN || process.execPath;
const DAEMON_ENTRY = path.join(__dirname, 'daemon-entry.cjs');
const DATA_DIR = process.env.WB_DATA_DIR || path.join(ROOT, 'build/data');
const PORT = Number(process.env.WB_PORT || 28471);
// WBFNOS-GATEWAY: must match ui/config gatewayPrefix (/app/workbuddy).
const GATEWAY_PREFIX = '/app/workbuddy';
const GATEWAY_SOCK = path.join(ROOT, 'workbuddy.sock');
const TOKEN = process.env.WB_TOKEN || '';
const RENDERER_DIR = path.join(APP_DIR, 'renderer');
const SHIM_PATH = path.join(__dirname, 'shim.js');
const LOG_DIR = path.join(DATA_DIR, 'logs');
// The renderer may hand the daemon a workspace name (e.g. a timestamp folder)
// instead of its absolute path. Resolve it against the app's workspace roots.
const WORKSPACE_ROOTS = [
  path.join(DATA_DIR, 'workbuddy'),
  path.join(DATA_DIR, 'workspace'),
  DATA_DIR,
];

// Browser-side directory picker.  The NAS adapter has no native dialog, so the
// shim renders its own picker; this API feeds it with a strictly sandboxed view
// of the shared folders.  Only workspace roots are ever exposed (never `/`).
//
// Root discovery: on fnOS user shares live under the storage volumes
// (/vol1/1000/<share>, /vol3/1000/AI, ...).  TRIM_DATA_SHARE_PATHS only grants
// the app its own data share, so a picker relying on it alone cannot see the
// user's own shared folders ("看不到我刚共享的 /vol3/1000/AI").  Enumerate the
// /vol* volumes and their non-system subdirectories; operators can widen or
// pin extra roots via WB_EXTRA_FS_ROOTS (":"-separated).  Filesystem
// permissions of the app user still apply on every readdir.
const FNOS_VOLUME_RE = /^vol\d+$/;

// Result of the most recent volume scan, exposed via /_wb/fs/list so a missing
// volume can be diagnosed from the picker itself (e.g. /vol3 present but
// unreadable vs. not mounted at all).
let volumeScan = { at: null, volumes: [], errors: [], shareRoots: [] };

function discoverNasShareRoots() {
  const found = [];
  const errors = [];
  let volumes = [];
  try { volumes = fs.readdirSync('/').filter((n) => FNOS_VOLUME_RE.test(n)); } catch (err) {
    errors.push({ path: '/', error: String(err.code || err.message) });
    volumeScan = { at: new Date().toISOString(), volumes, errors, shareRoots: found };
    return found;
  }
  for (const vol of volumes) {
    const volPath = '/' + vol;
    // Always offer the volume itself as a root, even when its listing is
    // denied (restricted traversal) — a volume that silently disappears from
    // the picker is indistinguishable from a volume that does not exist.
    found.push(volPath);
    let entries = [];
    try { entries = fs.readdirSync(volPath, { withFileTypes: true }); } catch (err) {
      errors.push({ path: volPath, error: String(err.code || err.message) });
      continue;
    }
    for (const e of entries) {
      if (!e.isDirectory()) continue;
      // skip fnOS system dirs (@apps, @docker, .@plugins, ...)
      if (e.name.startsWith('@') || e.name.startsWith('.')) continue;
      found.push(path.join(volPath, e.name));
    }
  }
  volumeScan = { at: new Date().toISOString(), volumes, errors, shareRoots: [...found] };
  return found;
}

let rootsCache = null;
let rootsCacheAt = 0;
const ROOTS_TTL_MS = 30_000;

// Re-resolved periodically, not just once at startup: volumes mount after the
// app starts and users create new shared folders while the app is running.
function getFsRoots() {
  const now = Date.now();
  if (!rootsCache || now - rootsCacheAt >= ROOTS_TTL_MS) {
    rootsCache = [...new Set([
      ...(process.env.TRIM_DATA_SHARE_PATHS || '').split(':').filter(Boolean),
      ...(process.env.WB_EXTRA_FS_ROOTS || '').split(':').filter(Boolean),
      ...discoverNasShareRoots(),
      process.env.WB_WORKSPACE || '',
      path.join(DATA_DIR, 'workspace'),
      path.join(DATA_DIR, 'workbuddy'),
      DATA_DIR,
    ].filter(Boolean).map((p) => path.resolve(p)))];
    rootsCacheAt = now;
  }
  return rootsCache;
}

const FS_ROOTS = getFsRoots();

function fsRootFor(target) {
  const roots = getFsRoots();
  const abs = path.resolve(target);
  return roots.find((root) => abs === root || abs.startsWith(root + path.sep)) || null;
}

// ---------------------------------------------------------------------------
// Desktop-host capabilities that Electron normally provides from its main
// process.  Under fnOS the adapter IS that host, so proxy configuration and
// the session cookie jar must be real persistent state, not stubs.
//
// Previously `desktopHost:resolveProxy` returned null while the daemon requires
// a PAC rule string, `getEffectiveProxyMode` was hard-wired to 'none' and
// `applyProxySettings` was unhandled.  That made the Settings > Network Proxy
// page a no-op on the NAS and broke every outbound request (including the
// edge-cloud credentials handshake and the channel-sdk WSS) on networks that
// need a proxy.  cookieGet/cookieSet silently discarded all cookies too.
// ---------------------------------------------------------------------------
const HOST_STATE_DIR = path.join(DATA_DIR, '.workbuddy');
const PROXY_FILE = path.join(HOST_STATE_DIR, 'fnos-proxy.json');
const COOKIE_FILE = path.join(HOST_STATE_DIR, 'fnos-cookies.json');
// Written by adapter/wss-proxy.cjs in the daemon process: real outcomes of
// channel-sdk's WebSocket connection (target, proxy used, error text).
const WSS_FILE = path.join(HOST_STATE_DIR, 'fnos-wss.json');

function firstEnv(...names) {
  for (const name of names) {
    const value = process.env[name];
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return '';
}

const ENV_PROXY_URL = firstEnv('WB_PROXY_URL', 'HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy');
const ENV_NO_PROXY = firstEnv('WB_NO_PROXY', 'NO_PROXY', 'no_proxy');

let proxyState = (() => {
  try {
    const saved = JSON.parse(fs.readFileSync(PROXY_FILE, 'utf8'));
    if (saved && ['none', 'manual', 'system'].includes(saved.mode)) return saved;
  } catch {}
  return ENV_PROXY_URL
    ? { mode: 'manual', url: ENV_PROXY_URL, noProxy: ENV_NO_PROXY }
    : { mode: 'none', url: '', noProxy: ENV_NO_PROXY };
})();

function effectiveProxyMode() {
  if (proxyState.mode === 'manual' && !proxyState.url) return 'none';
  return proxyState.mode;
}

function proxyEnv() {
  const mode = effectiveProxyMode();
  const url = mode === 'none' ? '' : (proxyState.url || ENV_PROXY_URL);
  return {
    HTTP_PROXY: url,
    HTTPS_PROXY: url,
    NO_PROXY: proxyState.noProxy || ENV_NO_PROXY || '',
  };
}

function noProxyMatches(targetUrl) {
  const list = String(proxyState.noProxy || ENV_NO_PROXY || '');
  if (!list) return false;
  let host = '';
  try { host = new URL(targetUrl).hostname.toLowerCase(); } catch { return false; }
  return list.split(/[,;\s]+/).filter(Boolean).some((entry) => {
    const rule = entry.replace(/^\*/, '').replace(/^\./, '').toLowerCase();
    if (!rule) return false;
    if (rule === '*') return true;
    return host === rule || host.endsWith('.' + rule) || host.includes(rule);
  });
}

// The daemon asserts `typeof result === 'string'` and treats it as a PAC rule.
// Returning null here used to throw "desktopHost:resolveProxy must return a PAC
// rule" as soon as the user selected any non-direct proxy mode.
function resolveProxyRule(targetUrl) {
  if (effectiveProxyMode() === 'none') return 'DIRECT';
  const url = proxyState.url || ENV_PROXY_URL;
  if (!url || noProxyMatches(targetUrl)) return 'DIRECT';
  try {
    const parsed = new URL(url);
    const port = parsed.port || (parsed.protocol === 'https:' ? '443' : '80');
    return `PROXY ${parsed.hostname}:${port}`;
  } catch {
    return 'DIRECT';
  }
}

async function applyProxySettings(raw) {
  const settings = raw && typeof raw === 'object' ? raw : {};
  const mode = ['none', 'manual', 'system'].includes(settings.mode) ? settings.mode : 'none';
  const url = mode === 'manual' ? String(settings.url || '').trim() : '';
  const noProxy = settings.noProxy !== undefined
    ? String(settings.noProxy || '')
    : String(proxyState.noProxy || ENV_NO_PROXY || '');
  proxyState = { mode, url, noProxy };
  try {
    await fsp.mkdir(HOST_STATE_DIR, { recursive: true });
    await fsp.writeFile(PROXY_FILE, JSON.stringify(proxyState, null, 2), 'utf8');
  } catch (err) { log('persist proxy settings failed:', err.message); }
  log('proxy settings applied mode=' + mode + ' url=' + (url ? '<set>' : '<none>'));
  return proxyEnv();
}

// Persistent cookie jar, keyed by Electron session partition scope.
let cookieJar = {};
try {
  const saved = JSON.parse(fs.readFileSync(COOKIE_FILE, 'utf8'));
  if (saved && typeof saved === 'object') cookieJar = saved;
} catch {}

function persistCookies() {
  fsp.mkdir(HOST_STATE_DIR, { recursive: true })
    .then(() => fsp.writeFile(COOKIE_FILE, JSON.stringify(cookieJar), 'utf8'))
    .catch((err) => log('persist cookie jar failed:', err.message));
}

function cookieScope(args) {
  const scope = args && typeof args.scope === 'string' ? args.scope : 'default';
  if (!['default', 'tdoc-import', 'tdoc-preview'].includes(scope)) return 'default';
  return scope;
}

function cookieMatches(cookie, filter) {
  if (!filter || typeof filter !== 'object') return true;
  if (filter.name && cookie.name !== filter.name) return false;
  if (filter.domain) {
    const domain = String(filter.domain).replace(/^\./, '').toLowerCase();
    const cookieDomain = String(cookie.domain || '').replace(/^\./, '').toLowerCase();
    if (cookieDomain && !cookieDomain.includes(domain) && !domain.includes(cookieDomain)) return false;
  }
  if (filter.url) {
    try {
      const u = new URL(String(filter.url));
      const domain = String(cookie.domain || '').replace(/^\./, '').toLowerCase();
      if (domain && !u.hostname.toLowerCase().endsWith(domain)) return false;
      const cookiePath = String(cookie.path || '/');
      if (!u.pathname.startsWith(cookiePath)) return false;
    } catch {}
  }
  if (filter.path) {
    const p = String(filter.path);
    const cookiePath = String(cookie.path || '/');
    if (!p.startsWith(cookiePath)) return false;
  }
  return true;
}

function hostCookieGet(args) {
  const list = cookieJar[cookieScope(args)] || [];
  return list.filter((cookie) => cookieMatches(cookie, args && args.filter));
}

function hostCookieSet(args) {
  const scope = cookieScope(args);
  const details = args && args.details;
  if (!details || typeof details !== 'object' || !details.name) return false;
  const list = cookieJar[scope] || (cookieJar[scope] = []);
  const index = list.findIndex((c) => c.name === details.name
    && String(c.domain || '') === String(details.domain || '')
    && String(c.path || '/') === String(details.path || '/'));
  const entry = { ...details, path: details.path || '/' };
  if (index >= 0) list[index] = entry; else list.push(entry);
  persistCookies();
  return true;
}

function hostCookieRemove(args) {
  const scope = cookieScope(args);
  const name = args && args.name;
  const list = cookieJar[scope] || [];
  const before = list.length;
  cookieJar[scope] = list.filter((c) => c.name !== name);
  persistCookies();
  return before - cookieJar[scope].length;
}

function hostClearCookies(args, scope) {
  const domains = (args && Array.isArray(args.domains) ? args.domains : [])
    .map((d) => String(d).replace(/^\./, '').toLowerCase()).filter(Boolean);
  const list = cookieJar[scope] || [];
  const before = list.length;
  cookieJar[scope] = domains.length
    ? list.filter((c) => !domains.some((d) => String(c.domain || '').toLowerCase().includes(d)))
    : [];
  persistCookies();
  return before - cookieJar[scope].length;
}

function resolveWorkspacePath(value) {
  if (typeof value !== 'string' || value.length === 0 || path.isAbsolute(value)) return value;
  for (const root of WORKSPACE_ROOTS) {
    const candidate = path.join(root, value);
    try { if (fs.existsSync(candidate)) return candidate; } catch {}
  }
  return value;
}

function rewriteWorkspacePaths(value) {
  if (Array.isArray(value)) return value.map(rewriteWorkspacePaths);
  if (value && typeof value === 'object') {
    const out = {};
    for (const [key, child] of Object.entries(value)) {
      out[key] = key === 'cwd' ? resolveWorkspacePath(child) : rewriteWorkspacePaths(child);
    }
    return out;
  }
  return value;
}

function normalizeWorkspaceArgs(channel, args) {
  let out = rewriteWorkspacePaths(Array.isArray(args) ? args : []);
  if (channel === 'workspace:checkPathExists' && typeof out[0] === 'string') {
    out[0] = resolveWorkspacePath(out[0]);
  }
  if (channel === 'workspace:checkPathsExist' && Array.isArray(out[0])) {
    out[0] = out[0].map(resolveWorkspacePath);
  }
  return out;
}

// Desktop main-process-only control channels. The daemon intentionally has no
// handler for them; in the web adapter they are acknowledged locally.
// 5.9.3 added renderer logging, telemetry, window tabs, menu and doc-preview
// channels that belong to the Electron main process, not the daemon.
const LOCAL_NOOP_EXACT = new Set([
  'wb:$bridge:subscribeEvent',
  'wb:$bridge:unsubscribeEvent',
  'wb:windows:postMessage',
  'wb:mcp:log',
  'renderer-log:write',
  'perf:renderer-heartbeat',
  'menu:executeHostCommand',
  'workbuddy:tencentDocs:setLanguage',
  'workbuddy:tencentDocs:setTheme',
  'workbuddy:local-model:set-engine-keep-alive',
  'app:restart',
  'startup:message',
  'startup:preload-timeout',
  'splash-state:update',
]);
const LOCAL_NOOP_PREFIXES = [
  'workbuddy:window:', 'workbuddy:browser-tabs:', 'workbuddy:renderer:',
  'renderer-log:', 'perf:renderer-', 'app:wechatChatHistory:',
];

function isLocalNoopChannel(channel) {
  if (typeof channel !== 'string') return false;
  if (LOCAL_NOOP_EXACT.has(channel)) return true;
  return LOCAL_NOOP_PREFIXES.some((p) => channel.startsWith(p));
}

// 5.9.3 ships many features whose Electron main-process handlers do not exist
// in the headless daemon (IM bindings, ASR, browser capture, BuddyApp local
// packages, Tencent Docs preload bridges...).  Instead of surfacing a hard
// "No handler" error into React (which unmounts whole panels), return an empty
// success for these.  Everything the daemon DOES implement is passed through
// untouched, so Agent / terminal / files / docs / experts / MCP / skills keep
// their full 5.9.3 behaviour.
const SOFT_FALLBACK_PREFIXES = [
  'agentIm:', 'asr:', 'app:wechatChatHistory:', 'workbuddy:local-model:',
  'workbuddy:registerOnlineDocPreview', 'workbuddy:unregisterOnlineDocPreview',
  'workbuddy:updateDocsFeatureList', 'workbuddy:registerSandboxDocPreview',
  'workbuddy:updateSandboxDocPreview', 'workbuddy:unregisterSandboxDocPreview',
  'buddy-app:', 'client-menu:', 'tdoc-import:', 'tdoc-preview:',
  'tencent-docs:consume-pending-renderer-events', 'lexiang-webview:',
  'workbuddy:wecomDoc:', 'workbuddy:browser-tabs:', 'workbuddy:imageViewer:',
  'workbuddy:image:', 'workbuddy:browserCapture:', 'workbuddy:writeBinaryFile',
  'workbuddy:localFile:materializeImagePreview', 'menu:', 'dialog:saveImage',
  'perf:renderer-longtask-stack', 'debug:crashTest',
];
// Electron main-process-only RPCs that the 5.9.3 renderer optimistically
// probes (auto-update, power save blocker, CLI presence, window state...).
const SOFT_FALLBACK_EXACT = new Set([
  'system:hasCodeBuddy', 'update:getState', 'window:setPowerSaveBlockerMode',
  'window:setPreventSleepWhileRunning', 'window:setPowerSaveBlocker',
  'window:getPowerSaveBlockerMode', 'window:getPreventSleepWhileRunning',
  'app:getGpuDeviceName', 'workbuddy:host-platform:get-sync',
  'update:dmgGetLaunchPrompt', 'wecomAgentConfirm.raise',
  'wb:shell:setImChannelsViewActive',
]);
function isSoftFallbackChannel(channel) {
  if (typeof channel !== 'string') return false;
  return SOFT_FALLBACK_EXACT.has(channel)
    || SOFT_FALLBACK_PREFIXES.some((p) => channel.startsWith(p));
}

// Desktop-main-only getters that the 5.9.3 renderer queries directly over the
// daemon transport.  The stdio daemon has no handler for them and returns
// 4001, which surfaces as "No handler for ..." in the settings UI.  Answer
// them locally with the headless NAS defaults instead.
const LOCAL_CHANNEL_VALUES = new Map([
  ['app:getAutoLaunchEnabled', false],
  ['app:setAutoLaunchEnabled', false],
  ['app:getVersion', APP_VERSION],
  ['app:getPlatform', 'linux'],
  ['app:getLocale', process.env.WB_LOCALE || 'zh-CN'],
  ['app:getConfigDir', path.join(DATA_DIR, '.workbuddy')],
  ['app:getGpuDeviceName', ''],
  ['app:getStorageBootstrapFailure', null],
  ['app:machineId', null],
  ['window:getPowerSaveBlockerMode', 'never'],
  ['window:getPreventSleepWhileRunning', false],
  ['window:setPowerSaveBlocker', undefined],
  ['window:setPowerSaveBlockerMode', undefined],
  ['window:setPreventSleepWhileRunning', undefined],
  ['update:getState', { status: 'not-available', version: APP_VERSION }],
  ['system:hasCodeBuddy', false],
  ['wb:browser:getExtensionInstallStatus', { installed: false, status: 'unavailable' }],
  // The stdio daemon has no handler for these desktop-main getters; leaving
  // them unanswered makes the settings page wait 15s and show "网络异常".
  ['auth:getCheckinStatus', null],
  ['window:getBundledRuntimeConfig', {}],
  ['window:saveBundledRuntimeConfig', true],
  ['window:getAutoLaunchEnabled', false],
]);

function localChannelValue(channel) {
  return LOCAL_CHANNEL_VALUES.has(channel)
    ? { value: LOCAL_CHANNEL_VALUES.get(channel) }
    : null;
}

// 5.9.3 encodes every rpc-response as `<envelope>\x1f<result JSON>`.
// The lazy result getter is materialized here so the rest of the bridge sees a
// plain object, exactly like the 5.6.2.4 line protocol did.
function decodeDaemonLine(line) {
  const sep = line.indexOf('\u001f');
  if (sep < 0) return JSON.parse(line);
  const envelope = JSON.parse(line.slice(0, sep));
  const raw = line.slice(sep + 1);
  if (envelope.type !== 'rpc-response') return envelope;
  envelope.result = raw.length ? JSON.parse(raw) : undefined;
  return envelope;
}

fs.mkdirSync(LOG_DIR, { recursive: true });
const logFile = path.join(LOG_DIR, 'adapter.log');
function log(...args) {
  const line = `[${new Date().toISOString()}] ${args.join(' ')}`;
  console.log(line);
  try { fs.appendFileSync(logFile, line + '\n'); } catch {}
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.map': 'application/json; charset=utf-8',
  '.wasm': 'application/wasm',
  '.pdf': 'application/pdf',
  '.txt': 'text/plain; charset=utf-8',
};

const { WebSocketServer } = createRequire(path.join(APP_DIR, 'package.json'))('ws');

// ---------------------------------------------------------------------------
// Daemon bridge
// ---------------------------------------------------------------------------
class DaemonBridge {
  constructor() {
    this.child = null;
    this.ready = false;
    this.pending = new Map();   // internalId -> {client, originalId, channel, kind}
    this.rawPending = new Map(); // internalId -> {resolve, reject}
    this.readyWaiters = [];
    this.clients = new Set();   // transport clients
    this.hostClients = new Set();
    this.queue = [];
    this.seq = 0;
    this.machineId = randomUUID();
    this.start();
  }

  start() {
    const env = {
      ...process.env,
      WB_APP_DIR: APP_DIR,
      // Let adapter/wss-proxy.cjs resolve the exact same host-state directory
      // (fnos-proxy.json / fnos-wss.json) as this HTTP process.
      WB_DATA_DIR: DATA_DIR,
      HOME: process.env.WB_HOME || DATA_DIR,
      WORKBUDDY_CONFIG_DIR: path.join(DATA_DIR, '.workbuddy'),
      WORKBUDDY_USER_DATA_DIR: path.join(DATA_DIR, '.workbuddy/app'),
      WORKBUDDY_APP_NAME: 'workbuddy',
      WORKBUDDY_APP_VERSION: APP_VERSION,
      WORKBUDDY_APP_PATH: APP_DIR,
      WORKBUDDY_RESOURCES_PATH: RES_DIR,
      WORKBUDDY_PRODUCT_NAME: 'WorkBuddy',
      WORKBUDDY_APPLICATION_NAME: 'WorkBuddy',
      WORKBUDDY_PROMPT_TEMPLATES_DIR: path.join(RES_DIR, 'resources/templates'),
      WORKBUDDY_LOCALE: process.env.WB_LOCALE || 'zh-CN',
      WORKBUDDY_MENU_LOCALE: process.env.WB_LOCALE || 'zh-CN',
      WORKBUDDY_IS_PACKAGED: '1',
      WORKBUDDY_FS_PROTECTION_ROLE: 'daemon',
    };
    log('starting daemon:', ELECTRON_BIN, DAEMON_ENTRY);
    this.child = spawn(ELECTRON_BIN, [DAEMON_ENTRY, '--stdio'], {
      cwd: process.env.WB_WORKSPACE || APP_DIR,
      env,
      stdio: ['pipe', 'pipe', 'pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    this.child.stdout.setEncoding('utf8');
    this.child.stderr.setEncoding('utf8');
    let buf = '';
    this.child.stdout.on('data', (chunk) => {
      buf += chunk;
      let idx;
      while ((idx = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (line) this.onLine(line);
      }
    });
    this.child.stderr.on('data', (chunk) => {
      for (const line of String(chunk).split(/\r?\n/)) {
        if (!line.trim()) continue;
        log('[daemon-stderr]', line.slice(0, 800)); // WBFNOS-STDERRLOG
      }
    });
    this.child.on('exit', (code, signal) => {
      log(`daemon exited code=${code} signal=${signal}`);
      this.ready = false;
      for (const { reject } of this.rawPending.values()) reject(new Error('daemon exited'));
      this.rawPending.clear();
      for (const resolve of this.readyWaiters.splice(0)) resolve();
      this.child = null;
      setTimeout(() => this.start(), 2000).unref?.();
    });
    this.child.on('error', (err) => log('daemon spawn error:', err.message));
  }

  send(frame) {
    if (!this.child?.stdin?.writable) return false;
    try {
      this.child.stdin.write(JSON.stringify(frame) + '\n');
      return true;
    } catch (err) {
      log('daemon write failed:', err.message);
      return false;
    }
  }

  invoke(channel, args, client, originalId, kind = 'daemon') {
    const id = `wb-${++this.seq}`;
    const frame = { type: 'rpc-request', id, channel, args };
    const softFail = isSoftFallbackChannel(channel);
    if (!this.ready) {
      this.queue.push({ frame, client, originalId, channel, kind, softFail });
      return;
    }
    this.pending.set(id, { client, originalId, channel, kind, softFail });
    if (!this.send(frame)) {
      this.pending.delete(id);
      client.sendError(originalId, 'daemon is not running');
    }
  }

  async request(channel, args) {
    if (!this.ready) {
      await new Promise((resolve) => this.readyWaiters.push(resolve));
    }
    const id = `raw-${++this.seq}`;
    return new Promise((resolve, reject) => {
      this.rawPending.set(id, { resolve, reject });
      if (!this.send({ type: 'rpc-request', id, channel, args })) {
        this.rawPending.delete(id);
        reject(new Error('daemon is not running'));
      }
    });
  }

  flush() {
    const q = this.queue.splice(0);
    for (const item of q) {
      this.pending.set(item.frame.id, item);
      item.softFail = item.softFail ?? isSoftFallbackChannel(item.channel);
      if (!this.send(item.frame)) {
        this.pending.delete(item.frame.id);
        item.client.sendError(item.originalId, 'daemon is not running');
      }
    }
  }

  onLine(line) {
    let frame;
    // 5.9.3 writes `[AccountService] HTTP interceptor registered` and other
    // plain log lines to stdout as well; ignore anything that is not a frame.
    try { frame = decodeDaemonLine(line); } catch { return; }
    if (!frame || typeof frame !== 'object' || !frame.type) return;
    const type = frame.type;
    if (type === 'ready') {
      this.ready = true;
      log('daemon ready pid=' + frame.pid);
      this.flush();
      for (const resolve of this.readyWaiters.splice(0)) resolve();
      // The Electron main process signals "window ready" once; the daemon only
      // registers builtin extensions until then.  Without it resident services
      // (device presence / cloud sync / cloud-assistant) never start.
      //
      // 5.9.3 REPLACED the 5.6.2.4 `extensions:activateByEvent ['onStartup']`
      // hook with the extension-registry lifecycle channel
      // `extensions:startupFinished`, which resumes resident runtimes, starts
      // idle downloads and waits for the permission registry.  Probe it first;
      // keep the legacy call only as a fallback for older daemons.
      setTimeout(() => {
        (async () => {
          try {
            await this.request('extensions:startupFinished', []);
            log('5.9.3 extension startupFinished dispatched');
          } catch (err) {
            log('extensions:startupFinished unavailable:', err.message);
            try {
              await this.request('extensions:activateByEvent', ['onStartup']);
              log('legacy extension onStartup dispatched');
            } catch (err2) {
              log('legacy extension onStartup unavailable:', err2.message);
            }
          }
        })().catch((err) => log('extension startup dispatch error:', err.message));
      }, 1200).unref?.();
      return;
    }
    if (type === 'rpc-response' || type === 'rpc-error') {
      const raw = this.rawPending.get(frame.id);
      if (raw) {
        this.rawPending.delete(frame.id);
        if (type === 'rpc-response') raw.resolve(frame.result);
        else raw.reject(new Error(frame.error?.message || 'daemon rpc error'));
        return;
      }
      const pending = this.pending.get(frame.id);
      if (!pending) return;
      this.pending.delete(frame.id);
      if (pending.kind === 'host') {
        if (type === 'rpc-response') pending.client.sendHostResult(pending.originalId, true, frame.result);
        else if (pending.softFail && frame.error?.code === 4001) pending.client.sendHostResult(pending.originalId, true, undefined);
        else pending.client.sendHostResult(pending.originalId, false, frame.error);
      } else if (type === 'rpc-response') {
        pending.client.sendTransport({
          id: pending.originalId,
          type: 'response',
          channel: frame.channel ?? pending.channel,
          result: frame.result,
        });
      } else if (pending.softFail && frame.error?.code === 4001) {
        // Desktop-only 5.9.3 channel: degrade to an empty success so the
        // React tree keeps rendering instead of throwing.
        pending.client.sendTransport({
          id: pending.originalId,
          type: 'response',
          channel: frame.channel ?? pending.channel,
          result: undefined,
        });
      } else {
        pending.client.sendTransport({
          id: pending.originalId,
          type: 'error',
          channel: frame.channel ?? pending.channel,
          error: frame.error ?? { code: -32000, message: 'daemon error' },
        });
      }
      return;
    }
    if (type === 'rpc-event') {
      const envelope = {
        id: typeof frame.id === 'string' ? frame.id : randomUUID(),
        type: 'event',
        channel: frame.channel,
        result: frame.result,
      };
      for (const client of this.clients) client.sendTransport(envelope);
      for (const client of this.hostClients) client.sendHostEvent(envelope);
      return;
    }
    if (type === 'rpc-request') {
      this.onHostRequest(frame).catch((err) => {
        log('host rpc-request failed:', frame.channel, err && err.message || String(err));
        try { this.send({ type: 'rpc-response', id: frame.id, result: null }); } catch {}
      });
      return;
    }
  }

  // 5.9.3 asks the Electron main process for ~50 services during bootstrap
  // (proxy, cookies, notifications, dialogs, browser runtime, telemetry...).
  // Every one of these must be answered immediately; an unanswered parent RPC
  // blocks the daemon before it emits `ready`.  Values mirror the desktop main
  // process defaults for a headless NAS host.
  async onHostRequest(frame) {
    const channel = String(frame.channel || '');
    const args = Array.isArray(frame.args) ? frame.args : [];
    let result = null;
    switch (channel) {
      case 'desktopHost:getMachineId':
        result = this.machineId;
        break;
      case 'desktopHost:getEffectiveProxyMode':
        result = effectiveProxyMode();
        break;
      case 'desktopHost:resolveProxy': {
        const target = args[0] && args[0].targetUrl ? String(args[0].targetUrl) : '';
        result = resolveProxyRule(target);     // PAC rule string, never null
        break;
      }
      case 'desktopHost:applyProxySettings': {
        const payload = args[0] && args[0].settings ? args[0].settings : (args[0] || {});
        result = await applyProxySettings(payload);
        break;
      }
      case 'desktopHost:getColorScheme':
        result = 'light';
        break;
      case 'desktopHost:getAutoLaunchEnabled':
        result = false;
        break;
      case 'desktopHost:microphonePermission':
        result = 'not-determined';
        break;
      case 'desktopHost:requestMicrophonePermission':
        result = false;
        break;
      case 'desktopHost:showOpenDialog':
        result = { canceled: true, filePaths: [] };
        break;
      case 'desktopHost:showSaveDialog':
        result = { canceled: true, filePath: '' };
        break;
      case 'desktopHost:showMessageBox':
        result = { response: 0, checkboxChecked: false };
        break;
      case 'desktopHost:cookieGet':
        result = hostCookieGet(args[0] || {});
        break;
      case 'desktopHost:cookieSet':
        result = hostCookieSet(args[0] || {});
        break;
      case 'desktopHost:cookieRemove':
        result = hostCookieRemove(args[0] || {});
        break;
      case 'desktopHost:clearDefaultSessionCookiesForDomains':
        result = hostClearCookies(args[0] || {}, 'default');
        break;
      case 'desktopHost:clearLexiangPartitionCookiesForDomains':
        result = hostClearCookies(args[0] || {}, 'tdoc-import');
        break;
      case 'desktopHost:openExternal':
      case 'desktopHost:openPath':
      case 'desktopHost:showItemInFolder':
        result = true;                        // no local desktop to open
        break;
      case 'desktopHost:decryptLegacyAuthSession':
        result = null;
        break;
      case 'desktopHost:getTuringDeviceToken':
        result = '';
        break;
      case 'desktopHost:clientToolExecute':
        result = { success: false, error: 'desktop host tool unavailable in NAS mode' };
        break;
      case 'desktopHost:browserRuntimeReconcileSessions':
      case 'desktopHost:browserRuntimeActivate':
      case 'desktopHost:browserRuntimePrepareSession':
      case 'desktopHost:browserRuntimeReleaseSession':
      case 'desktopHost:computerUseActivate':
      case 'desktopHost:computerUsePrepareSession':
      case 'desktopHost:computerUseReleaseSession':
        result = { sessions: [], ready: false };
        break;
      case 'desktopHost:monitorApplyRendererSessionId':
      case 'desktopHost:monitorStoreSessionCreateTiming':
        result = undefined;
        break;
      case 'desktopHost:requestWecomAgentConfirm':
        result = { status: 'rejected', reason: 'headless' };
        break;
      default:
        // Notifications, telemetry, proxy settings, task activity etc. are
        // fire-and-forget in the desktop main process.  Always answer.
        if (!/^desktopHost:/.test(channel)) {
          log('unhandled host rpc-request:', channel, JSON.stringify(args).slice(0, 300));
        }
        result = null;
    }
    this.send({ type: 'rpc-response', id: frame.id, result });
  }
}

// ---------------------------------------------------------------------------
// Conversation event subscriptions
//
// The desktop main process aggregates renderer subscription payloads
// ({event, active, conversationId}) and forwards the normalized form
// ({event, activeConversationIds}) to the daemon.  Without this layer the
// renderer's subscription call is rejected and message sending never starts.
// ---------------------------------------------------------------------------
class ConversationSubscriptions {
  constructor(bridge) {
    this.bridge = bridge;
    this.states = new Map();
    this.syncChain = Promise.resolve();
  }

  stateFor(client) {
    let st = this.states.get(client);
    if (!st) {
      st = { requestUpdates: new Set(), currentIds: new Set(), currentReported: false, listChanged: false };
      this.states.set(client, st);
    }
    return st;
  }

  async update(client, value) {
    if (!value || typeof value !== 'object' || typeof value.active !== 'boolean') {
      throw new Error('invalid conversation event subscription');
    }
    const st = this.stateFor(client);
    if (value.event === 'listChanged') {
      st.listChanged = value.active;
    } else if (value.event === 'current') {
      const ids = Array.isArray(value.conversationIds)
        ? value.conversationIds
        : (typeof value.conversationId === 'string' ? [value.conversationId] : null);
      if (!ids || !ids.every((id) => typeof id === 'string')) {
        throw new Error('invalid conversation event subscription');
      }
      st.currentReported = true;
      if (value.active && ids.length > 0) st.currentIds = new Set(ids);
      else st.currentIds.clear();
    } else if (value.event === 'requestUpdate') {
      if (typeof value.conversationId !== 'string') {
        throw new Error('invalid conversation event subscription');
      }
      if (value.active) st.requestUpdates.add(value.conversationId);
      else st.requestUpdates.delete(value.conversationId);
    } else {
      throw new Error('invalid conversation event subscription');
    }
    await this.sync();
  }

  remove(client) {
    this.states.delete(client);
    return this.sync();
  }

  sync() {
    const run = () => this.doSync();
    this.syncChain = this.syncChain.then(run, run);
    return this.syncChain;
  }

  async doSync() {
    const active = new Set();
    const current = new Set();
    let listChanged = false;
    let currentReported = false;
    for (const st of this.states.values()) {
      for (const id of st.requestUpdates) active.add(id);
      for (const id of st.currentIds) current.add(id);
      listChanged = listChanged || st.listChanged;
      currentReported = currentReported || st.currentReported;
    }
    for (const id of current) active.add(id);
    const channel = 'wb:internal:conversation-event-subscription';
    const jobs = [
      this.bridge.request(channel, [{ event: 'requestUpdate', activeConversationIds: [...active] }]),
      this.bridge.request(channel, [{ event: 'listChanged', active: listChanged }]),
    ];
    if (currentReported) {
      jobs.push(this.bridge.request(channel, [{ event: 'current', currentConversationIds: [...current] }]));
    }
    await Promise.all(jobs);
  }
}

// ---------------------------------------------------------------------------
// Transport client (one per browser page / MessagePort)
// ---------------------------------------------------------------------------
// ---------------------------------------------------------------------------
// DevTools terminal.  In the desktop build these IPC channels are owned by the
// Electron main process; the stdio daemon does not register them.  On fnOS we
// implement the identical channel set with the node-pty binary bundled in the
// original DEB, so the terminal panel drives a real shell on the NAS.
// ---------------------------------------------------------------------------
const TERMINAL_PREFIX = 'workbuddy:devtools-terminal:';
const appRequire = createRequire(path.join(APP_DIR, 'package.json'));
let nodePty = null;
try {
  nodePty = appRequire('@lydell/node-pty');
} catch (err) {
  log('node-pty unavailable, terminal falls back to empty sessions:', err.message);
}

// Fallback when the platform PTY binary cannot be loaded (e.g. the Windows
// build of the DEB has no conpty.dll).  A plain interactive shell over pipes
// still gives a usable terminal; on fnOS the native node-pty path is used.
function createPipeTerminal(shell, cwd) {
  const proc = spawn(shell, [], {
    cwd, env: { ...process.env }, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
  });
  let onData = () => {};
  let onExit = () => {};
  proc.stdout.on('data', (d) => onData(d.toString('utf8')));
  proc.stderr.on('data', (d) => onData(d.toString('utf8')));
  proc.on('exit', (code) => onExit({ exitCode: code }));
  proc.on('error', (err) => onData('\r\n[terminal] ' + err.message + '\r\n'));
  return {
    onData: (cb) => { onData = cb; },
    onExit: (cb) => { onExit = cb; },
    write: (data) => { try { proc.stdin.write(data); } catch {} },
    resize: () => {},
    kill: () => { try { proc.kill(); } catch {} },
  };
}

class TerminalService {
  constructor() {
    this.sessions = new Map();
    this.subscriptions = new Map();
  }

  static shell() {
    if (process.platform === 'win32') return process.env.COMSPEC || 'cmd.exe';
    return process.env.SHELL || '/bin/bash';
  }

  publish(subscriptionId, event) {
    const envelope = {
      channel: TERMINAL_PREFIX + 'event',
      result: { subscriptionId, ...event },
    };
    const sub = this.subscriptions.get(subscriptionId);
    if (sub && sub.client) sub.client.sendHostEvent(envelope);
    else for (const client of bridge.hostClients) client.sendHostEvent(envelope);
  }

  publishToSession(sessionId, event) {
    for (const [id, sub] of this.subscriptions) {
      if (sub.sessionId === sessionId) this.publish(id, event);
    }
  }

  async handle(name, payload, client) {
    const p = payload && typeof payload === 'object' ? payload : {};
    switch (name) {
      case 'list':
        return [...this.sessions.values()].map((s) => s.info);

      case 'create': {
        const id = randomUUID();
        const cwd = typeof p.cwd === 'string'
          ? resolveWorkspacePath(p.cwd)
          : (process.env.WB_WORKSPACE || APP_DIR);
        const cols = Number.isInteger(p.cols) ? p.cols : 80;
        const rows = Number.isInteger(p.rows) ? p.rows : 24;
        const shell = TerminalService.shell();
        const info = { id, title: path.basename(shell), cwd, status: 'running' };
        const entry = { info, process: null };
        if (nodePty) {
          try {
            const opts = { name: 'xterm-256color', cols, rows, cwd, env: { ...process.env } };
            if (process.platform === 'win32') opts.useConptyDll = true;
            entry.process = nodePty.spawn(shell, [], opts);
          } catch (err) {
            log('terminal pty unavailable, using pipe shell:', err.message);
            entry.process = null;
          }
        }
        if (!entry.process) entry.process = createPipeTerminal(shell, cwd);
        entry.process.onData((chunk) => {
          this.publishToSession(id, {
            type: 'data',
            data: Buffer.from(chunk, 'utf8').toString('base64'),
          });
        });
        entry.process.onExit(({ exitCode }) => {
          info.status = 'exited';
          this.publishToSession(id, { type: 'closed', exitCode });
        });
        this.sessions.set(id, entry);
        return info;
      }

      case 'close': {
        const entry = this.sessions.get(p.sessionId);
        if (!entry) return { ok: true };
        entry.info.status = 'exited';
        this.publishToSession(p.sessionId, { type: 'closed' });
        try { entry.process && entry.process.kill(); } catch {}
        this.sessions.delete(p.sessionId);
        return { ok: true };
      }

      case 'rename': {
        const entry = this.sessions.get(p.sessionId);
        if (entry && typeof p.title === 'string') {
          entry.info.title = p.title.slice(0, 100);
          this.publishToSession(p.sessionId, { type: 'title_changed', title: entry.info.title });
        }
        return { ok: true };
      }

      case 'resize': {
        const entry = this.sessions.get(p.sessionId);
        if (entry && entry.process && Number.isInteger(p.cols) && Number.isInteger(p.rows)) {
          try { entry.process.resize(p.cols, p.rows); } catch {}
        }
        return { resized: true };
      }

      case 'attach': {
        if (!this.sessions.has(p.sessionId)) throw new Error('Terminal session is not running');
        const subscriptionId = randomUUID();
        this.subscriptions.set(subscriptionId, { sessionId: p.sessionId, client });
        return { subscriptionId, initialReplay: [], initialData: '' };
      }

      case 'input': {
        const sub = this.subscriptions.get(p.subscriptionId);
        const entry = sub && this.sessions.get(sub.sessionId);
        if (entry && entry.process && typeof p.data === 'string') {
          try { entry.process.write(p.data); } catch {}
        }
        return { ok: true };
      }

      case 'detach':
        this.subscriptions.delete(p.subscriptionId);
        return { ok: true };

      default:
        return undefined;
    }
  }
}

const terminals = new TerminalService();

class TransportClient {
  constructor(ws) {
    this.ws = ws;
    this.sessionId = 'local-daemon-' + randomUUID();
  }
  send(obj) {
    if (this.ws.readyState !== 1) return;
    let text = JSON.stringify(obj);
    // Electron serves extensions from a custom `wb-extension://` protocol.
    // Rewrite daemon-supplied URLs to the adapter's read-only resource mount.
    // Use an ABSOLUTE http URL: the daemon's resolveExtensionUrl() treats any
    // non-scheme string as a relative path and would wrap it a second time
    // (wb-extension://library/_wb/res/...), breaking icons and guests.
    if (text.indexOf('wb-extension://') >= 0) {
      // WBFNOS-GATEWAY-EXTURL: over the HTTPS domain entry (e.g. <your-nas>.fnos.net)
      // the previous hardcoded `http://<host>/_wb/res/...` was blocked as mixed
      // content AND lost the /app/workbuddy gateway prefix — the extension UI
      // (data import / ima / …) is a Module Federation remote loaded from this
      // URL, so every such panel died with 「网络异常」.  Build the origin from
      // the WS connection: the gateway path implies HTTPS, and its prefix must
      // be retained; direct-IP access stays plain http on the bare root.
      // [fnos-fix] Use the browser's real origin (scheme+host+port) from the
      // WS handshake. Old code forced https: for any gateway path and dropped
      // the port -> https://host/... hit :443 (Lucky) -> 404 -> data-import
      // Module Federation remote failed with 「网络异常」.
      const host = this.host || '127.0.0.1:' + PORT;
      let origin = this.origin || '';
      if (!/^https?:\/\//i.test(origin)) {
        origin = (this.gwPrefix ? 'https:' : 'http:') + '//' + host;
      }
      origin = origin.replace(/\/+$/, '') + (this.gwPrefix || '');
      text = text.replace(/wb-extension:\/\/([A-Za-z0-9_.-]+)\//g,
        origin + '/_wb/res/resources/extensions/$1/');
      log(`exturl-rewrite gw=${this.gwPrefix || '-'} host=${host} -> ${origin}/_wb/res/resources/extensions/…`);
    }
    this.ws.send(text);
  }
  sendTransport(json) {
    this.send({ sessionId: this.sessionId, kind: 'message', json });
  }
  sendError(id, message) {
    this.sendTransport({ id, type: 'error', error: { code: -32000, message } });
  }
  sendHostResult(id, ok, value) {
    this.send({ kind: 'hostResult', id, ok, ...(ok ? { result: value } : { error: value }) });
  }
  sendHostEvent(envelope) {
    this.send({ kind: 'hostEvent', envelope });
  }
}

// ---------------------------------------------------------------------------
// HTTP + WebSocket
// ---------------------------------------------------------------------------
const bridge = new DaemonBridge();
const conversationSubs = new ConversationSubscriptions(bridge);
const wss = new WebSocketServer({ noServer: true });

// ---------------------------------------------------------------------------
// Edge-sync (数据导入 / 跨设备同步) diagnostics.
//
// The 5.9.3 UI maps ANY failed peer command to `code.offline`, whose Chinese
// copy is 「对方设备已断开」.  That is misleading: the device list is only an
// HTTP snapshot from /devices/online, while selecting/importing needs the
// channel-sdk WebSocket P2P channel.  These endpoints let a NAS operator tell
// "the other PC is really offline" apart from "this NAS never connected".
// ---------------------------------------------------------------------------
let edgeSyncReport = null;

async function edgeSyncDiagnostics() {
  const date = new Date().toISOString().slice(0, 10);
  const logPath = path.join(DATA_DIR, '.workbuddy', 'logs', date, 'edge-sync.log');
  let tail = '';
  try { tail = (await fsp.readFile(logPath, 'utf8')).slice(-400000); }
  catch { /* no edge-sync log yet (not logged in / extension not started) */ }
  const last = (re) => {
    const m = Array.from(tail.matchAll(re));
    return m.length ? String(m[m.length - 1][0]).slice(0, 320) : null;
  };
  const credFail = last(/CHANNEL-CREDS failed: status=\d+[^\n]*/g);
  const devicesLine = last(/DEVICES\/ONLINE (?:OK[^\n]*|failed:[^\n]*)/g);
  const handshake = last(/handshake failed:[^\n]*/g);
  const wechatmp = last(/WECHATMP_SNAPSHOT_OK enabled=\w+/g);
  const loginDone = last(/onLoginReady_DONE[^\n]*/g);
  const listening = last(/LISTENING channel=[^\n]*/g);
  // Task-import channel evidence: with the WBFNOS-GATE-BYPASS patch the real
  // channel request is the authoritative liveness test, so the log lines it
  // writes on failure are the ground truth for 「对方设备暂时没有响应」.
  const invFail = last(/TASK_IMPORT_INVENTORY_FAIL[^\n]*/g);
  const startFail = last(/TASK_IMPORT_START_FAIL[^\n]*/g);
  const gateBypass = last(/TASK_IMPORT_GATE_OFFLINE_PROCEED[^\n]*/g);
  const scopeFail = last(/CHANNEL_SCOPE_REFRESH_FAIL[^\n]*/g);
  const statusMatch = credFail && credFail.match(/status=(\d+)/);
  const credStatus = statusMatch ? Number(statusMatch[1]) : null;
  const channelSdkNow = loginDone ? /channelSdkNow=true/.test(loginDone) : null;
  const live = edgeSyncReport && edgeSyncReport.data ? edgeSyncReport.data : null;
  const liveCredError = live && live.credentialError ? String(live.credentialError) : '';
  const liveCredStatus = (liveCredError.match(/(?:status|HTTP)[^0-9]{0,12}(\d{3})/i) || [])[1] || null;
  const proxyMode = effectiveProxyMode();

  // Real WSS transport evidence.  This is the layer that used to be invisible:
  // HTTP could succeed through the proxy while Node's native WebSocket ignored
  // HTTPS_PROXY entirely, and the UI blamed the other computer.
  let wssEvents = [];
  try {
    const parsed = JSON.parse(await fsp.readFile(WSS_FILE, 'utf8'));
    if (Array.isArray(parsed)) wssEvents = parsed;
  } catch { /* daemon has not opened a WSS connection yet */ }
  const wssLast = wssEvents.length ? wssEvents[wssEvents.length - 1] : null;
  const wssLastError = [...wssEvents].reverse().find((e) => e && e.phase === 'error') || null;
  const wssLastOpen = [...wssEvents].reverse().find((e) => e && e.phase === 'open') || null;
  const wssErrorIsLatest = !!wssLastError
    && (!wssLastOpen || String(wssLastError.at) > String(wssLastOpen.at));
  const wss = {
    path: WSS_FILE,
    installed: wssEvents.some((e) => e && e.phase === 'installed'),
    connections: wssEvents.filter((e) => e && e.phase === 'open').length,
    events: wssEvents.length,
    last: wssLast,
    lastError: wssLastError,
    lastOpen: wssLastOpen,
    failing: wssErrorIsLatest,
    recent: wssEvents.slice(-8),
  };

  // The channel-sdk itself records the exact handshake error; expose it so a
  // real socket failure is never collapsed into "peer offline".
  const liveHandshakeError = live && live.handshakeError
    ? String(typeof live.handshakeError === 'object' ? (live.handshakeError.message || JSON.stringify(live.handshakeError)) : live.handshakeError).slice(0, 400)
    : null;

  const advice = [];
  const actions = [];

  if (wssErrorIsLatest) {
    const e = wssLastError;
    advice.push('实测 WSS 出站失败（不是对方电脑离线）：目标 ' + (e.target || '?')
      + '，代理 ' + (e.proxy || 'DIRECT')
      + '，错误 ' + String(e.error || 'unknown').slice(0, 180) + '。');
    if (!e.proxied && proxyMode !== 'none') {
      advice.push('这次 WSS 连接没有走代理（可能命中 NO_PROXY 或代理未配置）。检查 /_wb/edge-sync/proxy 与 noProxy 列表。');
    } else if (!e.proxied) {
      advice.push('当前为直连。若 NAS 不能直接访问公网 443，配置代理后本版的 channel-sdk WSS 会自动走 HTTP CONNECT 隧道，无需重启应用。');
      actions.push('curl -X POST -H "Content-Type: application/json" -d \'{"mode":"manual","url":"http://<代理主机>:<端口>"}\' "http://127.0.0.1:' + PORT + '/_wb/edge-sync/proxy?token=<入口token>"');
    } else {
      advice.push('WSS 已走代理仍失败：确认代理允许 CONNECT 到 443、未拦截 WebSocket 升级，且代理本身可访问 ' + (e.target || '目标域名') + '。');
    }
  }
  if (liveHandshakeError) {
    advice.push('channel-sdk 原始握手错误：' + liveHandshakeError);
  }

  if (live && live.credentialsOk === true && live.hasSdkAfter === false) {
    advice.push('实测凭证已能正常签发，但 channel-sdk 长连接仍没建立 —— 问题不在账号，也不在对方电脑，而是 NAS 出站 WSS(443) 被阻断或代理未生效。');
    if (proxyMode === 'none') {
      advice.push('当前代理模式为 none（直连）。若这台 NAS 不能直接访问公网 WSS，请在设置 → 网络代理里配置代理；本版已修复代理不生效的缺陷。');
      actions.push('也可以直接执行：curl -X POST -H "Content-Type: application/json" -d \'{"mode":"manual","url":"http://<代理主机>:<端口>"}\' "http://127.0.0.1:' + PORT + '/_wb/edge-sync/proxy?token=<入口token>"');
    } else {
      advice.push('当前代理模式为 ' + proxyMode + '，已生效。请确认代理允许 CONNECT 到 443 端口、且未拦截 WebSocket 升级。');
    }
  } else if (liveCredStatus === '401' || liveCredStatus === '403' || credStatus === 401 || credStatus === 403) {
    advice.push('云端凭证被拒绝（HTTP ' + (liveCredStatus || credStatus) + '）：这台 NAS 的登录态已过期，或该设备尚未在当前账号下完成注册。设备列表来自 HTTP 快照，能列出对方电脑不代表凭证有效。');
    actions.push('在 fnOS 版里退出登录 → 用与对方电脑相同的账号重新登录 → 重新打开「设置 → 数据导入」触发预检 → 再查本端点。');
  } else if (liveCredError || credFail) {
    const detail = liveCredError || credFail;
    advice.push('云端凭证请求失败：' + String(detail).slice(0, 220));
    if (/ENOTFOUND|ETIMEDOUT|ECONNREFUSED|EHOSTUNREACH|socket hang up|proxy/i.test(String(detail))) {
      advice.push('这是网络层失败，不是账号问题：检查 NAS 出站 HTTPS(443) 与代理配置。');
      actions.push('配置代理后可重试：curl -X POST -H "Content-Type: application/json" -d \'{"mode":"manual","url":"http://<代理主机>:<端口>"}\' "http://127.0.0.1:' + PORT + '/_wb/edge-sync/proxy?token=<入口token>"');
    }
  }
  if (channelSdkNow === false || (handshake && !listening)) {
    advice.push('本端 channel-sdk 长连接未建立：设备列表只是 /devices/online 的 HTTP 快照，能看到对方电脑不等于能发指令。');
  }
  if (invFail || scopeFail || startFail) {
    advice.push('本端→对端真实通道请求失败（这就是「对方设备暂时没有响应」的底层原因）：'
      + [scopeFail, invFail, startFail].filter(Boolean).join(' | ').slice(0, 400));
    if (/channel not connected/i.test(String(invFail) + String(startFail))) {
      advice.push('channel-sdk 长连接未建立就发起了跨端请求：回看 wss/握手证据，先解决本端出站 WSS。');
    } else if (/timed out|timeout/i.test(String(invFail) + String(startFail))) {
      advice.push('指令已发出但对端 30s 没回：大概率对端收到后没有处理（对端 edge-sync 被禁用/未订阅 executor 通道/版本协议不兼容）。请在对端电脑查 edge-sync 日志。');
    } else if (/scope|credential|401|403/i.test(String(scopeFail))) {
      advice.push('向对方设备通道发布所需的 extra scope 授权失败：云端拒绝为该通道签发凭证。');
    }
  }
  if (devicesLine && /failed/.test(devicesLine)) {
    advice.push('在线设备快照拉取失败：' + devicesLine + '。设备列表可能为空或来自缓存。');
  }
  if (wechatmp && /enabled=false/.test(wechatmp)) {
    advice.push('本机「允许移动端连接」被关闭，云同步指令会被拒绝；请在设置里重新开启。');
  }
  if (!advice.length && channelSdkNow === true && listening) {
    advice.push('本端同步通道正常。若仍提示无法连接，请确认对方电脑的 WorkBuddy 正在运行、登录同一账号、且对方未关闭云同步。');
  }
  if (!advice.length) {
    advice.push('暂无足够运行日志：请打开一次「设置 → 数据导入」触发预检，然后重新查询本端点。');
  }
  return {
    ok: true,
    ts: new Date().toISOString(),
    daemonReady: bridge.ready,
    logPath,
    // Live values reported by the renderer shim (may be null before the
    // settings page has been opened once).
    live: live && {
      reportedAt: new Date(edgeSyncReport.ts).toISOString(),
      ...live,
    },
    evidence: {
      credentialsRequest: credFail,
      credentialsHttpStatus: liveCredStatus ? Number(liveCredStatus) : credStatus,
      liveCredentialError: liveCredError || null,
      onlineDevicesSnapshot: devicesLine,
      lastHandshakeError: handshake,
      liveHandshakeError,
      remoteViewSnapshot: wechatmp,
      loginReady: loginDone,
      executorSubscription: listening,
      channelSdkConnected: channelSdkNow,
      taskImportEvidence: {
        inventoryFail: invFail,
        startFail,
        gateBypass,
        scopeRefreshFail: scopeFail,
      },
    },
    proxy: {
      mode: proxyMode,
      urlConfigured: !!(proxyState.url || ENV_PROXY_URL),
      noProxy: proxyState.noProxy || ENV_NO_PROXY || '',
      env: proxyEnv(),
      persistedAt: PROXY_FILE,
    },
    wss,
    cookieJar: {
      path: COOKIE_FILE,
      scopes: Object.fromEntries(Object.entries(cookieJar).map(([k, v]) => [k, Array.isArray(v) ? v.length : 0])),
    },
    advice,
    actions,
  };
}

function tokenOk(req, url) {
  if (!TOKEN) return true;
  if (url.searchParams.get('token') === TOKEN) return true;
  const cookie = req.headers.cookie || '';
  return cookie.split(';').some((c) => c.trim() === `workbuddy_token=${TOKEN}`);
}

async function serveIndex(res, withCookie) {
  let html = await fsp.readFile(path.join(RENDERER_DIR, 'index.html'), 'utf8');
  // The 5.9.3 preload normally injects the real host platform.  In the browser
  // we supply it here so platform-gated features (sandbox, local models, node
  // pty, office engine) resolve the correct Linux ABI.
  const hostInfo = JSON.stringify({
    platform: 'linux',
    arch: process.arch,          // x64 | arm64
    hostArch: process.arch,
    appVersion: APP_VERSION,
  });
  const shim = `<script>window.__WB_HOST_INFO__=${hostInfo};</script>\n`
    // WBFNOS-GATEWAY: relative shim URL.  Over the fnOS unified gateway the
    // page lives at /app/workbuddy/<token>/ and the fnOS nginx only forwards
    // that prefix — an absolute /_wb/shim.js would 404 there (no shim → the
    // renderer's window.workbuddyDesktop bridge is missing → skeleton never
    // resolves).  Relative resolution works in every layout.
    + `<script src="./_wb/shim.js"></script>`;
  if (html.includes('<head>')) html = html.replace('<head>', `<head>\n  ${shim}`);
  else html = shim + html;
  const headers = { 'Content-Type': MIME['.html'], 'Cache-Control': 'no-store' };
  if (withCookie && TOKEN) {
    headers['Set-Cookie'] = `workbuddy_token=${encodeURIComponent(TOKEN)}; Path=/; SameSite=Lax`;
  }
  res.writeHead(200, headers);
  res.end(html);
}

async function mainHandler(req, res) {
  const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
  let entryToken = false;
  // WBFNOS-GATEWAY: unified-gateway access (HTTPS domain, e.g.
  // https://<your-nas>.fnos.net).  The fnOS desktop opens the app window at
  // `https://<host>/app/workbuddy/<token>` and the fnOS nginx gateway
  // forwards the request — gatewayPrefix `/app/workbuddy` intact — to this
  // adapter (via the gatewaySocket unix socket, and equivalently over TCP).
  // Strip the prefix up-front so every route below sees its plain path.
  // Direct IP entry (`/<token>`) is unaffected (the prefix never matches).
  let gwPrefix = '';
  {
    const __p = url.pathname;
    if (__p === GATEWAY_PREFIX) { url.pathname = '/'; gwPrefix = GATEWAY_PREFIX; }
    else if (__p.startsWith(GATEWAY_PREFIX + '/')) { url.pathname = __p.slice(GATEWAY_PREFIX.length); gwPrefix = GATEWAY_PREFIX; }
  }
  // WBFNOS-SLASHFIX: after stripping the prefix an unsubstituted entry token
  // leaves `//_wb/...`; collapse leading slashes so internal /_wb APIs and the
  // SPA fallback are reached instead of a stray double-slash path.
  if (url.pathname.startsWith('//')) url.pathname = '/' + url.pathname.replace(/^\/+/, '');
  if (TOKEN) {
    const parts = url.pathname.split('/');
    let seg = '';
    try { seg = decodeURIComponent(parts[1] || ''); } catch {}
    if (seg === TOKEN) {
      entryToken = true;
      const rest = url.pathname.slice(('/' + parts[1]).length);
      if (!rest) {
        // WBFNOS-SLASH308: the fnOS desktop entry URL has no trailing slash
        // (`/<token>`).  Relative paths in index.html (`./assets/...`,
        // `./skeleton/...`) then resolve against the ROOT (`/assets/...`),
        // dropping the token prefix — without a cookie the main UI JS 401s,
        // the page sticks on the skeleton and fnOS shows 「启动失败」.  A
        // first-open browser has no cookie yet, so the user must press 重启
        // (which re-loads the iframe and lands the Set-Cookie).  Redirecting
        // to `/<token>/` fixes relative-path resolution for every entry,
        // cookie or not.  Gateway access keeps the /app/workbuddy prefix in
        // the Location so the redirect stays on the gateway path.
        res.writeHead(308, { Location: gwPrefix + '/' + parts[1] + '/' + url.search });
        res.end();
        return;
      }
      url.pathname = rest.startsWith('/') ? rest : '/' + rest;
    } else if (seg === '__WORKBUDDY_TOKEN__') {
      // WBFNOS-PLACEHOLDER-ENTRY: fnOS app-center freezes the literal
      // `__WORKBUDDY_TOKEN__` placeholder from ui/config into the desktop /
      // web entry URL at install time.  The runtime token sync cannot refresh
      // an already-registered entry (and the install dir is read-only), so the
      // browser keeps requesting `/__WORKBUDDY_TOKEN__` forever -> 401.  Redirect
      // to the authoritative TOKEN instead: shim WB_DIR, WS URL, the token
      // cookie and tokenOk() then all use the real token, with no dependency
      // on fnOS re-registering the entry.  Use 307 (not cached) and keep the
      // gateway prefix so the redirect stays on the /app/workbuddy path.
      const rest = url.pathname.slice(('/' + parts[1]).length) || '/';
      const loc = (gwPrefix || GATEWAY_PREFIX) + '/' + TOKEN + (rest.startsWith('/') ? rest : '/' + rest) + url.search;
      log(`http placeholder-entry -> 307 ${loc.slice(0, 90)}`);
      res.writeHead(307, { Location: loc, 'Cache-Control': 'no-store' });
      res.end();
      return;
    }
  }
  // WBFNOS-HTTPLOG: per-request access log (skip static assets) — used to
  // diagnose the fnOS desktop window's「启动失败」probe sequence.
  if (!url.pathname.startsWith('/_wb/res/') && !url.pathname.startsWith('/assets/') && !url.pathname.startsWith('/_wb/shim.js')) {
    const __t0 = Date.now();
    const __proto = req.headers['sec-websocket-protocol'] || req.headers.upgrade || '';
    res.on('finish', () => {
      log(`http ${req.method} ${url.pathname.slice(0, 90)}${__proto ? ' [ws]' : ''} -> ${res.statusCode} ${Date.now() - __t0}ms entryToken=${entryToken}`);
    });
  }
  if (url.pathname === '/_wb/health') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      ok: true,
      ready: bridge.ready,
      version: APP_VERSION,
      app: 'workbuddy-fnos',
      platform: process.platform,
      arch: process.arch,
      node: process.version,
    }));
    return;
  }
  // Bundled, read-only program assets (extension bundles, icons, templates,
  // guest pages) are requested by the renderer via fetch() without credentials.
  // They contain no user data, so allow them without the desktop entry token.
  const isBundledResource = url.pathname.startsWith('/_wb/res/');
  if (!entryToken && !isBundledResource && !tokenOk(req, url)) {
    // WBFNOS-PROBE200: the fnOS app-center launch probe hits GET / without any
    // token; a 401 here makes the desktop entry show 「启动失败」 intermittently
    // (whenever the app was cold-started).  Answer the bare root path with a
    // neutral 200 placeholder — no UI, no data — while every other route
    // (assets, WS upgrade, /_wb API, renderer) stays token-protected.
    if ((url.pathname === '/' || url.pathname === '/index.html') && (req.method === 'GET' || req.method === 'HEAD')) {
      res.writeHead(200, { 'Content-Type': MIME['.html'], 'Cache-Control': 'no-store' });
      res.end('<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8"><title>WorkBuddy</title></head>'
        + '<body style="font-family:system-ui,sans-serif;color:#888;display:flex;align-items:center;justify-content:center;height:92vh;margin:0">'
        + '<div>WorkBuddy 服务运行中 — 请从飞牛桌面打开 WorkBuddy</div></body></html>');
      return;
    }
    res.writeHead(401, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('unauthorized — open WorkBuddy from the fnOS desktop entry');
    return;
  }
  if (url.pathname === '/_wb/shim.js') {
    try {
      // WBFNOS-GATEWAY: inject the real wizard token — over the gateway the
      // token sits in pathname segment 3 (/app/workbuddy/<token>/) and the
      // shim's legacy first-segment sniff would grab 'app'.
      const raw = await fsp.readFile(SHIM_PATH, 'utf8');
      const js = Buffer.from(raw.replace('"__WB_ENTRY_TOKEN__"', JSON.stringify(TOKEN || '')));
      res.writeHead(200, { 'Content-Type': MIME['.js'], 'Cache-Control': 'no-store' });
      res.end(js);
    } catch (err) {
      res.writeHead(500); res.end(String(err));
    }
    return;
  }
  // Edge-sync self-check + live renderer report.  Both require the entry token.
  if (url.pathname === '/_wb/edge-sync/report' && req.method === 'POST') {
    let body = '';
    try { for await (const chunk of req) body += chunk; } catch {}
    let payload = {};
    try { payload = JSON.parse(body || '{}'); } catch {}
    // Merge instead of replace: partial probes (e.g. the startup-only
    // workspaces probe) must not wipe the previous full preflight report.
    edgeSyncReport = {
      ts: Date.now(),
      data: { ...((edgeSyncReport && edgeSyncReport.data) || {}), ...payload },
    };
    res.writeHead(200, { 'Content-Type': MIME['.json'], 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({ ok: true }));
    return;
  }
  if (url.pathname === '/_wb/edge-sync/status') {
    res.writeHead(200, { 'Content-Type': MIME['.json'], 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(await edgeSyncDiagnostics(), null, 2));
    return;
  }
  // Inspect / fix the NAS outbound proxy without needing the Settings UI.
  // GET  -> current state;  POST {"mode":"manual","url":"http://host:port"}
  // (or {"mode":"none"}) -> persist and apply immediately to new requests.
  if (url.pathname === '/_wb/edge-sync/proxy') {
    let payload = {};
    if (req.method === 'POST') {
      let body = '';
      try { for await (const chunk of req) body += chunk; } catch {}
      try { payload = JSON.parse(body || '{}'); } catch {}
      await applyProxySettings(payload.settings || payload);
    }
    res.writeHead(200, { 'Content-Type': MIME['.json'], 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({
      ok: true,
      mode: effectiveProxyMode(),
      urlConfigured: !!(proxyState.url || ENV_PROXY_URL),
      noProxy: proxyState.noProxy || ENV_NO_PROXY || '',
      env: proxyEnv(),
      sampleRule: resolveProxyRule('https://www.workbuddy.cn/edge-cloud/credentials'),
      wssProbe: (() => {
        try {
          const events = JSON.parse(fs.readFileSync(WSS_FILE, 'utf8'));
          return { events: events.length, last: events[events.length - 1] || null };
        } catch { return { events: 0, last: null }; }
      })(),
      note: '代理对新请求立即生效：daemon 的 channel-sdk WSS 每次连接都会重读该配置并走 HTTP CONNECT 隧道，无需重启应用；HTTP 侧环境变量同步刷新。WSS 实测结果见 /_wb/edge-sync/status 的 wss 字段。',
    }, null, 2));
    return;
  }
  // Sandboxed NAS directory listing for the shim's browser-side picker.
  // The renderer may pass a desktop-local defaultPath (left over from a
  // Windows/macOS profile).  Never browse outside the NAS share roots: fall
  // back to the first available NAS root instead of failing the whole dialog.
  if (url.pathname === '/_wb/fs/list') {
    const requested = url.searchParams.get('path') || '';
    const availableRoots = getFsRoots().filter((r) => {
      try { return fs.statSync(r).isDirectory(); } catch { return false; }
    });
    let root = requested ? fsRootFor(requested) : null;
    let fallback = false;
    if (!root) {
      root = availableRoots[0] || DATA_DIR;
      fallback = !!requested;
    }
    let current = path.resolve(requested || root || DATA_DIR);
    if (!fsRootFor(current)) {
      current = path.resolve(root);
      fallback = true;
    }
    if (!root) {
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('forbidden — no WorkBuddy NAS workspace root is available');
      return;
    }
    let entries = [];
    let files = [];
    try {
      const dirents = await fsp.readdir(current, { withFileTypes: true });
      entries = dirents
        .filter((d) => d.isDirectory() && !d.name.startsWith('.') && !d.name.startsWith('@'))
        .slice(0, 200)
        .map((d) => ({ name: d.name, path: path.join(current, d.name) }))
        .sort((a, b) => a.name.localeCompare(b.name));
      // Files for the read-only NAS directory viewer (openPath button).
      files = dirents
        .filter((d) => d.isFile() && !d.name.startsWith('.') && !d.name.startsWith('@'))
        .slice(0, 200)
        .map((d) => ({ name: d.name }));
      const statJobs = files.map(async (f) => {
        try {
          const st = await fsp.stat(path.join(current, f.name));
          return { ...f, size: st.size, mtimeMs: st.mtimeMs };
        } catch {
          return f;
        }
      });
      files = (await Promise.all(statJobs)).sort((a, b) => a.name.localeCompare(b.name));
    } catch {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('directory not found');
      return;
    }
    const parent = current === path.resolve(root) ? null : path.dirname(current);
    res.writeHead(200, { 'Content-Type': MIME['.json'], 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({
      ok: true, path: current, root: path.resolve(root), parent, fallback,
      roots: availableRoots, entries, files, scan: volumeScan,
    }));
    return;
  }
  // Create a folder on the NAS from inside the directory picker.  Strictly
  // confined to the same share roots as the listing endpoint.
  if (url.pathname === '/_wb/fs/read') {
    // WBFNOS-FSREAD: tail-read a text file (diagnostics; token-gated upstream).
    try {
      const rp = url.searchParams.get('path') || '';
      const tail = Number(url.searchParams.get('tail') || 65536) || 65536;
      if (!rp) { res.writeHead(400); res.end('missing path'); return; }
      const stat = await fsp.stat(rp);
      if (!stat.isFile()) { res.writeHead(400); res.end('not a file'); return; }
      const start = Math.max(0, stat.size - tail);
      const fh = await fsp.open(rp, 'r');
      const buf = Buffer.alloc(stat.size - start);
      if (buf.length) await fh.read(buf, 0, buf.length, start);
      await fh.close();
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end(buf.toString('utf8'));
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('fs/read error: ' + err.message);
    }
    return;
  }
  if (url.pathname === '/_wb/fs/mkdir' && req.method === 'POST') {
    let body = '';
    try { for await (const chunk of req) body += chunk; } catch {}
    let payload = {};
    try { payload = JSON.parse(body || '{}'); } catch {}
    const parent = typeof payload.path === 'string' ? path.resolve(payload.path) : '';
    const name = typeof payload.name === 'string' ? payload.name.trim() : '';
    const root = parent ? fsRootFor(parent) : null;
    const dest = parent && name ? path.join(parent, name) : '';
    if (!root || !dest || !name || name === '.' || name === '..'
        || path.basename(name) !== name || /[\\/:*?"<>|]/.test(name)
        || !dest.startsWith(path.resolve(root) + path.sep)) {
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('forbidden — outside WorkBuddy NAS workspace roots');
      return;
    }
    try {
      await fsp.mkdir(dest, { recursive: false });
      res.writeHead(200, { 'Content-Type': MIME['.json'], 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ ok: true, path: dest }));
    } catch (err) {
      res.writeHead(409, { 'Content-Type': MIME['.json'], 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ ok: false, error: err.message }));
    }
    return;
  }
  if (url.pathname === '/' || url.pathname === '/index.html') {
    try { await serveIndex(res, entryToken); } catch (err) { res.writeHead(500); res.end(String(err)); }
    return;
  }
  // 5.9.3 extensions, templates, doc-preview guests and builtin window apps
  // live beside the renderer in the runtime tree.  Expose them read-only.
  const RES_PREFIX = '/_wb/res/';
  const baseDir = url.pathname.startsWith(RES_PREFIX) ? APP_DIR : RENDERER_DIR;
  const rel = decodeURIComponent(
    url.pathname.startsWith(RES_PREFIX) ? url.pathname.slice(RES_PREFIX.length) : url.pathname,
  ).replace(/^\/+/, '');
  const base = path.resolve(baseDir);
  const file = path.resolve(base, rel);
  if (!file.startsWith(base + path.sep) && file !== base) {
    res.writeHead(403); res.end('forbidden'); return;
  }
  try {
    const stat = await fsp.stat(file);
    if (stat.isFile()) {
      res.writeHead(200, {
        'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream',
        'Content-Length': stat.size,
        'Cache-Control': 'no-store',
      });
      fs.createReadStream(file).pipe(res);
      return;
    }
  } catch {}
  // SPA fallback for extension-less routes.
  if (!path.extname(url.pathname) && !url.pathname.startsWith(RES_PREFIX)) {
    try { await serveIndex(res, entryToken); return; } catch {}
  }
  res.writeHead(404); res.end('not found');
}

function wsUpgradeHandler(req, socket, head) {
  let wsUrl = req.url || '/';
  const __rawWsPath = wsUrl.split('?')[0];
  // WBFNOS-GATEWAY-EXTURL: remember whether this WS arrived through the
  // unified gateway so TransportClient.send() can build extension-resource
  // URLs with the right scheme (https) and gateway prefix.  Without this the
  // extension UI remoteEntry is fetched over plain http at the domain root.
  req.__wbGwPrefix = (__rawWsPath === GATEWAY_PREFIX || __rawWsPath.startsWith(GATEWAY_PREFIX + '/')) ? GATEWAY_PREFIX : '';
  // WBFNOS-GATEWAY: WebSocket upgrade requests arrive with the gateway
  // prefix as well (`/app/workbuddy/<token>/_wb/ws?...` or, with the entry
  // cookie, `/app/workbuddy/_wb/ws?...`).  Strip it so the `/_wb/ws` route
  // and tokenOk() checks below behave exactly like direct IP access.
  if (wsUrl === GATEWAY_PREFIX || wsUrl.startsWith(GATEWAY_PREFIX + '/') || wsUrl.startsWith(GATEWAY_PREFIX + '?')) {
    wsUrl = wsUrl.slice(GATEWAY_PREFIX.length) || '/';
    req.url = wsUrl;
  }
  // WBFNOS-SLASHFIX: when the entry token placeholder was never substituted,
  // the shim built a WS URL like `/app/workbuddy//_wb/ws` (empty token segment).
  // After stripping the prefix that becomes `//_wb/ws`, which `new URL()`
  // mis-parses as a protocol-relative URL (host=_wb, pathname=/ws) -> every
  // upgrade 404s and the UI sticks on the skeleton.  Collapse leading slashes
  // BEFORE parsing so `//_wb/ws` is treated as `/_wb/ws`.  Harmless for all
  // normal single-slash paths.
  if (wsUrl.startsWith('//')) wsUrl = '/' + wsUrl.replace(/^\/+/, '');
  req.url = wsUrl || '/';
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  // WBFNOS-GATEWAY: the shim's WS URL now derives from the page directory
  // (`/<token>/_wb/ws` over direct IP, `/app/workbuddy/<token>/_wb/ws` over
  // the gateway), so the token segment must be consumed here exactly like
  // mainHandler does — otherwise pathname never equals `/_wb/ws` and every
  // entry-token WS upgrade 404s.
  if (TOKEN) {
    const parts = url.pathname.split('/');
    let seg = '';
    try { seg = decodeURIComponent(parts[1] || ''); } catch {}
    // WBFNOS-PLACEHOLDER-ENTRY: consume the frozen placeholder segment exactly
    // like the real token, so a placeholder-based entry URL still reaches
    // /_wb/ws (the HTTP entry 307 normally fixes it first; this is the safety
    // net for cached HTML whose WS_BASE still contains the placeholder).
    if (seg === TOKEN || seg === '__WORKBUDDY_TOKEN__') {
      url.pathname = url.pathname.slice(('/' + parts[1]).length) || '/';
    }
  }
  if (!tokenOk(req, url)) {
    log(`ws-upgrade ${req.method} ${__rawWsPath.slice(0, 90)} -> 401 (token rejected)`);
    socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
    socket.destroy();
    return;
  }
  if (url.pathname !== '/_wb/ws') {
    log(`ws-upgrade ${req.method} ${__rawWsPath.slice(0, 90)} -> 404 (path=${url.pathname.slice(0, 60)})`);
    socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
    socket.destroy();
    return;
  }
  log(`ws-upgrade ${req.method} ${__rawWsPath.slice(0, 90)} -> 101`);
  wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
}

// WBFNOS-GATEWAY: two independent server instances share the same request /
// upgrade handlers.  They MUST be separate instances: attaching a unix-socket
// listen() to the SAME server as the TCP listen() makes a socket-listen error
// crash BOTH listeners (verified: `err: EACCES` → TCP ECONNREFUSED, the TCP
// listening callback never fires).  With separate instances a socket failure
// is contained to the gateway path and direct-IP service keeps running.
const server = http.createServer(mainHandler);
server.on('upgrade', wsUpgradeHandler);

wss.on('connection', (ws, req) => {
  const url = new URL(req.url || '/', `http://localhost`);
  const hostMode = url.searchParams.get('mode') === 'host';
  const client = new TransportClient(ws);
  client.host = req.headers.host || ('127.0.0.1:' + PORT);
  client.origin = req.headers.origin || '';  // [fnos-fix] real page origin for ext URLs
  client.gwPrefix = req.__wbGwPrefix || '';
  if (hostMode) {
    bridge.hostClients.add(client);
  } else {
    bridge.clients.add(client);
    client.send({ sessionId: client.sessionId, kind: 'open' });
  }
  log(`ws connected mode=${hostMode ? 'host' : 'transport'} session=${client.sessionId}`);
  ws.on('message', (data) => {
    let msg;
    try { msg = JSON.parse(String(data)); } catch { return; }
    if (!msg || typeof msg !== 'object') return;
    if (msg.kind === 'close') { ws.close(); return; }
    if (msg.kind === 'message') {
      const frame = msg.json ?? msg.text;
      let env;
      try { env = typeof frame === 'string' ? JSON.parse(frame) : frame; } catch { return; }
      if (!env || env.type !== 'request') return;
      const localTransport = localChannelValue(env.channel);
      if (localTransport) {
        client.sendTransport({ id: env.id, type: 'response', channel: env.channel, result: localTransport.value });
        return;
      }
      if (isLocalNoopChannel(env.channel)) {
        client.sendTransport({ id: env.id, type: 'response', channel: env.channel, result: undefined });
        return;
      }
      // Extension local-RPC calls sent over the raw transport also need the
      // desktop-host caller identity; wrap them through wb:invoke.
      if (typeof env.channel === 'string' && env.channel.startsWith('wb:extensions:$')) {
        bridge.invoke('wb:invoke', [
          env.channel,
          { subject: { type: 'host', source: 'fnos-adapter' } },
          ...normalizeWorkspaceArgs(env.channel, env.args),
        ], client, env.id, 'daemon');
        return;
      }
      if (typeof env.channel === 'string' && env.channel.startsWith(TERMINAL_PREFIX)) {
        const name = env.channel.slice(TERMINAL_PREFIX.length);
        const payload = Array.isArray(env.args) ? env.args[0] : undefined;
        Promise.resolve(terminals.handle(name, payload, client))
          .then((result) => client.sendTransport({ id: env.id, type: 'response', channel: env.channel, result }))
          .catch((err) => client.sendTransport({
            id: env.id, type: 'error', channel: env.channel,
            error: { code: -32000, message: err.message },
          }));
        return;
      }
      if (env.channel === 'wb:internal:conversation-event-subscription') {
        const value = Array.isArray(env.args) ? env.args[0] : undefined;
        conversationSubs.update(client, value).then(() => {
          client.sendTransport({ id: env.id, type: 'response', channel: env.channel, result: undefined });
        }).catch((err) => {
          client.sendTransport({
            id: env.id,
            type: 'error',
            channel: env.channel,
            error: { code: -32602, message: err.message || 'invalid conversation event subscription' },
          });
        });
        return;
      }
      const normalized = normalizeWorkspaceArgs(env.channel, env.args);
      if (typeof env.channel === 'string' && env.channel.startsWith('workspace:')) {
        log('workspace request', env.channel, JSON.stringify(normalized).slice(0, 500));
      }
      bridge.invoke(env.channel, normalized, client, env.id, 'daemon');
      return;
    }
    if (msg.kind === 'hostInvoke') {
      const inner = msg.channel;
      // In the desktop build the Electron main process calls the daemon with
      // subject={type:'host'}.  The extension local-RPC router rejects calls
      // without it ("caller identity is missing"), which is why 数据导入 showed
      // 「设备列表加载失败 / 导入历史加载失败」.  Restore the same identity here.
      const ctx = {
        ...(rewriteWorkspacePaths(msg.context) || {}),
        subject: { type: 'host', source: 'fnos-adapter' },
      };
      const args = normalizeWorkspaceArgs(inner, msg.args);
      const localHost = localChannelValue(inner)
        || (inner === 'wb:invoke' && typeof args[0] === 'string' ? localChannelValue(args[0]) : null);
      if (localHost) {
        client.sendHostResult(msg.id, true, localHost.value);
        return;
      }
      if (isLocalNoopChannel(inner)) {
        client.sendHostResult(msg.id, true, undefined);
        return;
      }
      if (typeof inner === 'string' && inner.startsWith(TERMINAL_PREFIX)) {
        const name = inner.slice(TERMINAL_PREFIX.length);
        Promise.resolve(terminals.handle(name, args[0], client))
          .then((result) => client.sendHostResult(msg.id, true, result))
          .catch((err) => client.sendHostResult(msg.id, false,
            { code: 'TERMINAL_ERROR', message: err.message }));
        return;
      }
      if (typeof inner === 'string' && inner.startsWith('workspace:')) {
        const ctxJson = JSON.stringify(ctx);
        log('workspace hostInvoke', inner, 'ctx=', (ctxJson === undefined ? 'undefined' : ctxJson).slice(0, 300), 'args=', JSON.stringify(args).slice(0, 500));
      }
      if (inner === 'wb:internal:conversation-event-subscription') {
        conversationSubs.update(client, args[0]).then(() => {
          client.sendHostResult(msg.id, true, undefined);
        }).catch((err) => {
          client.sendHostResult(msg.id, false, { code: 'INVALID_ARGUMENT', message: err.message || 'invalid conversation event subscription' });
        });
        return;
      }
      // Mirror the desktop main process: namespaced SDK channels go through the
      // daemon's `wb:invoke` method channel, everything else is a direct RPC.
      if (typeof inner === 'string' && inner.startsWith('wb:')) {
        bridge.invoke('wb:invoke', [inner, ctx, ...args], client, msg.id, 'host');
      } else {
        bridge.invoke(inner, args, client, msg.id, 'host');
      }
      return;
    }
  });
  ws.on('close', () => {
    bridge.clients.delete(client);
    bridge.hostClients.delete(client);
    conversationSubs.remove(client).catch((err) => log('conversation subscription cleanup failed:', err.message));
    log('ws closed', client.sessionId);
  });
  ws.on('error', () => {});
});

server.listen(PORT, '0.0.0.0', () => {
  log(`WorkBuddy NAS adapter listening on http://0.0.0.0:${PORT}`);
  log(`app=${APP_DIR}`);
  log(`renderer=${RENDERER_DIR}`);
  log(`data=${DATA_DIR}`);
});

// WBFNOS-GATEWAY-SOCKET: the fnOS unified gateway (ui/config gatewaySocket)
// reaches the adapter through a unix socket at the app root, NOT through the
// TCP port.  Without it the app only works over direct-IP HTTP; over the
// HTTPS domain entry the desktop would iframe `http://...:28471` and every
// browser blocks that as mixed content → 「启动失败」.  Independent instance
// (see note above): a socket-listen failure must never take down TCP.
const gwServer = http.createServer(mainHandler);
gwServer.on('upgrade', wsUpgradeHandler);
gwServer.on('error', (err) => {
  log(`gateway socket listen error: ${err.code || ''} ${err.message}`);
});
try { fs.unlinkSync(GATEWAY_SOCK); } catch {}
gwServer.listen({ path: GATEWAY_SOCK }, () => {
  try { fs.chmodSync(GATEWAY_SOCK, 0o777); } catch {}
  log(`WorkBuddy NAS adapter gateway socket listening on ${GATEWAY_SOCK}`);
});
