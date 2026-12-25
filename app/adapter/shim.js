// dsh-skip-func-length: 浏览器端 shim 由 adapter/server.mjs 作为单个脚本注入 index.html，运行环境无模块加载器；拆成多文件需改注入协议，真机已验证，重构风险大于收益
/*
 * WorkBuddy NAS browser shim.
 *
 * The desktop renderer expects the Electron preload to expose
 * `window.workbuddyDesktop` plus a handful of `__wb*` globals, and it asks the
 * preload for a MessagePort connected to the daemon.  In the NAS build there is
 * no preload, so this script provides the same surface and bridges the
 * MessagePort traffic to the adapter server over WebSocket.
 */
(function () {
  'use strict';

  // LAN HTTP origins (e.g. http://<NAS-IP>:28471) are not secure contexts,
  // so browsers do not expose crypto.randomUUID there.  The renderer calls it
  // directly for loginSessionId and other IDs; without this the login click
  // throws before any request is sent.
  (function ensureRandomUUID() {
    try {
      var c = window.crypto || (window.crypto = {});
      if (typeof c.randomUUID === 'function') return;
      c.randomUUID = function () {
        var b = new Uint8Array(16);
        if (typeof c.getRandomValues === 'function') c.getRandomValues(b);
        else for (var i = 0; i < 16; i++) b[i] = Math.floor(Math.random() * 256);
        b[6] = (b[6] & 0x0f) | 0x40;
        b[8] = (b[8] & 0x3f) | 0x80;
        var h = Array.prototype.map.call(b, function (x) {
          return x.toString(16).padStart(2, '0');
        }).join('');
        return h.slice(0, 8) + '-' + h.slice(8, 12) + '-' + h.slice(12, 16) + '-' + h.slice(16, 20) + '-' + h.slice(20);
      };
    } catch (e) {}
  })();

  var APP_VERSION = '5.11.0';
  var HOST_INFO = window.__WB_HOST_INFO__ || { platform: 'linux', arch: 'x64', hostArch: 'x64', appVersion: APP_VERSION };
  var HOST_ARCH = HOST_INFO.arch || 'x64';
  // WBFNOS-GATEWAY-DIR: over the fnOS unified gateway (HTTPS domain entry)
  // the page lives at /app/workbuddy/<token>/ — two extra segments versus the
  // direct-IP layout /<token>/.  Every /_wb/* URL below is therefore derived
  // from the CURRENT page directory instead of hard-coded absolute paths:
  // the fnOS gateway nginx only forwards /app/workbuddy/*, so an absolute
  // /_wb/shim.js or /_wb/ws silently 404s there and the UI sticks on the
  // skeleton forever.  WB_DIR always ends with '/'.
  var WB_DIR = location.pathname.endsWith('/')
    ? location.pathname
    : location.pathname.replace(/[^/]*$/, '/');
  var __WB_ENTRY_TOKEN__ = "__WB_ENTRY_TOKEN__";
  // Adapter serves this file with __WB_ENTRY_TOKEN__ replaced by the real
  // wizard token, so the gateway layout (token in segment 3, not 1) works
  // without guessing.  The legacy pathToken fallback stays for older caches;
  // 'app' would only be picked up on a gateway URL (first segment) — reject.
  var pathToken = (location.pathname.split('/')[1] || '');
  var TOKEN = new URLSearchParams(location.search).get('token')
    || (typeof __WB_ENTRY_TOKEN__ === 'string' && __WB_ENTRY_TOKEN__ ? __WB_ENTRY_TOKEN__ : '')
    || (pathToken === 'app' ? '' : pathToken);
  var WS_BASE = (location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + WB_DIR + '_wb/ws';
  // WBFNOS-GATEWAY: the desktop opens the app iframe with a URL that may
  // carry fnOS gateway-signed query parameters; the gateway can require the
  // same signature on the WS upgrade, so forward the page query along.
  if (location.search && location.search.length > 1) {
    WS_BASE += (WS_BASE.indexOf('?') >= 0 ? '&' : '?') + location.search.slice(1);
  }
  if (TOKEN) WS_BASE += (WS_BASE.indexOf('?') >= 0 ? '&' : '?') + 'token=' + encodeURIComponent(TOKEN);

  function wsUrl(mode) {
    return WS_BASE + (WS_BASE.indexOf('?') >= 0 ? '&' : '?') + 'mode=' + mode;
  }

  function uid() {
    if (crypto && crypto.randomUUID) return crypto.randomUUID();
    return 'wb-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2);
  }

  function machineId() {
    var key = 'workbuddy.nas.machineId';
    try {
      var v = localStorage.getItem(key);
      if (!v) { v = uid(); localStorage.setItem(key, v); }
      return v;
    } catch (e) { return 'nas-machine'; }
  }

  // -------------------------------------------------------------------------
  // Event bus (preload's `host.events` / `__wbOn` / `ipcRenderer.on`)
  // -------------------------------------------------------------------------
  var hostEventHandlers = new Map();   // event -> Set(handler)
  var wbEventHandlers = new Map();     // channel -> Set(handler)
  var ipcEventHandlers = new Map();    // channel -> Set(handler)
  var wbEventBridgeCallbacks = new Set();

  function addHandler(map, key, handler) {
    if (!map.has(key)) map.set(key, new Set());
    map.get(key).add(handler);
    return function () { map.get(key) && map.get(key).delete(handler); };
  }
  function emit(map, key, payload) {
    var set = map.get(key);
    if (!set) return;
    for (var handler of Array.from(set)) {
      try { handler(payload); } catch (e) { console.error('[wb-shim] event handler failed', key, e); }
    }
  }

  function showAuthBanner(url) {
    window.__wbAuthUrl = url;
    try {
      // Best-effort: the event arrives after the click, so popup blockers may
      // reject this.  The banner stays available either way.
      window.open(url, '_blank', 'noopener,noreferrer');
    } catch (e) {}
    var id = 'wb-auth-banner';
    var old = document.getElementById(id);
    if (old) old.remove();
    var box = document.createElement('div');
    box.id = id;
    box.style.cssText = [
      'position:fixed', 'top:14px', 'left:50%', 'transform:translateX(-50%)',
      'z-index:2147483647', 'max-width:min(720px,92vw)', 'box-sizing:border-box',
      'padding:12px 16px', 'border-radius:10px', 'background:#0f6f5c', 'color:#fff',
      'font:14px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif',
      'box-shadow:0 8px 28px rgba(0,0,0,.28)', 'display:flex', 'gap:12px',
      'align-items:center', 'flex-wrap:wrap'
    ].join(';');
    var text = document.createElement('span');
    text.textContent = 'WorkBuddy 需要登录。若浏览器没有自动打开，请点击右侧按钮完成登录。';
    var link = document.createElement('a');
    link.href = url;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    link.textContent = '打开登录页';
    link.style.cssText = 'color:#fff;font-weight:600;text-decoration:underline;white-space:nowrap';
    var close = document.createElement('button');
    close.type = 'button';
    close.textContent = '关闭';
    close.style.cssText = 'margin-left:auto;background:rgba(255,255,255,.16);border:0;color:#fff;padding:4px 10px;border-radius:6px;cursor:pointer';
    close.onclick = function () { box.remove(); };
    box.appendChild(text);
    box.appendChild(link);
    box.appendChild(close);
    document.body.appendChild(box);
  }

  function emitDaemonEvent(channel, result) {
    if (channel === 'authUrlChanged' && result && result.authUrl) showAuthBanner(result.authUrl);
    if (channel === 'wb:event') {
      var event = result && result.event;
      var payload = result && result.payload;
      if (event === 'authUrlChanged' && payload && payload.authUrl) showAuthBanner(payload.authUrl);
      if (typeof event === 'string') {
        for (var cb of Array.from(wbEventBridgeCallbacks)) {
          try { cb(event, payload); } catch (e) { console.error('[wb-shim] event bridge failed', e); }
        }
        emit(wbEventHandlers, event, payload);
        emit(hostEventHandlers, event, payload);
        emit(hostEventHandlers, 'workbuddy:event:' + event, payload);
        emit(ipcEventHandlers, event, payload);
      }
      return;
    }
    emit(wbEventHandlers, channel, result);
    emit(hostEventHandlers, channel, result);
    emit(ipcEventHandlers, channel, result);
  }

  // -------------------------------------------------------------------------
  // Host invoke (preload's `ipcRenderer.invoke('wb:invoke', ...)`)
  // -------------------------------------------------------------------------
  var hostWs = null;
  var hostReady = false;
  var hostSeq = 0;
  var hostPending = new Map();
  var hostQueue = [];

  function ensureHostWs() {
    if (hostWs && (hostWs.readyState === 0 || hostWs.readyState === 1)) return;
    hostReady = false;
    hostWs = new WebSocket(wsUrl('host'));
    hostWs.onopen = function () {
      hostReady = true;
      var q = hostQueue.splice(0);
      for (var item of q) {
        try { hostWs.send(JSON.stringify(item)); } catch (e) { itemReject(item, e); }
      }
    };
    hostWs.onmessage = function (ev) {
      var msg;
      try { msg = JSON.parse(ev.data); } catch (e) { return; }
      if (!msg || typeof msg !== 'object') return;
      if (msg.kind === 'hostResult') {
        var pending = hostPending.get(msg.id);
        if (!pending) return;
        hostPending.delete(msg.id);
        if (msg.ok) pending.resolve(msg.result);
        else pending.reject(new Error(msg.error && msg.error.message ? msg.error.message : 'host invoke failed'));
        return;
      }
      if (msg.kind === 'hostEvent' && msg.envelope) {
        emitDaemonEvent(msg.envelope.channel, msg.envelope.result);
      }
    };
    hostWs.onclose = function () {
      hostReady = false;
      for (var [id, p] of hostPending) {
        p.reject(new Error('host bridge closed'));
        hostPending.delete(id);
      }
    };
    hostWs.onerror = function () { /* onclose handles cleanup */ };
  }

  function itemReject(item, err) {
    var p = hostPending.get(item.id);
    if (p) { hostPending.delete(item.id); p.reject(err); }
  }

  function hostInvoke(channel, context) {
    var args = Array.prototype.slice.call(arguments, 2);
    ensureHostWs();
    var id = 'host-' + (++hostSeq) + '-' + uid();
    return new Promise(function (resolve, reject) {
      hostPending.set(id, { resolve: resolve, reject: reject });
      var msg = { kind: 'hostInvoke', id: id, channel: channel, context: context, args: args };
      var text = JSON.stringify(msg);
      if (hostReady && hostWs && hostWs.readyState === 1) {
        try { hostWs.send(text); } catch (e) { hostPending.delete(id); reject(e); }
      } else {
        hostQueue.push(msg);
      }
    });
  }

  // -------------------------------------------------------------------------
  // Daemon transport (MessagePort <-> WebSocket)
  // -------------------------------------------------------------------------
  // 5.9.3 routes the preload's dialog helpers over the daemon JSON-RPC
  // transport (DesktopDaemonTransport), NOT over ipcRenderer.invoke.  The
  // stdio daemon has no Electron main process behind it and answers
  // `RpcError: No handler for "dialog:pickFolder"`, which the settings page
  // surfaces as 「无法打开目录选择器，请稍后重试」.  Intercept those requests
  // here and serve them with the NAS-side directory browser instead.
  var NAS_DIALOG_CHANNELS = {
    'dialog:pickFolder': 'directory',
    'window:selectDirectory': 'directory',
    'dialog:pickFile': 'file',
    'window:selectFile': 'file',
    'window:saveFile': 'save',
    'dialog:open': 'auto',
  };

  function nasDialogResult(kind, args) {
    var opts = (args && args[0]) || {};
    if (kind === 'auto') {
      var props = (opts && opts.properties) || [];
      kind = props.indexOf('openDirectory') >= 0 ? 'directory' : 'file';
    }
    if (kind === 'directory') return openDirectoryPicker(opts).then(pickDialogResult);
    if (kind === 'save') return Promise.resolve({ canceled: true, filePath: '', filePaths: [] });
    return Promise.resolve({ canceled: true, filePaths: [], files: [] });
  }

  function connectDaemonPort(port) {
    var ws = new WebSocket(wsUrl('transport'));
    var sessionId = null;
    var opened = false;
    var closed = false;

    function close(reason) {
      if (closed) return;
      closed = true;
      try { ws.close(); } catch (e) {}
      try { port.postMessage({ sessionId: sessionId || '', kind: 'close', code: 1000, reason: reason || 'transport closed' }); } catch (e) {}
      try { port.close(); } catch (e) {}
    }

    ws.onmessage = function (ev) {
      var msg;
      try { msg = JSON.parse(ev.data); } catch (e) { return; }
      if (!msg || typeof msg !== 'object') return;
      if (msg.kind === 'open') {
        sessionId = msg.sessionId;
        opened = true;
        try { port.postMessage({ sessionId: sessionId, kind: 'open' }); } catch (e) { close('port closed'); }
        return;
      }
      if (!opened) return;
      if (msg.kind === 'message' || msg.kind === 'close' || msg.kind === 'error') {
        try { port.postMessage(msg); } catch (e) { close('port closed'); }
      }
    };
    ws.onclose = function () {
      if (opened) close('daemon bridge closed');
    };
    ws.onerror = function () {
      if (!opened) close('daemon bridge unavailable');
    };
    port.onmessage = function (event) {
      if (closed) return;
      var data = event.data;
      if (!data || typeof data !== 'object') return;
      if (data.kind === 'close') { close('client closed'); return; }
      if (data.kind === 'message') {
        var raw = data.json !== undefined ? data.json : data.text;
        var env = null;
        try { env = typeof raw === 'string' ? JSON.parse(raw) : raw; } catch (e) {}
        var dialogKind = env && env.type === 'request' ? NAS_DIALOG_CHANNELS[env.channel] : null;
        if (dialogKind) {
          // Answer locally: the NAS directory picker lives in this browser tab,
          // while the daemon itself can never open a native dialog.
          Promise.resolve(nasDialogResult(dialogKind, Array.isArray(env.args) ? env.args : []))
            .then(function (result) {
              try {
                port.postMessage({ sessionId: sessionId || '', kind: 'message',
                  json: { id: env.id, type: 'response', channel: env.channel, result: result } });
              } catch (e) {}
            })
            .catch(function (err) {
              try {
                port.postMessage({ sessionId: sessionId || '', kind: 'message',
                  json: { id: env.id, type: 'error', channel: env.channel,
                    error: { code: -32000, message: String(err && err.message || err) } } });
              } catch (e) {}
            });
          return;
        }
        var payload = { kind: 'message' };
        if (data.json !== undefined) payload.json = data.json;
        else if (data.text !== undefined) payload.text = data.text;
        else if (data.binaryBase64 !== undefined) payload.binaryBase64 = data.binaryBase64;
        try {
          if (ws.readyState === 1) ws.send(JSON.stringify(payload));
        } catch (e) { close('send failed'); }
      }
    };
    port.start && port.start();
  }

  window.addEventListener('message', function (event) {
    if (event.source !== window) return;
    var data = event.data;
    if (!data || typeof data !== 'object' || data.type !== 'workbuddy:open-local-daemon-transport-port') return;
    var port = event.ports && event.ports[0];
    if (port) connectDaemonPort(port);
  });

  // -------------------------------------------------------------------------
  // Clipboard / dialog helpers
  // -------------------------------------------------------------------------
  var nativeClipboardReadText = navigator.clipboard && navigator.clipboard.readText ? navigator.clipboard.readText.bind(navigator.clipboard) : null;
  var nativeClipboardWriteText = navigator.clipboard && navigator.clipboard.writeText ? navigator.clipboard.writeText.bind(navigator.clipboard) : null;

  var debug = window.__wbDebug = { openUrls: [], errors: [], clipboard: [] };
  window.addEventListener('error', function (e) {
    debug.errors.push(String(e.message || e.error || 'error'));
  });
  window.addEventListener('unhandledrejection', function (e) {
    debug.errors.push('unhandledrejection: ' + String(e.reason && (e.reason.stack || e.reason.message) || e.reason));
  });

  function clipboardReadText() {
    if (nativeClipboardReadText) return nativeClipboardReadText().catch(function () { return ''; });
    return Promise.resolve('');
  }
  function clipboardWriteText(text) {
    debug.clipboard.push(String(text == null ? '' : text));
    if (nativeClipboardWriteText) {
      return nativeClipboardWriteText(String(text == null ? '' : text)).catch(function () {});
    }
    try {
      var ta = document.createElement('textarea');
      ta.value = String(text == null ? '' : text);
      ta.style.position = 'fixed'; ta.style.left = '-9999px';
      document.body.appendChild(ta); ta.select(); document.execCommand('copy'); ta.remove();
    } catch (e) {}
    return Promise.resolve();
  }
  var nativeWindowOpen = window.open.bind(window);
  window.open = function (url, target, features) {
    debug.openUrls.push(String(url));
    try { return nativeWindowOpen(url, target, features); } catch (e) { debug.errors.push('window.open: ' + e.message); return null; }
  };

  function downloadDataUrl(dataUrl, name) {
    try {
      var a = document.createElement('a');
      a.href = dataUrl;
      a.download = name || 'download';
      document.body.appendChild(a); a.click(); a.remove();
      return true;
    } catch (e) { return false; }
  }

  var currentWindow = {
    minimize: function () { return Promise.resolve(); },
    maximize: function () { return Promise.resolve(); },
    close: function () { window.close(); return Promise.resolve(); },
    isMaximized: function () { return Promise.resolve(false); },
    isFullscreen: function () { return Promise.resolve(!!document.fullscreenElement); },
    isDevToolsOpened: function () { return Promise.resolve(false); },
    setFullscreen: function (flag) {
      try {
        if (flag && document.documentElement.requestFullscreen) return document.documentElement.requestFullscreen().then(function () {});
        if (!flag && document.exitFullscreen) return document.exitFullscreen().catch(function () {});
      } catch (e) {}
      return Promise.resolve();
    },
    saveFileAs: function () { return Promise.resolve(false); },
    printContent: function () { try { window.print(); } catch (e) {} return Promise.resolve(); },
    toggleFullscreen: function () {
      return currentWindow.setFullscreen(!document.fullscreenElement).then(function () { return !!document.fullscreenElement; });
    },
    openStartupAnalysis: function () { return Promise.resolve(); },
    startDrag: function () { return Promise.resolve(); },
    stopDrag: function () { return Promise.resolve(); },
    onMaximizeChange: function (handler) { return function () {}; },
    onFocusChange: function (handler) {
      var on = function () { handler(true); };
      var off = function () { handler(false); };
      window.addEventListener('focus', on); window.addEventListener('blur', off);
      return function () { window.removeEventListener('focus', on); window.removeEventListener('blur', off); };
    },
    onFullscreenChange: function (handler) {
      var fn = function () { handler(!!document.fullscreenElement); };
      document.addEventListener('fullscreenchange', fn);
      return function () { document.removeEventListener('fullscreenchange', fn); };
    },
    onDevToolsOpenedChange: function (handler) { return function () {}; }
  };

  // 5.9.3 ModelsSettingsPanel reads plan.engine.ready / plan.models.length
  // unconditionally.  Returning {} crashes the whole settings dialog with
  // "Cannot read properties of undefined (reading 'ready')" and React's
  // ErrorBoundary then hides every other settings page.  NAS has no desktop
  // llama engine, so report the hardware gate as ineligible (the panel hides
  // itself) while still returning the complete plan shape.
  var LOCAL_MODEL_PLAN = {
    hardwareEligible: false,
    engine: {
      ready: false, needsUpdate: false, keepAlive: false,
      deployStatus: null, launchArgsPreview: [], variant: 'cpu', arch: HOST_ARCH,
    },
    models: [],
  };

  // Browser-side directory picker for fnOS.  Electron's native dialog cannot
  // exist in a browser tab, and <input webkitdirectory> only exposes file
  // names (never an absolute NAS path), which is why "更改工作空间路径" used
  // to fail with 「无法打开目录选择器，请稍后重试」.  This modal browses the
  // adapter's sandboxed /_wb/fs/list endpoint and resolves a real NAS path.
  function wbEntryToken() {
    try {
      var seg = decodeURIComponent(location.pathname.split('/')[1] || '');
      if (seg && seg !== '_wb' && seg !== 'index.html' && seg.indexOf('.') < 0) return seg;
    } catch (e) {}
    return '';
  }

  function openDirectoryPicker(options) {
    var opts = options || {};
    var initial = typeof opts === 'string' ? opts : (opts.defaultPath || opts.path || '');
    return new Promise(function (resolve) {
      var current = '', parentPath = '', token = wbEntryToken();
      var overlay = document.createElement('div');
      overlay.setAttribute('data-wb-directory-picker', '1');
      overlay.style.cssText = 'position:fixed;left:0;top:0;right:0;bottom:0;z-index:2147483647;'
        + 'background:rgba(0,0,0,.62);display:flex;align-items:center;justify-content:center;';
      var box = document.createElement('div');
      box.style.cssText = 'width:680px;max-width:94vw;height:520px;max-height:88vh;background:#202124;'
        + 'color:#e9eaec;border:1px solid #3c3d42;border-radius:12px;box-shadow:0 24px 70px rgba(0,0,0,.65);'
        + 'display:flex;flex-direction:column;overflow:hidden;font:13px/1.5 system-ui,-apple-system,"Microsoft YaHei",sans-serif;';
      var head = document.createElement('div');
      head.style.cssText = 'padding:16px 20px 4px;font-size:15px;font-weight:600;';
      head.textContent = '选择 NAS 目录';
      var hint = document.createElement('div');
      hint.style.cssText = 'padding:0 20px 10px;color:#8f9299;font-size:12px;';
      hint.textContent = '正在浏览部署 WorkBuddy 的 NAS 共享目录；选中的是 NAS 服务器上的绝对路径。';
      var rootBar = document.createElement('div');
      rootBar.style.cssText = 'display:flex;align-items:center;gap:8px;margin:0 20px 10px;font-size:12px;color:#b9bbc0;';
      var rootSelect = document.createElement('select');
      rootSelect.style.cssText = 'flex:1;min-width:0;padding:5px 8px;border-radius:6px;border:1px solid #4a4b51;'
        + 'background:#2b2c30;color:#e9eaec;font:12px ui-monospace,Consolas,monospace;';
      var rootLabel = document.createElement('span');
      rootLabel.textContent = 'NAS 共享根目录';
      rootBar.appendChild(rootLabel); rootBar.appendChild(rootSelect);
      // Manual absolute-path entry is created below, after mkButton/btnCss:
      // volume discovery can miss a share (fresh mount, restricted traversal,
      // a name the user remembers differently), and forcing users to hunt
      // through a tree is worse than letting them type "/vol3/1000/AI"
      // directly.  The adapter still sandbox-validates every request.
      var manualRow = null, manualInput = null, gotoBtn = null, useBtn = null;
      var pathBar = document.createElement('div');
      pathBar.style.cssText = 'margin:0 20px 10px;padding:8px 10px;background:#2b2c30;border-radius:6px;'
        + 'color:#b9bbc0;word-break:break-all;font-family:ui-monospace,Consolas,monospace;font-size:12px;';
      var list = document.createElement('div');
      list.style.cssText = 'flex:1;overflow:auto;margin:0 20px;border:1px solid #35363b;border-radius:8px;background:#1a1b1e;';
      var status = document.createElement('div');
      status.style.cssText = 'padding:6px 20px;color:#8f9299;font-size:12px;height:26px;';
      var createRow = document.createElement('div');
      createRow.style.cssText = 'display:none;align-items:center;gap:8px;margin:0 20px 8px;';
      var nameInput = document.createElement('input');
      nameInput.type = 'text';
      nameInput.placeholder = '新文件夹名称（将在当前 NAS 目录下创建）';
      nameInput.style.cssText = 'flex:1;padding:6px 9px;border-radius:6px;border:1px solid #4a4b51;'
        + 'background:#2b2c30;color:#e9eaec;font-size:12px;';
      var row = document.createElement('div');
      row.style.cssText = 'display:flex;justify-content:flex-end;gap:8px;padding:10px 20px 16px;';
      var btnCss = 'padding:7px 16px;border-radius:6px;border:1px solid #4a4b51;background:#303136;'
        + 'color:#e9eaec;cursor:pointer;font-size:13px;';
      function mkButton(text, primary) {
        var b = document.createElement('button');
        b.type = 'button';
        b.textContent = text;
        b.style.cssText = btnCss + (primary ? 'background:#3b82f6;border-color:#3b82f6;color:#fff;' : '');
        return b;
      }
      var upBtn = mkButton('返回上级'), newBtn = mkButton('新建文件夹');
      var createBtn = mkButton('创建'), cancelBtn = mkButton('取消'), okBtn = mkButton('选择当前目录', true);
      // Manual absolute-path row (see comment above for why it exists).
      manualRow = document.createElement('div');
      manualRow.style.cssText = 'display:flex;align-items:center;gap:8px;margin:0 20px 10px;';
      manualInput = document.createElement('input');
      manualInput.type = 'text';
      manualInput.placeholder = '手动输入 NAS 绝对路径，如 /vol3/1000/AI';
      manualInput.style.cssText = 'flex:1;min-width:0;padding:6px 9px;border-radius:6px;border:1px solid #4a4b51;'
        + 'background:#2b2c30;color:#e9eaec;font:12px ui-monospace,Consolas,monospace;';
      gotoBtn = mkButton('转到');
      useBtn = mkButton('使用此路径');
      manualRow.appendChild(manualInput); manualRow.appendChild(gotoBtn); manualRow.appendChild(useBtn);
      createRow.appendChild(nameInput); createRow.appendChild(createBtn);
      row.appendChild(upBtn); row.appendChild(newBtn); row.appendChild(cancelBtn); row.appendChild(okBtn);
      box.appendChild(head); box.appendChild(hint); box.appendChild(rootBar); box.appendChild(manualRow);
      box.appendChild(pathBar);
      box.appendChild(list); box.appendChild(status); box.appendChild(createRow); box.appendChild(row);
      overlay.appendChild(box);
      (document.body || document.documentElement).appendChild(overlay);

      function finish(value) {
        if (overlay.parentNode) overlay.parentNode.removeChild(overlay);
        resolve(value);
      }
      function listUrl(p) {
        return WB_DIR + '_wb/fs/list?path=' + encodeURIComponent(p || '')
          + (token ? '&token=' + encodeURIComponent(token) : '');
      }
      function mkdirUrl() {
        return WB_DIR + '_wb/fs/mkdir' + (token ? '?token=' + encodeURIComponent(token) : '');
      }
      function load(p) {
        status.textContent = '正在读取 NAS 目录…';
        fetch(listUrl(p), { credentials: 'same-origin' })
          .then(function (r) { if (!r.ok) throw new Error('HTTP ' + r.status); return r.json(); })
          .then(function (d) {
            current = d.path || '';
            parentPath = d.parent || '';
            pathBar.textContent = current;
            rootSelect.innerHTML = '';
            (d.roots || []).forEach(function (r) {
              var o = document.createElement('option');
              o.value = r; o.textContent = r;
              if (d.root && r === d.root) o.selected = true;
              rootSelect.appendChild(o);
            });
            if (!(d.roots || []).length) {
              var only = document.createElement('option');
              only.value = d.root || ''; only.textContent = d.root || '';
              rootSelect.appendChild(only);
            }
            list.innerHTML = '';
            var items = d.entries || [];
            items.forEach(function (e) {
              var item = document.createElement('div');
              item.textContent = '[目录] ' + e.name;
              item.style.cssText = 'padding:9px 12px;cursor:pointer;border-bottom:1px solid #26272b;';
              item.onmouseenter = function () { item.style.background = '#2c2d32'; };
              item.onmouseleave = function () { item.style.background = ''; };
              item.onclick = function () { load(e.path); };
              list.appendChild(item);
            });
            if (!items.length) {
              var empty = document.createElement('div');
              empty.textContent = '此目录下没有可选的子目录';
              empty.style.cssText = 'padding:16px;color:#8f9299;';
              list.appendChild(empty);
            }
            status.textContent = (d.fallback ? '默认路径不在 NAS 共享根目录内，已回到 NAS 目录 · ' : '')
              + '共 ' + items.length + ' 个目录 · 点击目录进入，或点「选择当前目录」确认';
            upBtn.disabled = !parentPath;
            upBtn.style.opacity = parentPath ? '1' : '.45';
          })
          .catch(function (err) { status.textContent = 'NAS 目录读取失败: ' + (err && err.message || err); });
      }
      function createFolder() {
        var name = (nameInput.value || '').trim();
        if (!name || !current) { status.textContent = '请输入要新建的文件夹名称'; return; }
        status.textContent = '正在 NAS 上创建目录…';
        fetch(mkdirUrl(), {
          method: 'POST', credentials: 'same-origin',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ path: current, name: name }),
        })
          .then(function (r) { return r.json().then(function (d) { return { status: r.status, data: d }; }); })
          .then(function (x) {
            if (!x.data.ok) { status.textContent = '新建失败: ' + (x.data.error || x.status); return; }
            nameInput.value = '';
            createRow.style.display = 'none';
            load(x.data.path);
          })
          .catch(function (err) { status.textContent = '新建失败: ' + (err && err.message || err); });
      }
      upBtn.onclick = function () { if (parentPath) load(parentPath); };
      function normalizeTypedPath() {
        var p = (manualInput.value || '').trim().replace(/\\/g, '/');
        if (!p) return '';
        if (!/^\/[^/]/.test(p)) {
          if (p === '/') return '/';
          if (p.charAt(0) !== '/') p = '/' + p.replace(/^\/+/, '');
        }
        return p.replace(/\/{2,}/g, '/').replace(/\/$/, '') || '/';
      }
      function fetchManual(cb) {
        var p = normalizeTypedPath();
        if (!p) { status.textContent = '请输入 NAS 绝对路径（以 / 开头）'; return; }
        status.textContent = '正在校验路径 ' + p + ' …';
        fetch(listUrl(p), { credentials: 'same-origin' })
          .then(function (r) {
            return r.json().then(function (d) { return { status: r.status, data: d }; });
          })
          .then(function (x) {
            if (x.status !== 200 || !x.data || x.data.ok !== true) {
              status.textContent = '路径不可用: ' + p + '（不存在、不可读，或在允许的共享根目录之外）';
              return;
            }
            if (x.data.fallback) {
              status.textContent = '路径不在允许的 NAS 共享根目录内: ' + p;
              return;
            }
            cb(x.data);
          })
          .catch(function (err) { status.textContent = '路径校验失败: ' + (err && err.message || err); });
      }
      gotoBtn.onclick = function () {
        fetchManual(function (d) { manualInput.value = d.path || ''; load(d.path); });
      };
      useBtn.onclick = function () {
        fetchManual(function (d) { finish(d.path || null); });
      };
      manualInput.onkeydown = function (e) {
        if (e.key === 'Enter') { e.preventDefault(); gotoBtn.onclick(); }
      };
      newBtn.onclick = function () {
        createRow.style.display = createRow.style.display === 'flex' ? 'none' : 'flex';
        if (createRow.style.display === 'flex') nameInput.focus();
      };
      createBtn.onclick = createFolder;
      nameInput.onkeydown = function (e) { if (e.key === 'Enter') createFolder(); };
      rootSelect.onchange = function () { load(rootSelect.value); };
      cancelBtn.onclick = function () { finish(null); };
      okBtn.onclick = function () { finish(current || null); };
      overlay.onclick = function (e) { if (e.target === overlay) finish(null); };
      load(initial);
    });
  }

  function pickDialogResult(path) {
    return {
      canceled: !path,
      filePaths: path ? [path] : [],
      folderPaths: path ? [path] : [],
      path: path || '',
      files: [],
      success: !!path,
    };
  }

  // Read-only NAS directory viewer.  Electron's shell.openPath / showItemInFolder
  // have no desktop to act on under fnOS, so the 「打开目录」 buttons (系统缓存目录
  // etc.) used to do nothing at all.  This modal browses the same sandboxed
  // /_wb/fs/list endpoint — directories are enterable, files are listed with
  // size/mtime (read-only; there is nothing to download into a browser tab).
  function openNasDirViewer(startPath) {
    var token = wbEntryToken();
    var overlay = document.createElement('div');
    overlay.setAttribute('data-wb-dir-viewer', '1');
    overlay.style.cssText = 'position:fixed;left:0;top:0;right:0;bottom:0;z-index:2147483647;'
      + 'background:rgba(0,0,0,.62);display:flex;align-items:center;justify-content:center;';
    var box = document.createElement('div');
    box.style.cssText = 'width:680px;max-width:94vw;height:520px;max-height:88vh;background:#202124;'
      + 'color:#e9eaec;border:1px solid #3c3d42;border-radius:12px;box-shadow:0 24px 70px rgba(0,0,0,.65);'
      + 'display:flex;flex-direction:column;overflow:hidden;font:13px/1.5 system-ui,-apple-system,"Microsoft YaHei",sans-serif;';
    var head = document.createElement('div');
    head.style.cssText = 'padding:14px 20px 2px;font-size:15px;font-weight:600;';
    head.textContent = 'NAS 目录查看器（只读）';
    var pathBar = document.createElement('div');
    pathBar.style.cssText = 'margin:6px 20px 10px;padding:8px 10px;background:#2b2c30;border-radius:6px;'
      + 'color:#b9bbc0;word-break:break-all;font-family:ui-monospace,Consolas,monospace;font-size:12px;';
    var list = document.createElement('div');
    list.style.cssText = 'flex:1;overflow:auto;margin:0 20px;border:1px solid #35363b;border-radius:8px;background:#1a1b1e;';
    var status = document.createElement('div');
    status.style.cssText = 'padding:6px 20px;color:#8f9299;font-size:12px;min-height:24px;';
    var row = document.createElement('div');
    row.style.cssText = 'display:flex;justify-content:flex-end;gap:8px;padding:10px 20px 14px;';
    var btnCss = 'padding:7px 16px;border-radius:6px;border:1px solid #4a4b51;background:#303136;'
      + 'color:#e9eaec;cursor:pointer;font-size:13px;';
    function mkButton(text, primary) {
      var b = document.createElement('button');
      b.type = 'button'; b.textContent = text;
      b.style.cssText = btnCss + (primary ? 'background:#3b82f6;border-color:#3b82f6;color:#fff;' : '');
      return b;
    }
    var upBtn = mkButton('返回上级'), closeBtn = mkButton('关闭', true);
    row.appendChild(upBtn); row.appendChild(closeBtn);
    box.appendChild(head); box.appendChild(pathBar); box.appendChild(list);
    box.appendChild(status); box.appendChild(row);
    overlay.appendChild(box);
    (document.body || document.documentElement).appendChild(overlay);

    var current = '', parentPath = '';
    function close() { if (overlay.parentNode) overlay.parentNode.removeChild(overlay); }
    function fmtSize(n) {
      if (n === undefined || n === null) return '';
      if (n < 1024) return n + ' B';
      if (n < 1048576) return (n / 1024).toFixed(1) + ' KB';
      if (n < 1073741824) return (n / 1048576).toFixed(1) + ' MB';
      return (n / 1073741824).toFixed(2) + ' GB';
    }
    function fmtTime(ms) {
      if (!ms) return '';
      try { return new Date(ms).toLocaleString(); } catch (e) { return ''; }
    }
    function load(p) {
      status.textContent = '正在读取 NAS 目录…';
      fetch('/_wb/fs/list?path=' + encodeURIComponent(p || '')
        + (token ? '&token=' + encodeURIComponent(token) : ''), { credentials: 'same-origin' }) // dsh-skip-sensitive
        .then(function (r) { if (!r.ok) throw new Error('HTTP ' + r.status); return r.json(); })
        .then(function (d) {
          current = d.path || '';
          parentPath = d.parent || '';
          pathBar.textContent = current;
          list.innerHTML = '';
          (d.entries || []).forEach(function (e) {
            var item = document.createElement('div');
            item.textContent = '[目录] ' + e.name;
            item.style.cssText = 'padding:8px 12px;cursor:pointer;border-bottom:1px solid #26272b;';
            item.onmouseenter = function () { item.style.background = '#2c2d32'; };
            item.onmouseleave = function () { item.style.background = ''; };
            item.onclick = function () { load(e.path); };
            list.appendChild(item);
          });
          (d.files || []).forEach(function (f) {
            var item = document.createElement('div');
            item.textContent = '[文件] ' + f.name
              + (f.size !== undefined ? ' · ' + fmtSize(f.size) : '')
              + (f.mtimeMs ? ' · ' + fmtTime(f.mtimeMs) : '');
            item.style.cssText = 'padding:8px 12px;color:#9aa0a6;border-bottom:1px solid #26272b;';
            list.appendChild(item);
          });
          if (!(d.entries || []).length && !(d.files || []).length) {
            var empty = document.createElement('div');
            empty.textContent = '此目录为空';
            empty.style.cssText = 'padding:16px;color:#8f9299;';
            list.appendChild(empty);
          }
          status.textContent = '共 ' + (d.entries || []).length + ' 个目录 / '
            + (d.files || []).length + ' 个文件 · 只读视图（NAS 上无桌面可打开）';
          upBtn.disabled = !parentPath;
          upBtn.style.opacity = parentPath ? '1' : '.45';
        })
        .catch(function (err) { status.textContent = '目录读取失败: ' + (err && err.message || err); });
    }
    upBtn.onclick = function () { if (parentPath) load(parentPath); };
    closeBtn.onclick = close;
    overlay.onclick = function (e) { if (e.target === overlay) close(); };
    load(startPath);
    return Promise.resolve(true);
  }

  function parentDirOf(p) {
    if (typeof p !== 'string' || !p) return '';
    var norm = p.replace(/\\/g, '/').replace(/\/+$/, '') || '/';
    var i = norm.lastIndexOf('/');
    if (i <= 0) return i === 0 ? '/' : '';
    return norm.slice(0, i);
  }

  function ipcInvoke(channel) { // dsh-skip-complexity
    var args = Array.prototype.slice.call(arguments, 1);
    switch (channel) {
      case '__bootstrap': return Promise.resolve({});
      case 'app:getOpenUrlRendererGeneration': return Promise.resolve(0);
      case 'app:consumePendingOpenUrls': return Promise.resolve([]);
      case 'app:consumePendingWechatChatHistoryChips': return Promise.resolve([]);
      case 'app:ackWechatChatHistoryChip': return Promise.resolve(true);
      case 'workbuddy:machineId': return Promise.resolve(machineId());
      case 'workbuddy:network:isOnline': return Promise.resolve(navigator.onLine);
      case 'workbuddy:window:isMaximized': return Promise.resolve(false);
      case 'workbuddy:window:isFullscreen': return Promise.resolve(!!document.fullscreenElement);
      case 'workbuddy:window:isDevToolsOpened': return Promise.resolve(false);
      case 'workbuddy:window:toggleFullscreen': return currentWindow.toggleFullscreen();
      case 'workbuddy:clipboard:readText': return clipboardReadText();
      case 'workbuddy:clipboard:writeText': return clipboardWriteText(args[0]);
      case 'workbuddy:clipboard:readImage': return Promise.resolve(null);
      case 'workbuddy:clipboard:writeImage': return Promise.resolve(true);
      case 'workbuddy:clipboard:write': return clipboardWriteText(args[0] && args[0].text);
      case 'workbuddy:notification:isSupported': return Promise.resolve(typeof Notification !== 'undefined');
      case 'workbuddy:notification:requestRegistration': return Promise.resolve(true);
      case 'workbuddy:notification:send': {
        try {
          var n = args[0] || {};
          if (typeof Notification !== 'undefined') new Notification(n.title || 'WorkBuddy', { body: n.body || '' });
        } catch (e) {}
        return Promise.resolve(true);
      }
      case 'workbuddy:local-model:list': return Promise.resolve([]);
      case 'workbuddy:local-model:llama-status': return Promise.resolve({ ready: false, cpu: '', memoryGB: 0, variant: 'cpu', arch: 'x64' });
      // 5.9.3 ModelsSettingsPanel reads plan.engine.ready / plan.models.length
      // unconditionally.  Returning {} crashes the whole settings dialog with
      // "Cannot read properties of undefined (reading 'ready')" and React's
      // ErrorBoundary then hides every other settings page.  NAS has no desktop
      // llama engine, so report the hardware gate as ineligible (the panel then
      // hides itself) while keeping the full plan shape.
      case 'workbuddy:local-model:deployment-plan': return Promise.resolve(LOCAL_MODEL_PLAN);
      case 'workbuddy:local-model:start-download':
      case 'workbuddy:local-model:pause-download':
      case 'workbuddy:local-model:toggle-enabled':
      case 'workbuddy:local-model:start-llama-download':
      case 'workbuddy:local-model:delete-llama':
      case 'workbuddy:local-model:delete-model':
      case 'workbuddy:local-model:set-engine-keep-alive': return Promise.resolve(true);
      case 'workbuddy:renderer:getPerformanceMetrics': return Promise.resolve({});
      case 'workbuddy:window:saveFileAs': return Promise.resolve(false);
      case 'workbuddy:window:printContent': return currentWindow.printContent();
      case 'workbuddy:opener:openUrl':
      case 'workbuddy:opener:openUrlInBrowser': {
        try { window.open(String(args[0] || ''), '_blank', 'noopener,noreferrer'); } catch (e) {}
        return Promise.resolve(true);
      }
      case 'dialog:saveImage': return Promise.resolve(downloadDataUrl(args[0], args[1]));
      case 'window:selectDirectory':
      case 'dialog:pickFolder': return openDirectoryPicker(args[0]).then(pickDialogResult);
      case 'window:selectFile':
      case 'dialog:pickFile': return Promise.resolve({ canceled: true, filePaths: [], files: [] });
      case 'window:saveFile': return Promise.resolve({ canceled: true, filePath: '', filePaths: [] });
      case 'window:openPath': return openNasDirViewer(typeof args[0] === 'string' ? args[0] : '');
      case 'window:showItemInFolder': return openNasDirViewer(parentDirOf(args[0]));
      case 'workbuddy:local-daemon-transport:port': return Promise.resolve();

      // ---- 5.9.3 new IPC channels -----------------------------------------
      case 'app:getGpuDeviceName': return Promise.resolve('');
      case 'app:getAutoLaunchEnabled': return Promise.resolve(false);
      case 'app:setAutoLaunchEnabled': return Promise.resolve(false);
      case 'app:getVersion': return Promise.resolve(APP_VERSION);
      case 'app:getPlatform': return Promise.resolve('linux');
      case 'app:getConfigDir': return Promise.resolve('/data/.workbuddy');
      case 'app:getStorageBootstrapFailure': return Promise.resolve(null);
      case 'network:setEndpointWatch': return Promise.resolve();
      case 'dialog:open': return desktopHost.dialog.open(args[0]);
      case 'workbuddy:window:writeBinaryFile':
      case 'workbuddy:writeBinaryFile': return Promise.resolve(false);
      case 'workbuddy:window:openStartupAnalysis': return Promise.resolve();
      case 'workbuddy:window:startDrag':
      case 'workbuddy:window:stopDrag': return Promise.resolve();
      case 'workbuddy:browser-tabs:command': return Promise.resolve(null);
      case 'menu:executeHostCommand': return Promise.resolve(null);
      case 'perf:renderer-longtask-stack': return Promise.resolve('');
      case 'debug:crashTest': return Promise.resolve();
      case 'renderer-log:write': return Promise.resolve();
      case 'workbuddy:browserData:clear':
      case 'workbuddy:browserDeviceEmulation:set':
      case 'workbuddy:browserCapture:captureArea': return Promise.resolve(null);
      case 'workbuddy:localFile:open': return desktopHost.localFile.open(args[0]);
      case 'workbuddy:localFile:materializeImagePreview': return Promise.resolve(null);
      case 'workbuddy:imageViewer:setCopyGeneration': return Promise.resolve();
      case 'workbuddy:imageViewer:copyImage': return Promise.resolve(false);
      case 'workbuddy:image:transcodeHeicToJpeg': return Promise.resolve(null);
      case 'workbuddy:registerOnlineDocPreview':
      case 'workbuddy:unregisterOnlineDocPreview':
      case 'workbuddy:updateDocsFeatureList':
      case 'workbuddy:registerSandboxDocPreview':
      case 'workbuddy:updateSandboxDocPreview':
      case 'workbuddy:unregisterSandboxDocPreview': return Promise.resolve(undefined);
      case 'workbuddy:tencentDocs:setLanguage':
      case 'workbuddy:tencentDocs:setTheme': return Promise.resolve();
      case 'tencent-docs:consume-pending-renderer-events': return Promise.resolve([]);
      case 'tdoc-import:get-preload-url':
      case 'tdoc-preview:get-preload-url':
      case 'lexiang-webview:get-preload-url':
      case 'client-menu:get-preload-url':
      case 'host-webview:get-preload-url': return Promise.resolve('');
      case 'client-menu:resolve-oneid-sso': return Promise.resolve(null);
      case 'workbuddy:wecomDoc:prepareLogin': return Promise.resolve(null);
      case 'workbuddy:wecomDoc:resumeLogin': return Promise.resolve(undefined);
      case 'buddy-app:ensure-https-handler': return Promise.resolve(undefined);
      case 'buddy-app:read-local-zip': return Promise.resolve(null);
      case 'buddy-app:read-local-directory': return Promise.resolve({ entries: [], files: [] });
      case 'workbuddy:local-model:progress':
      case 'workbuddy:local-model:plan-update': return Promise.resolve(undefined);
      case 'agentIm:qqStartBind':
      case 'agentIm:wechatBotStartBind':
      case 'asr:speechToTextStream': return Promise.resolve(null);
      default:
        if (channel === 'wb:invoke') return hostInvoke.apply(null, args);
        return Promise.resolve(null);
    }
  }

  var ipcRenderer = {
    invoke: ipcInvoke,
    send: function (channel) {
      if (channel === 'renderer:ready') console.info('[wb-shim] renderer:ready');
    },
    sendSync: function (channel) {
      if (channel === 'app:getOpenUrlRendererGeneration') return 0;
      if (channel === 'workbuddy:window:isMaximized') return false;
      if (channel === 'workbuddy:window:isFullscreen') return false;
      if (channel === 'workbuddy:window:isDevToolsOpened') return false;
      if (channel === 'workbuddy:host-platform:get-sync') {
        return { platform: 'linux', arch: HOST_ARCH, hostArch: HOST_ARCH, appVersion: APP_VERSION, configDir: '/data/.workbuddy', isDev: false, probe: { resolvedBy: 'fnos-adapter' } };
      }
      return null;
    },
    postMessage: function (channel, message, transfer) {
      if (channel === 'workbuddy:local-daemon-transport:port' && transfer && transfer[0]) connectDaemonPort(transfer[0]);
    },
    on: function (channel, listener) { return addHandler(ipcEventHandlers, channel, function (payload) { listener({}, payload); }); },
    once: function (channel, listener) {
      var off = addHandler(ipcEventHandlers, channel, function (payload) { off(); listener({}, payload); });
      return off;
    },
    removeListener: function (channel, listener) {
      var set = ipcEventHandlers.get(channel);
      if (set) set.delete(listener);
    },
    off: function (channel, listener) {
      var set = ipcEventHandlers.get(channel);
      if (set) set.delete(listener);
    }
  };

  var desktopHost = {
    platform: 'linux',
    appVersion: APP_VERSION,
    configDir: '/data/.workbuddy',
    isDev: false,
    machineId: function () { return Promise.resolve(machineId()); },
    network: {
      isOnline: function () { return Promise.resolve(navigator.onLine); },
      onStateChanged: function (handler) {
        var on = function () { handler(true); };
        var off = function () { handler(false); };
        window.addEventListener('online', on); window.addEventListener('offline', off);
        return function () { window.removeEventListener('online', on); window.removeEventListener('offline', off); };
      }
    },
    app: {
      getBootstrapInfo: function () { return Promise.resolve({}); },
      getPendingDisplayLanguageMigration: function () { return Promise.resolve(null); },
      completeDisplayLanguageMigration: function () { return Promise.resolve(); },
      consumePendingOpenUrls: function () { return Promise.resolve([]); },
      consumePendingWechatChatHistoryChips: function () { return Promise.resolve([]); },
      ackWechatChatHistoryChip: function () { return Promise.resolve(true); }
    },
    invoke: function (command, args) { return Promise.resolve(null); },
    events: {
      on: function (event, handler) {
        return addHandler(hostEventHandlers, event, handler);
      }
    },
    window: { getCurrentWindow: function () { return currentWindow; } },
    opener: {
      openUrl: function (url) { try { window.open(String(url), '_blank', 'noopener,noreferrer'); } catch (e) {} return Promise.resolve(true); },
      openUrlInBrowser: function (url) { try { window.open(String(url), '_blank', 'noopener,noreferrer'); } catch (e) {} return Promise.resolve(true); }
    },
    browserData: { clear: function () { return Promise.resolve(); } },
    browserDeviceEmulation: { set: function () { return Promise.resolve(); } },
    localFile: { open: function () { return Promise.resolve(null); } },
    dialog: {
      open: function (options) {
        // Electron's showOpenDialog({properties:['openDirectory']}) returns an
        // absolute host path.  <input webkitdirectory> can only give file names,
        // so use the NAS picker for directory dialogs and keep the native input
        // for regular file selection.
        if (options && options.properties && options.properties.indexOf('openDirectory') >= 0) {
          return openDirectoryPicker(options).then(pickDialogResult);
        }
        return new Promise(function (resolve) {
          try {
            var input = document.createElement('input');
            input.type = 'file';
            input.multiple = !!(options && options.properties && options.properties.indexOf('multiSelections') >= 0);
            if (options && options.properties && options.properties.indexOf('openDirectory') >= 0) input.webkitdirectory = true;
            if (options && Array.isArray(options.filters)) {
              var exts = [];
              for (var f of options.filters) if (f && Array.isArray(f.extensions)) exts = exts.concat(f.extensions);
              if (exts.length) input.accept = exts.map(function (e) { return '.' + e; }).join(',');
            }
            input.onchange = function () {
              var files = Array.from(input.files || []);
              if (!files.length) return resolve({ canceled: true, filePaths: [] });
              resolve({ canceled: false, filePaths: files.map(function (f) { return f.name; }), files: files });
            };
            input.click();
          } catch (e) { resolve({ canceled: true, filePaths: [] }); }
        });
      },
      showMessageBox: function (options) {
        var buttons = options && Array.isArray(options.buttons) ? options.buttons : [];
        var text = (options && options.message) || '';
        var response = 0;
        try {
          if (buttons.length > 1 && typeof window.confirm === 'function') response = window.confirm(text) ? 0 : Math.max(0, buttons.length - 1);
        } catch (e) {}
        return Promise.resolve({ response: response, checkboxChecked: false });
      },
      saveImage: function (dataUrl, name) { return Promise.resolve(downloadDataUrl(dataUrl, name)); }
    },
    clipboard: {
      readText: clipboardReadText,
      readImage: function () { return Promise.resolve(null); },
      writeText: clipboardWriteText,
      writeImage: function () { return Promise.resolve(true); },
      write: function (payload) { return clipboardWriteText(payload && payload.text); }
    },
    notification: {
      isSupported: function () { return Promise.resolve(typeof Notification !== 'undefined'); },
      requestRegistration: function () { return Promise.resolve(true); },
      sendNotification: function (payload) {
        try { if (typeof Notification !== 'undefined') new Notification((payload && payload.title) || 'WorkBuddy', { body: (payload && payload.body) || '' }); } catch (e) {}
        return Promise.resolve(true);
      }
    },
    globalShortcut: {
      updateToggleWindow: function () { return Promise.resolve(true); },
      onRegistrationStatus: function (handler) { return function () {}; }
    },
    localModels: {
      list: function () { return Promise.resolve([]); },
      startDownload: function () { return Promise.resolve(); },
      pauseDownload: function () { return Promise.resolve(); },
      toggleEnabled: function () { return Promise.resolve(); },
      onProgress: function (handler) { return function () {}; },
      getLlamaStatus: function () { return Promise.resolve({ ready: false, cpu: '', memoryGB: 0, variant: 'cpu', arch: 'x64' }); },
      startLlamaDownload: function () { return Promise.resolve(); },
      deleteLlamaServer: function () { return Promise.resolve(); },
      deleteModel: function () { return Promise.resolve(); },
      getDeploymentPlan: function () { return Promise.resolve(LOCAL_MODEL_PLAN); },
      setEngineKeepAlive: function () { return Promise.resolve(); },
      onPlanUpdate: function (handler) { return function () {}; }
    },
    performance: { getRendererMetrics: function () { return Promise.resolve({}); } },
    ipcRenderer: ipcRenderer
  };

  // -------------------------------------------------------------------------
  // 5.9.3 desktopHost additions (the 5.6.2.4 surface is kept verbatim above)
  // -------------------------------------------------------------------------
  var noop = function () { return Promise.resolve(); };
  var nullPromise = function () { return Promise.resolve(null); };
  var undefPromise = function () { return Promise.resolve(undefined); };

  desktopHost.getGpuDeviceName = function () { return Promise.resolve(''); };
  desktopHost.network.setEndpointWatch = noop;
  desktopHost.app.getStorageBootstrapFailure = nullPromise;
  desktopHost.invoke = function (command, args) { return hostInvoke(command, undefined, args); };
  desktopHost.window.writeBinaryFile = function () { return Promise.resolve(false); };
  desktopHost.window.printContent = currentWindow.printContent;

  // The 5.9.3 preload exposes the whole `yt` surface on workbuddyDesktop.window.
  // Missing methods used to throw TypeError inside the settings handlers, which
  // the UI reported as 「无法打开目录选择器，请稍后重试」.  Wire them to the
  // same IPC shim cases (and to the NAS directory picker) instead.
  desktopHost.window.selectDirectory = function (options) { return ipcInvoke('window:selectDirectory', options); };
  desktopHost.window.selectFile = function (options) { return ipcInvoke('window:selectFile', options); };
  desktopHost.window.saveFile = function (options) { return ipcInvoke('window:saveFile', options); };
  desktopHost.window.pickFile = function (options) { return ipcInvoke('dialog:pickFile', options); };
  desktopHost.window.pickFolder = function (options) { return ipcInvoke('dialog:pickFolder', options); };
  desktopHost.window.openPath = function (p) { return openNasDirViewer(typeof p === 'string' ? p : ''); };
  desktopHost.window.showItemInFolder = function (p) { return openNasDirViewer(parentDirOf(p)); };
  desktopHost.window.getAutoLaunchEnabled = function () { return Promise.resolve(false); };
  desktopHost.window.setAutoLaunchEnabled = function () { return Promise.resolve(false); };
  desktopHost.window.getPowerSaveBlockerState = function () { return Promise.resolve({ mode: 'never', preventSleep: false }); };
  desktopHost.window.getBundledRuntimeConfig = function () { return Promise.resolve({}); };
  desktopHost.window.saveBundledRuntimeConfig = function () { return Promise.resolve(true); };
  desktopHost.window.getVersion = function () { return Promise.resolve(APP_VERSION); };
  desktopHost.window.getPlatform = function () { return Promise.resolve('linux'); };
  desktopHost.window.getConfigDir = function () { return Promise.resolve('/data/.workbuddy'); };
  desktopHost.window.getMachineId = function () { return Promise.resolve(machineId()); };
  desktopHost.window.updateGetState = function () { return Promise.resolve({ status: 'not-available' }); };
  desktopHost.browserCapture = { captureArea: nullPromise };
  desktopHost.localFile.materializeImagePreview = function (payload) {
    // Renderer passes an already materialised file path/URL in most cases.
    return Promise.resolve(payload && payload.url ? payload.url : null);
  };
  desktopHost.imageViewer = { setCopyGeneration: noop, copyImage: function () { return Promise.resolve(false); } };
  desktopHost.image = { transcodeHeicToJpeg: nullPromise };
  desktopHost.opener.openUrlInBrowser = desktopHost.opener.openUrlInBrowser || desktopHost.opener.openUrl;

  // -------------------------------------------------------------------------
  // Globals exposed by the preload
  // -------------------------------------------------------------------------
  window.workbuddyDesktop = desktopHost;
  window.vscode = { webUtils: { getPathForFile: function (f) { return f && f.name ? f.name : ''; } } };
  window.__hostPlatform = Object.freeze({ platform: 'linux', arch: HOST_ARCH, hostArch: HOST_ARCH });
  window.__hostPlatformProbe = Object.freeze({ resolvedBy: 'fnos-adapter' });
  window.__WORKBUDDY_VERSION__ = APP_VERSION;
  window.__workbuddyStartupPerfD = { drain: function () { return []; } };
  window.__workbuddyDevtoolsTerminal = { attach: function () { return function () {}; } };
  window.__workbuddyResourceMonitor = { on: function () { return function () {}; } };

  window.__wbInvoke = function (channel, context) {
    var callArgs = Array.prototype.slice.call(arguments);
    return hostInvoke.apply(null, callArgs).catch(function (err) {
      throw err instanceof Error ? err : new Error(String(err));
    });
  };
  window.__wbOn = function (channel, listener) {
    return addHandler(wbEventHandlers, channel, listener);
  };
  window.__wbOff = function (channel, listener) {
    var set = wbEventHandlers.get(channel);
    if (set) set.delete(listener);
  };
  window.__wbEventBridge = function (callback) {
    wbEventBridgeCallbacks.add(callback);
    return function () { wbEventBridgeCallbacks.delete(callback); };
  };

  // 5.9.3 desktop terminal provider calls list/create/attach/poll/input/...
  // on this preload global.  The Electron main process owns those channels;
  // on fnOS the adapter implements the identical channel set with a real PTY.
  (function () {
    var PREFIX = 'workbuddy:devtools-terminal:';
    var EVENT = PREFIX + 'event';
    var buffers = new Map();

    window.__wbOn(EVENT, function (payload) {
      if (!payload || typeof payload.subscriptionId !== 'string') return;
      var list = buffers.get(payload.subscriptionId) || [];
      list.push(payload);
      buffers.set(payload.subscriptionId, list);
    });

    function call(name, payload) {
      return Promise.resolve(window.__wbInvoke(PREFIX + name, undefined, payload));
    }

    window.__workbuddyDevtoolsTerminal = {
      create: function (req) { return call('create', req || {}); },
      list: function (req) { return call('list', req || {}); },
      close: function (id) { return call('close', { sessionId: id }); },
      rename: function (id, title) { return call('rename', { sessionId: id, title: title }); },
      resize: function (id, cols, rows) {
        return call('resize', { sessionId: id, cols: cols, rows: rows });
      },
      input: function (sub, data) {
        return call('input', { subscriptionId: sub, data: data });
      },
      attach: function (id) {
        return call('attach', { sessionId: id }).then(function (r) {
          var v = r || {};
          if (typeof v.subscriptionId !== 'string' || !v.subscriptionId) {
            throw new Error('DevTools terminal attach returned an invalid subscriptionId');
          }
          return {
            subscriptionId: v.subscriptionId,
            initialReplay: Array.isArray(v.initialReplay) ? v.initialReplay : [],
            initialData: typeof v.initialData === 'string' && v.initialData ? v.initialData : undefined
          };
        });
      },
      poll: function (sub) {
        if (typeof sub !== 'string' || !sub) return { events: [] };
        var list = buffers.get(sub) || [];
        buffers.set(sub, []);
        if (list.some(function (e) { return e.type === 'closed' || e.type === 'error'; })) {
          buffers.delete(sub);
        }
        return { events: list };
      },
      detach: function (sub) {
        buffers.delete(sub);
        return call('detach', { subscriptionId: sub });
      }
    };
  })();

  // Electron registers a `wb-extension://` protocol handler; browsers cannot.
  // Rewrite URLs produced inside the renderer (extension icons / guests / iframes)
  // to the adapter's read-only resource mount.  Daemon-supplied URLs are
  // rewritten on the wire by server.mjs.
  (function () {
    var PREFIX = 'wb-extension://';
    function rewrite(value) {
      if (typeof value !== 'string' || value.indexOf(PREFIX) !== 0) return value;
      return location.origin + WB_DIR + '_wb/res/resources/extensions/' + value.slice(PREFIX.length);
    }
    var origFetch = window.fetch;
    if (typeof origFetch === 'function') {
      window.fetch = function (input, init) {
        if (typeof input === 'string') input = rewrite(input);
        else if (input && typeof input.url === 'string' && input.url.indexOf(PREFIX) === 0) {
          input = new Request(rewrite(input.url), input);
        }
        return origFetch.call(window, input, init);
      };
    }
    if (window.XMLHttpRequest && window.XMLHttpRequest.prototype.open) {
      var origOpen = window.XMLHttpRequest.prototype.open;
      window.XMLHttpRequest.prototype.open = function (method, url) {
        var a = Array.prototype.slice.call(arguments);
        a[1] = rewrite(url);
        return origOpen.apply(this, a);
      };
    }
    ['HTMLImageElement', 'HTMLIFrameElement', 'HTMLScriptElement', 'HTMLLinkElement'].forEach(function (name) {
      var Ctor = window[name];
      if (!Ctor || !Ctor.prototype) return;
      var prop = name === 'HTMLLinkElement' ? 'href' : 'src';
      var desc = Object.getOwnPropertyDescriptor(Ctor.prototype, prop);
      if (!desc || !desc.set) return;
      Object.defineProperty(Ctor.prototype, prop, {
        configurable: true,
        enumerable: desc.enumerable,
        get: desc.get,
        set: function (value) { return desc.set.call(this, rewrite(value)); }
      });
    });
  })();

  window.__wbBrowserPreviewSurfaceAck = function () {};
  window.__setShortcutRecordingState = function () {};
  window.__openStartupAnalysis = function () {};
  window.__getStartupTraceid = function () { return Promise.resolve(''); };
  window.__signalStartupFirstPaint = function () { return Promise.resolve(); };
  window.__signalFirstLocalListRendered = function () { return Promise.resolve(); };
  window.__signalConversationIntent = function () { return Promise.resolve(false); };
  window.__onRemoteWindowCloseRequest = function () { return function () {}; };
  window.__markRemoteWindowCloseReady = function () { return Promise.resolve(); };
  window.__confirmRemoteWindowClose = function () { return Promise.resolve(); };
  window.__cancelRemoteWindowClose = function () { return Promise.resolve(); };
  window.__getTdocImportPreloadUrl = function () { return Promise.resolve(''); };
  window.__getTdocPreviewPreloadUrl = function () { return Promise.resolve(''); };
  window.__getHostWebviewPreloadUrl = function () { return Promise.resolve(''); };
  window.__getLexiangWebviewPreloadUrl = function () { return Promise.resolve(''); };
  window.__getClientMenuPreloadUrl = function () { return Promise.resolve(''); };
  window.__setTencentDocsLanguage = function () { return Promise.resolve(); };
  window.__setTencentDocsTheme = function () { return Promise.resolve(); };

  // -------------------------------------------------------------------------
  // 5.9.3-only preload globals
  //
  // The 5.9.3 preload exposes 65 host globals; the 5.6.2.4 shim covered 29.
  // The remaining 36 belong to new features (online/sandbox doc preview,
  // browser tabs, renderer logs & telemetry, BuddyApp local packages, WeChat /
  // WeCom desktop integrations, Tencent Docs guest bridge).  A handful are
  // desktop-process-only on a NAS; they get type-correct no-ops so the 5.9.3
  // React tree mounts instead of throwing on an undefined global.  Everything
  // routed through `__wbInvoke` / `wb:invoke` still reaches the real daemon.
  // -------------------------------------------------------------------------
  window.__workbuddyRenderLog = {
    info: function () {}, warn: function () {}, error: function () {}
  };
  window.__workbuddyTelemetry = { report: function () {} };
  window.mqq = new Proxy({}, {
    get: function (t, k) {
      if (k === Symbol.toPrimitive || typeof k === 'symbol') return undefined;
      if (k in t) return t[k];
      return function () { return undefined; };
    }
  });
  window.__workbuddyStartDragLocalFile = function () {};
  window.__workbuddyLayoutProfileWindow = function () {};

  var docPreviewRegistry = new Map();
  window.__workbuddyRegisterOnlineDocPreview = function (p) {
    if (p && p.id) docPreviewRegistry.set(p.id, p);
    return Promise.resolve(undefined);
  };
  window.__workbuddyUnregisterOnlineDocPreview = function (p) {
    if (p && p.id) docPreviewRegistry.delete(p.id);
    else if (typeof p === 'string') docPreviewRegistry.delete(p);
    return Promise.resolve(undefined);
  };
  window.__workbuddyUpdateDocsFeatureList = function () { return Promise.resolve(undefined); };
  window.__workbuddyRegisterSandboxDocPreview = function (p) {
    if (p && p.id) docPreviewRegistry.set(p.id, p);
    return Promise.resolve(undefined);
  };
  window.__workbuddyUpdateSandboxDocPreview = function () { return Promise.resolve(undefined); };
  window.__workbuddyUnregisterSandboxDocPreview = function (p) {
    if (p && p.id) docPreviewRegistry.delete(p.id);
    else if (typeof p === 'string') docPreviewRegistry.delete(p);
    return Promise.resolve(undefined);
  };

  window.__wbIframeWindowSystemClose = function () { return false; };
  // 5.9.3 SidebarNext calls setArmed / onRequestClose / onRequestNew /
  // onRequestCycle on this bridge; a plain function crashes the whole shell.
  window.__workbuddyCloseTabShortcut = Object.freeze({
    setArmed: function () {},
    onRequestClose: function () { return function () {}; },
    onRequestNew: function () { return function () {}; },
    onRequestCycle: function () { return function () {}; }
  });
  window.__debugCrashTest = function () { return Promise.resolve(undefined); };
  window.__openTencentDocsDebugPanel = function () { return Promise.resolve(undefined); };
  // 5.9.3 mounts SessionBrowserViewProvider unconditionally.  Its useState
  // initializer reads `snapshot().revision`, so a null snapshot crashes the
  // whole React tree with "Cannot read properties of null (reading revision)".
  // Native Electron BrowserViews do not exist on a NAS; report an empty but
  // structurally valid surface instead.
  window.__wbBrowserTabs = {
    invoke: function (req) {
      if (req && req.type === 'snapshot') {
        return Promise.resolve({ revision: 0, pages: [], groups: [], tabs: [] });
      }
      return Promise.resolve(undefined);
    },
    layout: function () {}
  };
  window.__wbHostMenuCommand = function () { return Promise.resolve(null); };
  window.__workbuddyPrepareWecomDocLogin = function () { return Promise.resolve(null); };
  window.__workbuddyResumeWecomDocLogin = function () { return Promise.resolve(undefined); };
  window.__getOneidWebviewPreloadUrl = function () { return Promise.resolve(''); };
  window.__ensureBuddyAppHttpsHandler = function () { return Promise.resolve(undefined); };
  window.__readBuddyAppLocalZip = function () { return Promise.resolve(null); };
  window.__readBuddyAppLocalDirectoryCatalog = function () { return Promise.resolve({ entries: [], files: [] }); };
  window.__watchBuddyAppDebugDirectory = function () { return function () {}; };
  window.__resolveClientMenuOneidSso = function () { return Promise.resolve(null); };
  window.__consumeTencentDocsRendererEvents = function () { return Promise.resolve([]); };
  window.__checkWechatInstalled__ = function () { return false; };
  window.__checkWechatInstalledAsync__ = function () { return Promise.resolve(false); };
  window.__getWechatVersion__ = function () { return ''; };
  window.__checkWechatRunning__ = function () { return false; };
  window.__launchWechat__ = function () { return false; };
  window.__wecomPicker__ = { pick: function () { return Promise.resolve(null); } };
  window.__reportRendererJsError = function () {};
  window.__workbuddyRendererLogWrite = function () {};
  window.__workbuddyLongTaskStack = function () { return Promise.resolve(''); };

  // The renderer patches navigator.clipboard to the host bridge in Electron.
  try {
    if (navigator.clipboard) {
      navigator.clipboard.writeText = function (text) { return clipboardWriteText(text); };
    }
  } catch (e) {}

  // Connect the host event channel early so daemon events are not missed.
  ensureHostWs();

  // Hide the Electron-only window controls (minimize / maximize / close).
  // In fnOS the app lives in an iframe, so these buttons have no meaning.
  try {
    var wbStyle = document.createElement('style');
    wbStyle.id = 'wb-nas-style';
    wbStyle.textContent = '#workbuddy-window-controls-container{display:none!important}';
    (document.head || document.documentElement).appendChild(wbStyle);
  } catch (e) {}

  // -------------------------------------------------------------------------
  // Edge-sync preflight (数据导入 / 跨设备同步)
  //
  // The 5.9.3 UI maps every failed peer command to `code.offline` —
  // 「对方设备已断开」 — even when the other PC is perfectly online.  The device
  // list is only an HTTP /devices/online snapshot; selecting/importing needs
  // the channel-sdk WebSocket P2P channel.  On a headless NAS that handshake
  // can be pending (fresh login, token renewal, WSS egress).  When 数据导入 is
  // opened, probe the real channel state, retry the handshake through the
  // extension's registered debug RPC, and report to /_wb/edge-sync/status so
  // the operator can tell both cases apart with a single request.
  // -------------------------------------------------------------------------
  (function () {
    var MIN_INTERVAL_MS = 5 * 60 * 1000;
    var lastRun = 0, running = false, panelShown = false;
    function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }
    function sdkReady() { return !!(window.wb && window.wb.extensions && window.wb.extensions.invoke); }
    function waitReady(tries) {
      return new Promise(function (resolve) {
        var n = tries || 40;
        (function tick() {
          if (sdkReady()) return resolve(true);
          if (n-- <= 0) return resolve(false);
          setTimeout(tick, 500);
        })();
      });
    }
    // Some extension debug RPCs (notably forceReconnect -> networkRecovery)
    // intentionally keep running until the SDK reconnects.  Never let one of
    // them stall the whole preflight: the recovery keeps working in the
    // background while we move on to the next step.
    function ext(method, timeoutMs, args) {
      var call;
      try {
        call = Promise.resolve(window.wb.extensions.invoke.apply(
          window.wb.extensions,
          args === undefined ? ['edge-sync', method] : ['edge-sync', method, args]))
          .then(function (r) { return r && r.ok === true ? r.data : r; })
          .catch(function (e) { return { __error: String(e && (e.message || e)) }; });
      } catch (e) {
        return Promise.resolve({ __error: String(e && (e.message || e)) });
      }
      var limit = timeoutMs || 12000;
      return Promise.race([
        call,
        new Promise(function (resolve) {
          setTimeout(function () { resolve({ __error: 'timeout ' + method + ' (' + limit + 'ms)' }); }, limit);
        }),
      ]);
    }
    function errText(r) {
      if (!r) return '';
      if (r.__error) return String(r.__error);
      if (r.ok === false || r.success === false) {
        var e = r.error || r.message || r.reason;
        return String(e && (e.message || e) || e || 'unknown');
      }
      return '';
    }
    function report(data) {
      try {
        var t = wbEntryToken();
        fetch(WB_DIR + '_wb/edge-sync/report' + (t ? '?token=' + encodeURIComponent(t) : ''), {
          method: 'POST', credentials: 'same-origin',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(data),
        }).catch(function () {});
      } catch (e) {}
    }
    function statusUrl() {
      var t = wbEntryToken();
      return WB_DIR + '_wb/edge-sync/status' + (t ? '?token=' + encodeURIComponent(t) : '');
    }
    async function fetchDiagnostics() {
      try {
        var r = await fetch(statusUrl(), { credentials: 'same-origin' });
        if (!r.ok) return null;
        return await r.json();
      } catch (e) { return null; }
    }

    // Show the real NAS-side diagnosis next to the misleading toast, so the
    // operator can tell "account expired" / "proxy blocked" / "peer offline"
    // apart without opening a terminal on the NAS.
    async function showDiagnosis() {
      if (panelShown || document.querySelector('[data-wb-edge-diagnosis]')) return;
      var d = await fetchDiagnostics();
      if (!d) return;
      panelShown = true;
      var box = document.createElement('div');
      box.setAttribute('data-wb-edge-diagnosis', '1');
      box.style.cssText = 'position:fixed;right:18px;bottom:18px;z-index:2147483600;width:430px;max-width:92vw;'
        + 'max-height:62vh;overflow:auto;background:#202124;color:#e9eaec;border:1px solid #4a4b51;'
        + 'border-radius:10px;box-shadow:0 18px 50px rgba(0,0,0,.55);padding:16px 18px;'
        + 'font:12px/1.6 system-ui,-apple-system,"Microsoft YaHei",sans-serif;';
      var title = document.createElement('div');
      title.textContent = '跨设备同步通道诊断（NAS 端实测）';
      title.style.cssText = 'font-size:14px;font-weight:600;margin-bottom:8px;';
      box.appendChild(title);
      var ev = d.evidence || {}, px = d.proxy || {}, live = d.live || {}, wss = d.wss || {};
      var facts = document.createElement('div');
      facts.style.cssText = 'background:#2b2c30;border-radius:6px;padding:8px 10px;margin-bottom:10px;'
        + 'font-family:ui-monospace,Consolas,monospace;font-size:11px;color:#b9bbc0;white-space:pre-wrap;';
      var wssErr = wss.lastError || null;
      facts.textContent = [
        '凭证签发: ' + (live.credentialsOk === true ? '成功' : '失败'),
        'HTTP 状态: ' + (ev.credentialsHttpStatus || 'n/a'),
        '通道已连接: ' + (live.hasSdkAfter === true ? '是' : '否'),
        '代理模式: ' + (px.mode || 'n/a'),
        'WSS 实测: ' + (!wss.installed ? '传输层未加载'
          : (wss.failing ? '连接失败'
            : (wss.connections > 0 ? '已连接' : '尚未发起连接'))
            + ' / ' + ((wss.last || {}).proxy || 'DIRECT')),
        'WSS 错误: ' + (wssErr ? String(wssErr.error || 'unknown').slice(0, 120) : '无'),
        '握手错误: ' + (ev.liveHandshakeError ? String(ev.liveHandshakeError).slice(0, 120) : '无'),
        '设备数: ' + (live.deviceCount === null || live.deviceCount === undefined ? 'n/a' : live.deviceCount),
        '导入探测(NAS→对方): ' + (live.importProbe
          ? (live.importProbe.ok ? '成功'
            : '失败: ' + String(live.importProbe.verdict || live.importProbe.error || '').slice(0, 200))
          : '未执行'),
        live.importProbe && !live.importProbe.ok && live.importProbe.targetDeviceId
          ? '探测目标: ' + live.importProbe.targetDeviceId.slice(0, 8)
            + ' online=' + live.importProbe.targetOnline
            + ' supported=' + live.importProbe.targetSupported
            + ' appVersion=' + (live.importProbe.targetAppVersion || '?')
            + (live.importProbe.devicesAfter
              ? ' | 复测 online=' + live.importProbe.devicesAfter.targetOnline
                + (live.importProbe.devicesAfter.targetOnline === true
                  ? '（瞬时失败，重试补丁应已自愈）' : '（对端 presence 真离线）')
              : '')
          : null,
      ].filter(Boolean).join('\n');
      box.appendChild(facts);
      (d.advice || []).forEach(function (line) {
        var p = document.createElement('div');
        p.textContent = '• ' + line;
        p.style.cssText = 'margin:6px 0;';
        box.appendChild(p);
      });
      (d.actions || []).forEach(function (line) {
        var p = document.createElement('div');
        p.textContent = '→ ' + line;
        p.style.cssText = 'margin:6px 0;color:#8ab4f8;word-break:break-all;';
        box.appendChild(p);
      });
      var row = document.createElement('div');
      row.style.cssText = 'display:flex;gap:8px;margin-top:12px;';
      function mkBtn(text, primary) {
        var b = document.createElement('button');
        b.type = 'button'; b.textContent = text;
        b.style.cssText = 'padding:6px 12px;border-radius:6px;border:1px solid #4a4b51;background:#303136;'
          + 'color:#e9eaec;cursor:pointer;font-size:12px;'
          + (primary ? 'background:#3b82f6;border-color:#3b82f6;color:#fff;' : '');
        return b;
      }
      var copyBtn = mkBtn('复制诊断'), retryBtn = mkBtn('重新检测并修复'), closeBtn = mkBtn('关闭', true);
      copyBtn.onclick = function () {
        try { navigator.clipboard.writeText(JSON.stringify(d, null, 2)); copyBtn.textContent = '已复制'; } catch (e) {}
      };
      retryBtn.onclick = function () {
        panelShown = false;
        if (box.parentNode) box.parentNode.removeChild(box);
        lastRun = 0; preflight(true);
        retryBtn.textContent = '修复中…';
        setTimeout(function () { retryBtn.textContent = '重新检测并修复'; }, 9000);
      };
      closeBtn.onclick = function () { if (box.parentNode) box.parentNode.removeChild(box); };
      row.appendChild(copyBtn); row.appendChild(retryBtn); row.appendChild(closeBtn);
      box.appendChild(row);
      (document.body || document.documentElement).appendChild(box);
    }

    // The 5.9.3 bundle shows one generic message for every kind of failure.
    // Watch for it and attach the NAS-side explanation right away.
    function watchForFailure() {
      if (String(location.hash || '').indexOf('taskImport') < 0) return;
      var text = (document.body && document.body.innerText) || '';
      if (/无法连接对方电脑的同步通道|对方设备已断开|设备已断开/.test(text)) {
        showDiagnosis();
      }
    }

    // Codes the edge-sync extension can return for taskImport.* — decoded from
    // runtime_593/resources/extensions/edge-sync/server/index.cjs.  The UI
    // collapses every one of them into the generic 「无法连接对方电脑的同步通道」.
    var TASK_IMPORT_CODE_HINTS = {
      peer_sync_disabled: '对方电脑的同步集成开关未生效：请在对方 WorkBuddy 的 Claw/渠道设置里启用「微信小程序集成」（或对方 edge-sync 日志出现 WECHATMP_SNAPSHOT_FAIL 时重启对方客户端）',
      offline: '云端在线快照不稳定（已放行 gate 并改用真实通道验证）。若仍报此码，说明对端通道请求本身失败：请确认对方 WorkBuddy 正在运行且已登录同一账号',
      unsupported_peer: '对方 WorkBuddy 版本低于 5.9，不支持任务导入：请升级对方客户端',
      no_response: '指令已发出但对端 30s 内没有回应（或通道报错）。优先重启对端 WorkBuddy（对端 executor 订阅可能在重连后丢失）；再看本探测的 raw.reason / 底层原因字段与 NAS 端日志 TASK_IMPORT_INVENTORY_FAIL',
      import_failed: '对端导入执行失败',
      local_no_space: '本端 NAS 磁盘空间不足',
      local_busy: '本端正在执行其他导入任务',
      empty: '没有可导入的内容',
    };

    // Workspace diagnostics — the 空间 list is a SQLite registry
    // (wb.workspaces.list = database.getWorkspaces() + recent task cwds), NOT a
    // directory scan; both the read and the write swallow errors silently, so
    // 「新建工作空间后列表不显示」 needs the real RPC answers to diagnose.
    async function probeWorkspaces() {
      try {
        if (typeof wb === 'undefined' || !wb || typeof wb.invoke !== 'function') {
          return { error: 'wb SDK unavailable' };
        }
        var out = {};
        // Real daemon surfaces (renderer parity): storage:getWorkspaces is the
        // SQLite registry the 空间 list is built from; workspace:getCurrent is
        // the active workspace.  wb.workspaces.* is NOT an invokable command —
        // it's an extension-side API object, hence "No handler".
        try {
          var list = await wb.invoke('storage:getWorkspaces');
          var items = list && Array.isArray(list.items) ? list.items : (Array.isArray(list) ? list : null);
          if (items) {
            out.registryCount = items.length;
            out.registry = items.slice(0, 8).map(function (x) {
              if (typeof x === 'string') return x;
              return {
                id: (x && (x.id || x.workspaceId)) || null,
                path: (x && (x.path || x.workspacePath || x.cwd)) || null,
                name: (x && (x.displayName || x.name)) || null,
              };
            });
          } else {
            out.listRaw = JSON.stringify(list).slice(0, 300);
          }
        } catch (e) {
          out.listError = String(e && (e.message || e)).slice(0, 300);
        }
        try {
          var cur = await wb.invoke('workspace:getCurrent');
          out.current = typeof cur === 'string' ? cur : (cur && (cur.path || cur.cwd)) || JSON.stringify(cur).slice(0, 200);
        } catch (e) {
          out.currentError = String(e && (e.message || e)).slice(0, 200);
        }
        try {
          var gp = await wb.invoke('workspace:generateDefaultCwd');
          out.defaultPath = typeof gp === 'string' ? gp : JSON.stringify(gp).slice(0, 200);
        } catch (e) {
          out.defaultPathError = String(e && (e.message || e)).slice(0, 200);
        }
        return out;
      } catch (e) {
        return { error: String(e && (e.message || e)).slice(0, 300) };
      }
    }

    async function preflight(force) { // dsh-skip-complexity
      if (running) return;
      if (!force && Date.now() - lastRun < MIN_INTERVAL_MS) return;
      running = true; lastRun = Date.now();
      try {
        if (!await waitReady(40)) return;
        var conn = await ext('getConnectionStatus', 8000);
        var before = !!(conn && conn.hasSdk);

        // Step 1 — actually ask the cloud for channel credentials.  This is the
        // only way to separate "account/session rejected" from "WSS blocked".
        var creds = await ext('invokeFetchCredentials', 15000);
        var credError = errText(creds);
        if (!credError && creds && creds.hasCredentials === false) credError = 'credentials empty';
        var credentialsOk = !credError && !!(creds && (creds.hasCredentials === true || creds.accessKeyId || creds.keys));

        var steps = [];
        var connectDetail = null;
        var handshakeError = null;
        if (!before || force) {
          // Step 2 — clear a possibly stuck handshake.  doConnectChannelSdk()
          // returns the SAME in-flight promise on every later call, so an early
          // WSS attempt that hung (no proxy / login not ready yet) can block
          // all retries forever.  forceReconnect -> restartChannelSdk() closes
          // it and starts a fresh handshake.
          // networkRecovery keeps running until a reconnect succeeds (its own
          // RPC has a 60s timeout).  Dispatch it and move on immediately.
          ext('forceReconnect', 6000).catch(function () {});
          steps.push('forceReconnect=dispatched(background)');
          await sleep(900);
          // Step 3 — rebuild the full login-ready chain (msgChannel, online
          // device snapshot, handshake, session mapping, remoteViewAllowed).
          var lr = await ext('invokeOnLoginReady', 20000);
          steps.push('onLoginReady=' + (errText(lr) || 'ok'));
          await sleep(1200);
          // Step 4 — explicit handshake; this RPC returns the SDK's real
          // handshakeError instead of the UI's generic "peer offline".
          var rc = await ext('invokeConnectChannelSdk', 20000);
          var rcErr = errText(rc);
          steps.push('connect=' + (rcErr || 'ok'));
          if (!rcErr && rc && typeof rc === 'object') {
            connectDetail = {
              connected: rc.connected,
              hasChannelSdk: rc.hasChannelSdk,
              currentlyConnected: rc.currentlyConnected,
            };
            if (rc.handshakeError) {
              handshakeError = rc.handshakeError.message || rc.handshakeError;
            }
          } else if (rcErr) {
            handshakeError = rcErr;
          }
          await sleep(2500);
          conn = await ext('getConnectionStatus', 8000);
        }
        var after = !!(conn && conn.hasSdk);
        var wsProbe = await probeWorkspaces();
        var devices = await ext('taskImport.listDevices', 12000);
        // Import probe — reproduce the exact RPC the UI makes when the operator
        // picks a peer device (taskImport.summary -> executor:<peer> command).
        // Reverse-engineered decision tree (edge-sync server/index.cjs):
        //   summary -> inventory -> checkPeer -> peerGate():
        //     !device.online        -> {code:"offline"}           (sync, no round trip)
        //     !device.supported     -> {code:"unsupported_peer"}  (peer app < 5.9)
        //   peer receives the command and first checks isEdgeSyncEnabled():
        //     wechatmp gate off/absent -> replies {code:"peer_sync_disabled"}
        //   reply malformed / timeout -> {code:"no_response"}
        // The extension collapses all of these into the generic UI copy
        // 「无法连接对方电脑的同步通道」, so the probe surfaces the real code.
        var probe = null;
        try {
          if (devices && Array.isArray(devices.devices)) {
            var self = (conn && conn.deviceId) || '';
            var rows = [];
            for (var i = 0; i < devices.devices.length && rows.length < 5; i++) {
              var d0 = devices.devices[i] || {};
              rows.push({
                deviceId: d0.deviceId || d0.id || '',
                displayName: d0.displayName || '',
                online: d0.online === true,
                deviceType: d0.deviceType || '',
                appVersion: d0.appVersion || null,
                supported: d0.supported,
              });
            }
            var target = null;
            for (var j = 0; j < devices.devices.length; j++) {
              var d1 = devices.devices[j] || {};
              var id1 = d1.deviceId || d1.id || '';
              if (id1 && id1 !== self) { target = d1; break; }
            }
            if (target) {
              var tid = target.deviceId || target.id;
              var t0 = Date.now();
              var sum = await ext('taskImport.summary', 35000, { deviceId: tid });
              var sumErr = errText(sum);
              var code = sum && typeof sum === 'object' && sum.code !== null && sum.code !== undefined && sum.code !== 0
                ? String(sum.code) : null;
              var hint = TASK_IMPORT_CODE_HINTS[code] || null;
              var reason = sum && typeof sum === 'object' && sum.reason ? String(sum.reason).slice(0, 200) : null;
              var tElapsed = Date.now() - t0;
              // Asymmetry note (reverse-engineered from 5.11.3 disk bundle): the
              // desktop→NAS direction never exercises the PEER's executor
              // subscription (replies go to one-shot reply:<requestId> channels),
              // while NAS→desktop requires the peer to be subscribed to its own
              // executor:<self> channel.  The 5.11.3 code comment documents the
              // known failure mode: "内部重连只让 centrifuge 自动恢复订阅、不会重跑
              // startListeningCommands，一旦自动恢复漏掉 executor 就会出现『设备在线
              // 但收不到命令』" — which is exactly a 30s no_response.
              // Probe v3: re-sample the device snapshot right after the failed
              // summary.  online:true again => the gate's internal /devices/online
              // call transiently failed (the WBFNOS-GATE-RETRY patch now heals
              // that).  Still offline => the peer's cloud presence genuinely
              // flaps (desktop-side problem).
              var afterList = null;
              try { afterList = await ext('taskImport.listDevices', 12000); } catch (e) {}
              var tAfter = null;
              if (afterList && Array.isArray(afterList.devices)) {
                for (var k = 0; k < afterList.devices.length; k++) {
                  var d2 = afterList.devices[k] || {};
                  if ((d2.deviceId || d2.id || '') === tid) { tAfter = d2; break; }
                }
              }
              probe = {
                targetDeviceId: tid,
                targetName: target.displayName || target.deviceName || target.name || '',
                targetOnline: target.online === true,
                targetSupported: target.supported,
                targetAppVersion: target.appVersion || null,
                elapsedMs: tElapsed,
                ok: !sumErr && !code,
                code: code,
                reason: reason,
                error: sumErr ? String(sumErr).slice(0, 300) : null,
                raw: sum && typeof sum === 'object' ? JSON.stringify(sum).slice(0, 300) : String(sum).slice(0, 300),
                verdict: code === 'no_response'
                  ? 'no_response — 指令已发出但对端 30s 未回包。最常见原因：对端 executor 订阅在其内部重连后丢失（官方代码自认缺陷：「自动恢复漏掉 executor 就会出现设备在线但收不到命令」）。请先重启对端 WorkBuddy 再试；若重启后立刻成功、久置后又失败即实锤' + (reason ? '（底层原因: ' + reason + '）' : '')
                  : code
                  ? code + (hint ? ' — ' + hint : '') + (reason ? '（底层原因: ' + reason + '）' : '')
                  : (sumErr ? String(sumErr).slice(0, 200) : '成功（跨端 RPC 往返正常）'),
                devices: rows,
                devicesAfter: afterList && Array.isArray(afterList.devices) ? {
                  count: afterList.devices.length,
                  targetOnline: tAfter ? tAfter.online === true : null,
                  targetSupported: tAfter ? tAfter.supported : null,
                  targetAppVersion: tAfter ? (tAfter.appVersion || null) : null,
                } : null,
              };
            }
          }
        } catch (e) {}
        report({
          hasSdkBefore: before,
          handshakeRetried: !before || !!force,
          hasSdkAfter: after,
          credentialsOk: credentialsOk,
          credentialError: credError ? String(credError).slice(0, 400) : null,
          recoverySteps: steps,
          connectDetail: connectDetail,
          handshakeError: handshakeError ? String(handshakeError).slice(0, 600) : null,
          deviceId: (conn && conn.deviceId) || null,
          deviceCount: devices && Array.isArray(devices.devices) ? devices.devices.length : null,
          devicesError: (devices && devices.__error) || null,
          importProbe: probe,
          workspacesProbe: wsProbe,
        });
        if (!after) {
          console.warn('[wb-shim] edge-sync channel-sdk 未连接：设备列表仅为云端 HTTP 快照，跨设备导入指令无法送达；诊断见 /_wb/edge-sync/status'
            + (handshakeError ? ' | handshakeError=' + String(handshakeError).slice(0, 200) : ''));
        }
      } catch (e) {} finally { running = false; }
    }
    function maybeRun() {
      if (String(location.hash || '').indexOf('taskImport') >= 0) preflight();
    }
    window.addEventListener('hashchange', maybeRun);
    setTimeout(maybeRun, 9000);
    // Startup-only workspace probe (merged server-side into the status report).
    setTimeout(function () {
      probeWorkspaces().then(function (p) { if (p) report({ workspacesProbe: p }); });
    }, 15000);
    setInterval(watchForFailure, 2500);
  })();

  // -------------------------------------------------------------------------
  // [fnos-fix] Built-in browser tabs backed by an in-page iframe surface.
  //
  // The desktop renderer delegates browser tabs to the Electron main process
  // through `window.__wbBrowserTabs.invoke(req)`.  On fnOS there is no Electron
  // BrowserView, so without a real implementation `{type:'new'}` silently
  // returned undefined and the「打开浏览器」button did nothing.  This bridge
  // keeps the exact snapshot/command/layout protocol, emits the same events as
  // the desktop preload, and renders the active tab inside a docked iframe
  // overlay positioned by the renderer's `layout()` calls (or the native
  // browser container element).  The renderer's own tab strip / address bar
  // drive navigation; the overlay only renders the web page content.
  // -------------------------------------------------------------------------
  (function installBuiltinBrowserTabs() {
    var pages = [];
    var revision = 1;
    var seq = 0;
    var activeTabId = null;
    var lastBounds = null;
    var frame = null;
    var syncTimer = null;

    function snap() {
      return { revision: revision, pages: pages.slice(), groups: [], tabs: pages.slice() };
    }
    function emitChanged() {
      revision += 1;
      var s = snap();
      emit(wbEventHandlers, 'workbuddy:browser-tabs:changed', s);
      return s;
    }
    function findPage(tabId) {
      for (var i = 0; i < pages.length; i++) if (pages[i].id === tabId || pages[i].tabId === tabId) return pages[i];
      return null;
    }
    function currentPage() {
      return findPage(activeTabId) || pages[pages.length - 1] || null;
    }
    function nextTabId() {
      seq += 1;
      return 'fnos-browser-' + Date.now().toString(36) + '-' + seq;
    }

    function ensureFrame() {
      if (frame || !document.body) return frame;
      frame = document.createElement('iframe');
      frame.id = 'wb-fnos-browser-frame';
      frame.setAttribute('referrerpolicy', 'no-referrer');
      frame.style.cssText = 'position:fixed;z-index:2147483000;display:none;border:0;background:#fff';
      frame.addEventListener('load', function () {
        try {
          var doc = frame.contentDocument;
          if (!doc || !doc.body || doc.body.innerHTML.trim()) return;
          doc.body.style.cssText = 'margin:0;font:14px/1.6 system-ui,sans-serif;color:#6b7280;'
            + 'display:flex;align-items:center;justify-content:center;height:100vh;background:#f9fafb';
          doc.body.innerHTML = '<div style="text-align:center">'
            + '<div style="font-size:28px;margin-bottom:8px">🌐</div>'
            + '<div style="font-weight:600;color:#374151">WorkBuddy 内置浏览器</div>'
            + '<div style="margin-top:6px">在上方地址栏输入网址开始浏览</div></div>';
        } catch (e) {}
      });
      document.body.appendChild(frame);
      return frame;
    }

    function paint() {
      var f = ensureFrame();
      if (!f) return;
      var p = currentPage();
      if (!p || !lastBounds || lastBounds.width < 40 || lastBounds.height < 40) {
        f.style.display = 'none';
        return;
      }
      f.style.display = 'block';
      f.style.left = Math.max(0, Math.round(lastBounds.x)) + 'px';
      f.style.top = Math.max(0, Math.round(lastBounds.y)) + 'px';
      f.style.width = Math.round(lastBounds.width) + 'px';
      f.style.height = Math.round(lastBounds.height) + 'px';
      var want = p.url || 'about:blank';
      if (f.getAttribute('data-url') !== want) {
        f.setAttribute('data-url', want);
        f.src = want;
      }
    }
    function schedulePaint() {
      if (syncTimer) return;
      syncTimer = setTimeout(function () { syncTimer = null; paint(); }, 30);
    }

    function layout(req) {
      if (!req) return;
      if (req.tabId) activeTabId = req.tabId;
      lastBounds = req.bounds || null;
      schedulePaint();
    }

    function invoke(req) { // dsh-skip-complexity
      req = req && typeof req === 'object' ? req : {};
      var type = req.type || '';
      var groupId = req.groupId || (req.target && req.target.groupId);
      var sessionId = req.sessionId || (req.target && req.target.sessionId);
      var tabId = req.tabId || (req.target && req.target.tabId);
      var page, i;

      switch (type) {
        case 'snapshot':
          return Promise.resolve(snap());

        case 'new':
        case 'import-preview':
        case 'open':
          page = {
            id: nextTabId(),
            tabId: null,
            groupId: groupId || ('panel:' + (sessionId || 'default')),
            sessionId: sessionId || '',
            url: req.url || 'about:blank',
            title: req.title || '新标签页',
            faviconUrl: ''
          };
          page.tabId = page.id;
          if (type === 'import-preview' && req.sourceId) page.sourceId = req.sourceId;
          pages.push(page);
          activeTabId = page.id;
          emitChanged();
          emit(wbEventHandlers, 'workbuddy:browser-tabs:changed', snap());
          emit(wbEventHandlers, 'workbuddy:browser-preview-surface:open', {
            requestId: req.requestId || ('fnos-open-' + page.id),
            groupId: page.groupId,
            sessionId: page.sessionId,
            tabId: page.id,
            url: page.url
          });
          schedulePaint();
          return Promise.resolve({ tabId: page.id, page: page });

        case 'select':
        case 'activate':
        case 'focus':
          if (findPage(tabId)) {
            activeTabId = tabId;
            emitChanged();
            schedulePaint();
          }
          return Promise.resolve(true);

        case 'close':
          if (tabId) {
            pages = pages.filter(function (p) { return p.id !== tabId && p.tabId !== tabId; });
          } else if (groupId) {
            pages = pages.filter(function (p) { return p.groupId !== groupId; });
          } else if (sessionId) {
            pages = pages.filter(function (p) { return p.sessionId !== sessionId; });
          }
          if (!findPage(activeTabId)) activeTabId = pages.length ? pages[pages.length - 1].id : null;
          emitChanged();
          schedulePaint();
          return Promise.resolve(true);

        case 'close-session':
        case 'release-group':
          pages = pages.filter(function (p) {
            if (groupId) return p.groupId !== groupId;
            if (sessionId) return p.sessionId !== sessionId;
            return true;
          });
          if (!findPage(activeTabId)) activeTabId = pages.length ? pages[pages.length - 1].id : null;
          emitChanged();
          schedulePaint();
          return Promise.resolve(true);

        case 'bind-group':
          for (i = 0; i < pages.length; i++) {
            if (pages[i].sessionId === req.sessionId) pages[i].groupId = groupId || pages[i].groupId;
          }
          emitChanged();
          return Promise.resolve(true);

        case 'navigate':
        case 'update-url':
          page = findPage(tabId) || currentPage();
          if (page && req.url) {
            page.url = req.url;
            try {
              var host = new URL(page.url).hostname;
              if (host && page.title === '新标签页') { page.title = host; page.faviconUrl = ''; }
            } catch (e) {}
            emitChanged();
            schedulePaint();
          }
          return Promise.resolve(true);

        case 'reload':
        case 'refresh':
          if (frame && frame.getAttribute('data-url')) {
            try { frame.contentWindow.location.reload(); }
            catch (e) { frame.src = frame.src; }
          }
          return Promise.resolve(true);

        case 'back':
        case 'go-back':
          if (frame) { try { frame.contentWindow.history.back(); } catch (e) {} }
          return Promise.resolve(true);

        case 'forward':
        case 'go-forward':
          if (frame) { try { frame.contentWindow.history.forward(); } catch (e) {} }
          return Promise.resolve(true);

        case 'adopt':
        case 'hand-off':
        case 'annotation':
        case 'capture-context':
          return Promise.resolve({ contextCapture: null });

        default:
          return Promise.resolve(null);
      }
    }

    // The desktop main process pushes BrowserView bounds via layout(); mirror
    // that for any native browser container mounted by the renderer.
    (function watchContainer() {
      if (typeof MutationObserver !== 'function' || !document.body) return;
      var timer = null;
      function measure() {
        var el = document.querySelector('[data-native-browser-container]');
        if (!el) return;
        var r = el.getBoundingClientRect();
        var visible = el.isConnected && document.visibilityState !== 'hidden'
          && r.width > 40 && r.height > 40;
        layout({
          tabId: activeTabId,
          bounds: visible ? { x: r.left, y: r.top, width: r.width, height: r.height } : null
        });
      }
      var obs = new MutationObserver(function () {
        if (timer) return;
        timer = setTimeout(function () { timer = null; measure(); }, 50);
      });
      obs.observe(document.body, { childList: true, subtree: true, attributes: true });
      window.addEventListener('resize', measure);
    })();

    window.__wbBrowserTabs = {
      invoke: invoke,
      layout: layout
    };
  })();

  console.info('[wb-shim] WorkBuddy NAS bridge installed');
})();
